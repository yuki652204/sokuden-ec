import { test, expect, type Page } from '@playwright/test';
import { expectPlaceholderContrast, expectTargetSize } from './helpers/a11y';
import { ORDER_ID, mockCreateOrder } from './helpers/orders';

const SUBMIT_ERROR = '送信できませんでした。時間をおいてもう一度お試しください';
const REVIEW_URL = new RegExp(`/checkout/review/\\?id=${ORDER_ID}$`);

const CART = '[{"id":"01","quantity":1},{"id":"06","quantity":2}]';

/** カートに入れてから配送先を開く */
const openWithCart = async (page: Page, value = CART) => {
	await page.goto('/cart');
	await page.evaluate((v) => localStorage.setItem('sokuden-cart', v), value);
	await page.goto('/checkout/shipping');
	await expect(page.locator('.order-item').first()).toBeVisible();
};

const fillValid = async (page: Page) => {
	await page.getByLabel('氏名').fill('速伝 太郎');
	await page.getByLabel('郵便番号').fill('１００－０００１');
	await page.getByLabel('都道府県').selectOption('東京都');
	await page.getByLabel('市区町村').fill('千代田区');
	await page.getByLabel('番地/建物名').fill('1-2-3 速伝ビル 101');
	await page.getByLabel('電話番号').fill('090-1234-5678');
};

