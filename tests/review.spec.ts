import { test, expect } from '@playwright/test';
import { expectTargetSize, runAxe } from './helpers/a11y';
import { ORDER_ID, STRIPE_CHECKOUT_URL, mockCheckout, mockGetOrder, sampleOrder } from './helpers/orders';

const REVIEW = `/checkout/review/?id=${ORDER_ID}`;

test.describe('ご注文内容の確認', () => {
	test('GET /api/orders/:id の返事を表示する：商品・金額・お届け先。送料 0 円は「無料」、金額はカートと同じ「¥18,939」の形', async ({ page }) => {
		const requested: string[] = [];
		page.on('request', (r) => r.url().includes('/api/') && requested.push(new URL(r.url()).pathname));
		await mockGetOrder(page, { status: 200, body: sampleOrder() });
		await page.goto(REVIEW);
		await expect(page).toHaveTitle('ご注文内容の確認 | 速伝promotion（デモ）');
		await expect(page.getByRole('heading', { level: 1 })).toHaveText('ご注文内容の確認');
		expect(requested).toEqual([`/api/orders/${ORDER_ID}`]);

		const items = page.locator('.order-review__item');
		await expect(items).toHaveCount(2);
		const rowsOf = (scope: ReturnType<typeof page.locator>) =>
			scope.locator('.order-review__row').evaluateAll((rows) => rows.map((r) => `${r.querySelector('dt')!.textContent}:${r.querySelector('dd')!.textContent}`));
		await expect(items.nth(0).getByRole('heading', { level: 3 })).toHaveText('チェーンソー SD466');
		expect(await rowsOf(items.nth(0))).toEqual(['数量:3', '単価:¥2,980', '小計:¥8,940']);
		expect(await rowsOf(items.nth(1))).toEqual(['数量:1', '単価:¥9,999', '小計:¥9,999']);

		const amounts = page.getByRole('region', { name: 'お支払い金額' });
		expect(await rowsOf(amounts)).toEqual(['商品の合計:¥18,939', '送料:無料', '合計:¥18,939']);
		await expect(amounts.locator('.order-review__note')).toHaveText('（うち消費税 ¥1,721）');

		const shipping = page.getByRole('region', { name: 'お届け先' });
		expect(await rowsOf(shipping)).toEqual(['氏名:速伝 太郎', '郵便番号:100-0001', '住所:東京都千代田区1-2-3 速伝ビル 101', '電話番号:09012345678']);
	});

	test('送料が 800 円のときは「¥800」', async ({ page }) => {
		await mockGetOrder(page, {
			status: 200,
			body: sampleOrder({ items: [{ lineNo: 1, productId: '01', productName: 'チェーンソー SD466', unitPrice: 9999, quantity: 1, lineAmount: 9999 }], amounts: { subtotal: 9999, shipping: 800, total: 10799, tax: 981 } }),
		});
		await page.goto(REVIEW);
		await expect(page.locator('[data-review-shipping]')).toHaveText('¥800');
		await expect(page.locator('[data-review-total]')).toHaveText('¥10,799');
		await expect(page.locator('[data-review-tax]')).toHaveText('（うち消費税 ¥981）');
	});

	test('「お支払いへ」：POST /api/orders/:id/checkout を本文なしで呼び（金額・数量は送らない）、返ってきた Stripe の URL へ移る。呼んでいる間は押せず aria-busy', async ({ page }) => {
		await mockGetOrder(page, { status: 200, body: sampleOrder() });
		const requests = await mockCheckout(page, { status: 200, body: { url: STRIPE_CHECKOUT_URL }, delayMs: 400 });
		// Stripe には実際に移らない（移ろうとした URL だけを記録する）
		await page.route('https://checkout.stripe.com/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>stripe</title>' }));
		await page.goto(REVIEW);
		const pay = page.getByRole('button', { name: 'お支払いへ', exact: true });
		await expect(pay).toBeEnabled();
		await pay.click();
		await expect(pay).toBeDisabled();
		await expect(pay).toHaveAttribute('aria-busy', 'true');
		await page.waitForURL(STRIPE_CHECKOUT_URL);
		expect(requests).toHaveLength(1);
		expect(new URL(requests[0].url()).pathname).toBe(`/api/orders/${ORDER_ID}/checkout`);
		expect(requests[0].method()).toBe('POST');
		expect(requests[0].postData()).toBeNull();
	});

	test('「お支払いへ」はキーボード（Tab で移り、Enter・Space で押す）で使え、フォーカスの輪が出る', async ({ page }) => {
		await mockGetOrder(page, { status: 200, body: sampleOrder() });
		const requests = await mockCheckout(page, { status: 502, body: { error: 'payment_unavailable' } });
		await page.goto(REVIEW);
		const pay = page.getByRole('button', { name: 'お支払いへ', exact: true });
		await expect(pay).toBeVisible();
		for (let i = 0; i < 40 && !(await pay.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press('Tab');
		await expect(pay).toBeFocused();
		const outline = await pay.evaluate((el) => getComputedStyle(el).outlineStyle);
		expect(outline).not.toBe('none');
		await page.keyboard.press('Enter');
		await expect(page.getByRole('alert')).toHaveText('お支払いの画面を開けませんでした。時間をおいてもう一度お試しください');
		await expect(pay).toBeEnabled();
		await pay.focus();
		await page.keyboard.press('Space');
		await expect.poll(() => requests.length).toBe(2);
	});

	for (const [label, reply] of [
		['502（Stripe のエラー）', { status: 502, body: { error: 'payment_unavailable', message: 'x' } }],
		['409（支払い待ちでない）', { status: 409, body: { error: 'not_pending_payment' } }],
		['200 でも Stripe 以外の URL', { status: 200, body: { url: 'https://evil.example/pay' } }],
	] as const) {
		test(`「お支払いへ」が失敗（${label}）：ボタンの近くに role="alert" で知らせ、ボタンを戻す`, async ({ page }) => {
			await mockGetOrder(page, { status: 200, body: sampleOrder() });
			await mockCheckout(page, reply);
			await page.goto(REVIEW);
			const pay = page.getByRole('button', { name: 'お支払いへ', exact: true });
			await expect(page.getByRole('alert')).toHaveText('');
			await pay.click();
			const alert = page.getByRole('alert');
			await expect(alert).toHaveText('お支払いの画面を開けませんでした。時間をおいてもう一度お試しください');
			await expect(pay).toBeEnabled();
			await expect(pay).not.toHaveAttribute('aria-busy', /.*/);
			expect(page.url()).toContain('/checkout/review/');
			// 文はボタンのすぐ後ろ
			expect(await pay.evaluate((el) => el.nextElementSibling?.getAttribute('role'))).toBe('alert');
		});
	}

	test('通信できないとき（fetch の失敗）も role="alert" で知らせ、ボタンを戻す', async ({ page }) => {
		await mockGetOrder(page, { status: 200, body: sampleOrder() });
		await page.route('**/api/orders/*/checkout', (route) => route.abort('failed'));
		await page.goto(REVIEW);
		const pay = page.getByRole('button', { name: 'お支払いへ', exact: true });
		await pay.click();
		await expect(page.getByRole('alert')).toHaveText('お支払いの画面を開けませんでした。時間をおいてもう一度お試しください');
		await expect(pay).toBeEnabled();
	});

	test('404 のとき（Cookie がない・別の注文など）：「ご注文が見つかりませんでした」とカートへのリンク', async ({ page }) => {
		await mockGetOrder(page, { status: 404, body: { error: 'not_found' } });
		await page.goto(REVIEW);
		await expect(page.getByText('ご注文が見つかりませんでした')).toBeVisible();
		await expect(page.getByRole('link', { name: 'カートを見る' })).toHaveAttribute('href', '/cart');
		await expect(page.locator('[data-review-content]')).toBeHidden();
		await expect(page.locator('[data-review-loading]')).toBeHidden();
	});

	test('id がないときも「ご注文が見つかりませんでした」（API に問い合わせない）', async ({ page }) => {
		const requested: string[] = [];
		page.on('request', (r) => r.url().includes('/api/') && requested.push(r.url()));
		await page.goto('/checkout/review/');
		await expect(page.getByText('ご注文が見つかりませんでした')).toBeVisible();
		expect(requested).toEqual([]);
	});

	test('個人情報を消した注文（shipping: null）は、お届け先の代わりに削除した旨を出す', async ({ page }) => {
		await mockGetOrder(page, { status: 200, body: sampleOrder({ shipping: null }) });
		await page.goto(REVIEW);
		await expect(page.getByText('お届け先は、ご注文から 7 日を過ぎたため削除しました')).toBeVisible();
		await expect(page.locator('[data-review-shipping-list]')).toBeHidden();
	});

	test('氏名に <script>alert(1)</script> が入った注文：文字として表示され、スクリプトは動かない', async ({ page }) => {
		const dialogs: string[] = [];
		page.on('dialog', async (d) => {
			dialogs.push(d.message());
			await d.dismiss();
		});
		const name = '<script>alert(1)</script>';
		const address = '<img src=x onerror=alert(2)>';
		await mockGetOrder(page, { status: 200, body: sampleOrder({ shipping: { ...sampleOrder().shipping!, name, address } }) });
		await page.goto(REVIEW);
		await expect(page.locator('[data-review-name]')).toHaveText(name);
		await expect(page.locator('[data-review-address]')).toHaveText(`東京都千代田区${address}`);
		expect(await page.locator('main script:not([src]):not([type]), main img').count()).toBe(0);
		await page.waitForTimeout(300);
		expect(dialogs).toEqual([]);
	});

	test('検索エンジンに載せない（noindex）。JavaScript が使えないときは、その旨を文字で出す（配る HTML）', async ({ request }) => {
		const html = await (await request.get('/checkout/review/')).text();
		expect(html).toMatch(/<meta name="robots" content="noindex, nofollow"/);
		expect(html).toContain('ご注文内容を表示するには、ブラウザの JavaScript を有効にしてください');
	});

	for (const width of [375, 1440]) {
		test(`axe・押せる範囲（${width}px、注文あり・見つからない）`, async ({ page }) => {
			await page.setViewportSize({ width, height: 900 });
			await mockGetOrder(page, { status: 200, body: sampleOrder() });
			await page.goto(REVIEW);
			await expect(page.locator('[data-review-content]')).toBeVisible();
			let violations = await runAxe(page);
			expect(violations, violations.join('\n')).toEqual([]);
			await expectTargetSize(page.getByRole('button', { name: 'お支払いへ', exact: true }), 44);

			// エラーを出した状態も検査する（文字の色のコントラスト 4.5 以上を含む）
			await mockCheckout(page, { status: 502, body: { error: 'payment_unavailable' } });
			await page.getByRole('button', { name: 'お支払いへ', exact: true }).click();
			await expect(page.getByRole('alert')).not.toHaveText('');
			violations = await runAxe(page);
			expect(violations, violations.join('\n')).toEqual([]);

			await page.unroute('**/api/orders/*');
			await mockGetOrder(page, { status: 404, body: { error: 'not_found' } });
			await page.reload();
			await expect(page.getByText('ご注文が見つかりませんでした')).toBeVisible();
			violations = await runAxe(page);
			expect(violations, violations.join('\n')).toEqual([]);
			await expectTargetSize(page.getByRole('link', { name: 'カートを見る' }), 44);
		});
	}
});