test.describe('配送先', () => {
	test('カートの「購入手続きへ進む」から移り、注文の内容と金額をカートと同じ関数で出す', async ({ page }) => {
		await page.goto('/cart');
		await page.evaluate((v) => localStorage.setItem('sokuden-cart', v), CART);
		await page.reload();
		await page.getByRole('link', { name: '購入手続きへ進む' }).click();
		await expect(page).toHaveURL(/\/checkout\/shipping$/);
		await expect(page).toHaveTitle('配送先 | 速伝promotion（デモ）');
		const items = page.locator('.order-item');
		await expect(items).toHaveCount(2);
		await expect(items.nth(0).getByRole('img')).toHaveAccessibleName('チェーンソー SD466');
		await expect(items.nth(1).locator('.order-item__quantity')).toHaveText('数量：2');
		await expect(items.nth(1).locator('.order-item__price')).toHaveText('¥5,960（税込）');
		const rows = await page.locator('.order-totals dl > div').evaluateAll((divs) =>
			divs.map((d) => `${d.querySelector('dt')!.textContent}:${d.querySelector('dd')!.textContent}`),
		);
		// 2980 × 3 = 8940（10,000 円未満なので送料 800）、消費税は (8940 + 800) × 10 ÷ 110 = 885.4… → 885（src/lib/pricing.ts）
		expect(rows).toEqual(['小計:¥8,940', '送料:¥800', '合計:¥9,740（税込）', 'うち消費税:¥885']);
	});

	test('欄：label for・required・autocomplete・inputmode・type。都道府県は 47 件の select', async ({ page }) => {
		await openWithCart(page);
		const expected = [
			['氏名', 'name', 'text', null],
			['郵便番号', 'postal-code', 'text', 'numeric'],
			['市区町村', 'address-level2', 'text', null],
			['番地/建物名', 'address-line1', 'text', null],
			['電話番号', 'tel', 'tel', 'tel'],
		] as const;
		for (const [label, autocomplete, type, inputmode] of expected) {
			const input = page.getByLabel(label);
			await expect(input, label).toHaveAttribute('autocomplete', autocomplete);
			await expect(input, label).toHaveAttribute('type', type);
			await expect(input, label).toHaveAttribute('required', '');
			if (inputmode) await expect(input, label).toHaveAttribute('inputmode', inputmode);
		}
		const prefecture = page.getByLabel('都道府県');
		await expect(prefecture).toHaveAttribute('autocomplete', 'address-level1');
		await expect(prefecture).toHaveAttribute('required', '');
		await expect(prefecture.locator('option:not([value=""])')).toHaveCount(47);
		// 電話番号の説明の文は、エラーがなくても aria-describedby でつなぐ
		await expect(page.getByLabel('電話番号')).toHaveAccessibleDescription('配達時の連絡に使います');
	});

	test('キーボードだけで入力から送信まで進め、POST /api/orders に送って確認ページへ移る。入力は sessionStorage にそろえた形で保存する', async ({ page }) => {
		const requests = await mockCreateOrder(page, { status: 201, body: { orderId: ORDER_ID } });
		await openWithCart(page);
		await page.getByLabel('氏名').focus();
		await page.keyboard.type('速伝 太郎');
		await page.keyboard.press('Tab');
		await expect(page.getByLabel('郵便番号')).toBeFocused();
		await page.keyboard.type('1000001');
		await page.keyboard.press('Tab');
		await expect(page.getByLabel('都道府県')).toBeFocused();
		// 閉じたままの select は ↓ で選べる（北海道から 13 番目が東京都）。
		// macOS の Chromium は ↓ で一覧を開く作りで、ヘッドレスでは選べないため、そこだけ selectOption にする（CI は Linux）
		if (process.platform === 'darwin') await page.getByLabel('都道府県').selectOption('東京都');
		else for (let i = 0; i < 13; i++) await page.keyboard.press('ArrowDown');
		await expect(page.getByLabel('都道府県')).toHaveValue('東京都');
		await expect(page.getByLabel('都道府県')).toBeFocused();
		await page.keyboard.press('Tab');
		await page.keyboard.type('千代田区');
		await page.keyboard.press('Tab');
		await page.keyboard.type('1-2-3');
		await page.keyboard.press('Tab');
		await expect(page.getByLabel('電話番号')).toBeFocused();
		await page.keyboard.type('０３１２３４５６７８');
		await page.keyboard.press('Tab');
		await expect(page.getByRole('button', { name: 'お支払いへ進む' })).toBeFocused();
		await page.keyboard.press('Enter');
		await expect(page).toHaveURL(REVIEW_URL);
		// 送った本文：カートの商品と、そろえた配送先だけ（金額は送らない）。Idempotency-Key は UUID
		expect(requests).toHaveLength(1);
		expect(requests[0].method()).toBe('POST');
		expect(requests[0].headers()['content-type']).toBe('application/json');
		expect(requests[0].headers()['idempotency-key']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
		expect(requests[0].postDataJSON()).toEqual({
			items: [{ productId: '01', quantity: 1 }, { productId: '06', quantity: 2 }],
			shipping: { name: '速伝 太郎', postalCode: '100-0001', prefecture: '東京都', city: '千代田区', address: '1-2-3', tel: '0312345678' },
		});
		// 成功したら Idempotency-Key は消す
		expect(await page.evaluate(() => sessionStorage.getItem('sokuden-order-idempotency-key'))).toBeNull();
		const saved = await page.evaluate(() => JSON.parse(sessionStorage.getItem('sokuden-shipping') ?? 'null'));
		expect(saved).toEqual({ name: '速伝 太郎', postalCode: '100-0001', prefecture: '東京都', city: '千代田区', address: '1-2-3', tel: '0312345678' });
		expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k !== 'sokuden-cart'))).toEqual([]);
	});

	test('戻ってきたら入力を戻す', async ({ page }) => {
		await mockCreateOrder(page, { status: 201, body: { orderId: ORDER_ID } });
		await openWithCart(page);
		await fillValid(page);
		await page.getByRole('button', { name: 'お支払いへ進む' }).click();
		await expect(page).toHaveURL(REVIEW_URL);
		await page.goBack();
		await page.reload();
		await expect(page.getByLabel('氏名')).toHaveValue('速伝 太郎');
		await expect(page.getByLabel('郵便番号')).toHaveValue('100-0001');
		await expect(page.getByLabel('都道府県')).toHaveValue('東京都');
		await expect(page.getByLabel('電話番号')).toHaveValue('09012345678');
	});

	test('送信した時点でエラーがあれば、欄の下に出して最初のエラーの欄へフォーカス', async ({ page }) => {
		await openWithCart(page);
		await page.getByLabel('氏名').fill('速伝 太郎');
		await page.getByLabel('郵便番号').fill('12345');
		await page.getByRole('button', { name: 'お支払いへ進む' }).click();
		const postal = page.getByLabel('郵便番号');
		await expect(postal).toBeFocused();
		await expect(postal).toHaveAttribute('aria-invalid', 'true');
		await expect(postal).toHaveAccessibleDescription('郵便番号は 7 桁の数字で入力してください（例：123-4567）');
		await expect(page.getByLabel('氏名')).not.toHaveAttribute('aria-invalid');
		await expect(page.locator('#shipping-prefecture-error')).toHaveText('都道府県を選んでください');
		await expect(page.locator('#shipping-city-error')).toHaveText('市区町村を入力してください');
		await expect(page.locator('#shipping-address-error')).toHaveText('番地/建物名を入力してください');
		// 電話番号：説明の文とエラー文の両方
		await expect(page.getByLabel('電話番号')).toHaveAccessibleDescription('電話番号を入力してください 配達時の連絡に使います');
		await expect(page.locator('.shipping-form__status')).toHaveText('');
		// 直したら、その欄のエラーは消える
		await postal.fill('123-4567');
		await expect(page.locator('#shipping-postalCode-error')).toBeHidden();
		await expect(postal).not.toHaveAttribute('aria-invalid');
		await expect(postal).toHaveAccessibleDescription('');
	});

	test('全部空のまま送信：6 つともエラー、フォーカスは氏名。6 欄の読み上げの文言。直したらエラーの文と aria-invalid が消える', async ({ page }) => {
		await openWithCart(page);
		await page.getByRole('button', { name: 'お支払いへ進む' }).click();
		await expect(page.getByLabel('氏名')).toBeFocused();
		// 読み上げ：ラベル（名前）と、エラー文（電話番号は説明の文も）
		const expected = [
			['氏名', '氏名を入力してください'],
			['郵便番号', '郵便番号を入力してください'],
			['都道府県', '都道府県を選んでください'],
			['市区町村', '市区町村を入力してください'],
			['番地/建物名', '番地/建物名を入力してください'],
			['電話番号', '電話番号を入力してください 配達時の連絡に使います'],
		] as const;
		await expect(page.locator('.shipping-form__error:visible')).toHaveCount(6);
		for (const [label, description] of expected) {
			const control = page.getByLabel(label, { exact: true });
			await expect(control, label).toHaveAttribute('aria-invalid', 'true');
			await expect(control, label).toHaveAccessibleName(label);
			await expect(control, label).toHaveAccessibleDescription(description);
		}
		await expect(page.locator('.shipping-form__status')).toHaveText('');
		// 1 欄ずつ直す：その欄のエラーだけが消え、ほかは残る
		await fillValid(page);
		for (const [label] of expected) {
			const control = page.getByLabel(label, { exact: true });
			await expect(control, label).not.toHaveAttribute('aria-invalid');
			await expect(control, label).toHaveAccessibleDescription(label === '電話番号' ? '配達時の連絡に使います' : '');
		}
		await expect(page.locator('.shipping-form__error:visible')).toHaveCount(0);
	});

	test('文字数の上限＋1 は、送信したときに上限の文で知らせる（maxlength で切らない）', async ({ page }) => {
		await openWithCart(page);
		await fillValid(page);
		const name = page.getByLabel('氏名');
		await name.fill('あ'.repeat(41));
		await expect(name).toHaveValue('あ'.repeat(41));
		await page.getByRole('button', { name: 'お支払いへ進む' }).click();
		await expect(name).toBeFocused();
		await expect(name).toHaveAccessibleDescription('氏名は 40 文字以内で入力してください');
		await name.fill('あ'.repeat(40));
		await expect(name).not.toHaveAttribute('aria-invalid');
	});

	test('氏名の <script>alert(1)</script> は文字のまま保存し、戻したときも実行されない', async ({ page }) => {
		const dialogs: string[] = [];
		page.on('dialog', async (d) => {
			dialogs.push(d.message());
			await d.dismiss();
		});
		const name = '<script>alert(1)</script>';
		const address = '<img src=x onerror=alert(2)>';
		const requests = await mockCreateOrder(page, { status: 500, body: { error: 'internal' } });
		await openWithCart(page);
		await fillValid(page);
		await page.getByLabel('氏名').fill(name);
		await page.getByLabel('番地/建物名').fill(address);
		await page.getByRole('button', { name: 'お支払いへ進む' }).click();
		await expect(page.locator('.shipping-form__status')).toHaveText(SUBMIT_ERROR);
		expect(requests[0].postDataJSON().shipping.name).toBe(name); // 文字のまま送る
		const stored = await page.evaluate(() => JSON.parse(sessionStorage.getItem('sokuden-shipping') ?? '{}'));
		expect(stored.name).toBe(name);
		expect(stored.address).toBe(address);
		// 戻ってきたとき：欄の値として文字のまま戻り、要素にはならない
		await page.reload();
		await expect(page.getByLabel('氏名')).toHaveValue(name);
		await expect(page.getByLabel('番地/建物名')).toHaveValue(address);
		expect(await page.locator('main img[src="x"], main script:not([src]):not([type])').count()).toBe(0);
		expect(await page.locator('main').innerHTML()).not.toContain('<script>alert');
		expect(dialogs).toEqual([]);
	});

	test('電話番号：「090-1234-5678」「0312345678」「０９０１２３４５６７８」は通り、「12345」「090-1234-567」はエラー', async ({ page }) => {
		// 画面の検査が通ったら送る。ここではサーバーが失敗を返すことにして、同じ画面で続ける
		await mockCreateOrder(page, { status: 500, body: { error: 'internal' } });
		await openWithCart(page);
		await fillValid(page);
		const tel = page.getByLabel('電話番号');
		const submit = page.getByRole('button', { name: 'お支払いへ進む' });
		const error = page.locator('#shipping-tel-error');
		for (const [value, saved] of [['090-1234-5678', '09012345678'], ['0312345678', '0312345678'], ['０９０１２３４５６７８', '09012345678']]) {
			await tel.fill(value);
			await submit.click();
			await expect(error, value).toBeHidden();
			await expect(tel).toHaveValue(saved);
			expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('sokuden-shipping')!).tel)).toBe(saved);
		}
		for (const value of ['12345', '090-1234-567']) {
			await tel.fill(value);
			await submit.click();
			await expect(error, value).toHaveText('電話番号は 0 から始まる 10 桁か 11 桁の数字で入力してください（例：090-1234-5678）');
			await expect(tel).toBeFocused();
			await expect(tel).toHaveAttribute('aria-invalid', 'true');
		}
	});

	test('郵便番号：「123-4567」「1234567」と全角数字を受け付け、123-4567 にそろえる', async ({ page }) => {
		await mockCreateOrder(page, { status: 500, body: { error: 'internal' } });
		await openWithCart(page);
		await fillValid(page);
		for (const value of ['123-4567', '1234567', '１２３４５６７', '１２３－４５６７']) {
			await page.getByLabel('郵便番号').fill(value);
			await page.getByRole('button', { name: 'お支払いへ進む' }).click();
			await expect(page.getByLabel('郵便番号'), value).toHaveValue('123-4567');
		}
	});

	test('DOM の順は 請求金額 → 配送先 → カゴの中の商品。PC でも Tab の順は配送先の欄の順', async ({ page }) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		await openWithCart(page);
		const headings = await page.locator('.checkout h2').allTextContents();
		expect(headings).toEqual(['請求金額', '配送先', 'カゴの中の商品']);
		await page.getByLabel('氏名').focus();
		const order: string[] = [];
		for (let i = 0; i < 7; i++) {
			order.push(await page.evaluate(() => (document.activeElement as HTMLElement).getAttribute('name') ?? document.activeElement!.textContent!.trim()));
			await page.keyboard.press('Tab');
		}
		expect(order).toEqual(['name', 'postalCode', 'prefecture', 'city', 'address', 'tel', 'お支払いへ進む']);
	});

	test('sessionStorage が使えないとき（読むと例外）も、入力して送信でき、確認ページへ移る', async ({ page }) => {
		const requests = await mockCreateOrder(page, { status: 201, body: { orderId: ORDER_ID } });
		const errors: string[] = [];
		page.on('pageerror', (e) => errors.push(e.message));
		await page.addInitScript(() => {
			Object.defineProperty(window, 'sessionStorage', {
				get() {
					throw new DOMException('denied', 'SecurityError');
				},
			});
		});
		await openWithCart(page);
		await fillValid(page);
		await page.getByRole('button', { name: 'お支払いへ進む' }).click();
		await expect(page).toHaveURL(REVIEW_URL);
		expect(requests[0].headers()['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/); // キーはこの画面の間だけ持つ
		expect(errors).toEqual([]);
	});

	test('sessionStorage に書けないとき（getItem・setItem が例外）も、止まらずに送信できる', async ({ page }) => {
		const requests = await mockCreateOrder(page, { status: 500, body: { error: 'internal' } });
		const errors: string[] = [];
		page.on('pageerror', (e) => errors.push(e.message));
		await page.addInitScript(() => {
			Storage.prototype.getItem = function (this: Storage, key: string) {
				if (this === window.sessionStorage) throw new DOMException('denied', 'SecurityError');
				return Object.prototype.hasOwnProperty.call(this, key) ? (this as unknown as Record<string, string>)[key] : null;
			};
			const setItem = Storage.prototype.setItem;
			Storage.prototype.setItem = function (this: Storage, key: string, value: string) {
				if (this === window.sessionStorage) throw new DOMException('full', 'QuotaExceededError');
				setItem.call(this, key, value);
			};
		});
		await openWithCart(page);
		await fillValid(page);
		await page.getByRole('button', { name: 'お支払いへ進む' }).click();
		await expect(page.locator('.shipping-form__status')).toHaveText(SUBMIT_ERROR);
		expect(requests).toHaveLength(1);
		// 例外のあとも、直して送り直せる
		await page.getByLabel('電話番号').fill('12345');
		await page.getByRole('button', { name: 'お支払いへ進む' }).click();
		await expect(page.locator('#shipping-tel-error')).toBeVisible();
		expect(errors).toEqual([]);
	});

	test('送っている間はボタンを押せず、もう一度押しても送らない', async ({ page }) => {
		const requests = await mockCreateOrder(page, { status: 201, body: { orderId: ORDER_ID }, delayMs: 800 });
		await openWithCart(page);
		await fillValid(page);
		const submit = page.getByRole('button', { name: 'お支払いへ進む' });
		await submit.click();
		await expect(submit).toBeDisabled();
		await expect(page.locator('[data-shipping-form]')).toHaveAttribute('aria-busy', 'true');
		// Enter でも送らない（フォームの送信を 2 回目は無視する）
		await page.locator('[data-shipping-form]').evaluate((form: HTMLFormElement) => form.requestSubmit());
		await expect(page).toHaveURL(REVIEW_URL);
		expect(requests).toHaveLength(1);
	});

	test('Idempotency-Key は送る前に 1 回だけ作り、失敗して送り直すときは同じキー。422 のときは次に新しいキー', async ({ page }) => {
		const requests = await mockCreateOrder(page, (_request, count) =>
			count === 1 ? { status: 500, body: { error: 'internal' } } : count === 2 ? { status: 422, body: { error: 'idempotency_key_reused' } } : { status: 201, body: { orderId: ORDER_ID } },
		);
		await openWithCart(page);
		await fillValid(page);
		const submit = page.getByRole('button', { name: 'お支払いへ進む' });
		const status = page.locator('.shipping-form__status');
		await submit.click();
		await expect(status).toHaveText(SUBMIT_ERROR);
		const firstKey = requests[0].headers()['idempotency-key'];
		expect(await page.evaluate(() => sessionStorage.getItem('sokuden-order-idempotency-key'))).toBe(firstKey);
		await submit.click();
		await expect.poll(() => requests.length).toBe(2);
		await expect(status).toHaveText(SUBMIT_ERROR);
		expect(requests[1].headers()['idempotency-key']).toBe(firstKey); // 送れたか分からないときは同じキー
		await submit.click();
		await expect(page).toHaveURL(REVIEW_URL);
		expect(requests[2].headers()['idempotency-key']).not.toBe(firstKey); // 422 のあとは新しいキー
	});

	test('400：サーバーの fields を欄のエラーに出して最初の欄へ。欄にないエラー（商品）と 500・通信の失敗は「送信できませんでした…」を読み上げる', async ({ page }) => {
		let reply = { status: 400, body: { error: 'validation', fields: { tel: '電話番号は 0 から始まる 10 桁か 11 桁の数字で入力してください（例：090-1234-5678）' } } as unknown };
		await mockCreateOrder(page, () => reply as { status: number; body: unknown });
		await openWithCart(page);
		await fillValid(page);
		const submit = page.getByRole('button', { name: 'お支払いへ進む' });
		const status = page.getByRole('status');
		await submit.click();
		const tel = page.getByLabel('電話番号');
		await expect(tel).toBeFocused();
		await expect(tel).toHaveAttribute('aria-invalid', 'true');
		await expect(tel).toHaveAccessibleDescription('電話番号は 0 から始まる 10 桁か 11 桁の数字で入力してください（例：090-1234-5678） 配達時の連絡に使います');
		await expect(submit).toBeEnabled();
		for (const next of [{ status: 400, body: { error: 'validation', fields: { items: '注文できない商品が含まれています' } } }, { status: 500, body: { error: 'internal' } }, { status: 429, body: { error: 'rate_limited' } }]) {
			reply = next;
			await status.evaluate((el) => (el.textContent = ''));
			await submit.click();
			await expect(status, String(next.status)).toHaveText(SUBMIT_ERROR);
		}
		// つながらないとき
		await page.unroute('**/api/orders');
		await page.route('**/api/orders', (route) => route.abort('internetdisconnected'));
		await status.evaluate((el) => (el.textContent = ''));
		await submit.click();
		await expect(status).toHaveText(SUBMIT_ERROR);
		await expect(page).toHaveURL(/\/checkout\/shipping$/);
	});

	for (const width of [375, 1440]) {
		test(`プレースホルダーのコントラスト比 4.5:1 以上・「お支払いへ進む」の押せる範囲 44px 以上（${width}px、表示された値を測る）`, async ({ page }) => {
			await page.setViewportSize({ width, height: 900 });
			await openWithCart(page);
			const measured = await expectPlaceholderContrast(page);
			expect(measured.map((m) => m.name)).toEqual(['氏名', '郵便番号', '市区町村', '番地/建物名', '電話番号']);
			await expectTargetSize(page.getByRole('button', { name: 'お支払いへ進む' }), 44);
		});
	}

	test('カートが空のときは「カートに商品がありません」とカートへのリンクだけ', async ({ page }) => {
		await page.goto('/checkout/shipping');
		await expect(page.getByText('カートに商品がありません')).toBeVisible();
		await expect(page.getByRole('link', { name: 'カートを見る' })).toHaveAttribute('href', '/cart');
		await expect(page.locator('.shipping-form')).toBeHidden();
		await expect(page.locator('.order-totals')).toBeHidden();
	});

	test('JavaScript が使えないときは、その旨を文字で出す（配る HTML）', async ({ request }) => {
		const html = await (await request.get('/checkout/shipping')).text();
		expect(html).toMatch(/<noscript><p class="checkout__message">配送先を入力するには、ブラウザの JavaScript を有効にしてください<\/p><\/noscript>/);
		expect(html).toMatch(/<div class="checkout__content" hidden data-checkout-content>/);
	});
});
