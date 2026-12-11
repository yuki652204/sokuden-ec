import { test, expect, type Page } from '@playwright/test';

/** カートを空にしてから始める（テストごとに新しいブラウザの文脈のため、ふだんは空） */
const seed = async (page: Page, value: string) => {
	await page.goto('/cart');
	await page.evaluate((v) => localStorage.setItem('sokuden-cart', v), value);
};

const headerCart = (page: Page) => page.locator('.site-header__sp .site-header__cart');

test.describe('カート', () => {
	test('流れ：詳細で 2 個入れる → 件数 2 → カートで 3 個に → ¥8,940 → 削除 → 空。読み込み直しても残る', async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 900 });
		await page.goto('/products/01/');
		// 0 のときは件数の丸を出さない
		await expect(headerCart(page)).toHaveAttribute('aria-label', 'カート');
		await expect(headerCart(page).locator('[data-cart-count]')).toBeHidden();

		await page.getByLabel('数量').fill('2');
		await page.getByRole('button', { name: 'カートに入れる' }).click();
		await expect(page.getByRole('status')).toHaveText('カートに入れました');
		await expect(page.getByRole('link', { name: 'カートを見る' })).toHaveAttribute('href', '/cart');
		await expect(headerCart(page)).toHaveAttribute('aria-label', 'カート 2 点');
		await expect(headerCart(page).locator('[data-cart-count]')).toHaveText('2');

		// 保存するのは id と数量だけ
		expect(await page.evaluate(() => localStorage.getItem('sokuden-cart'))).toBe('[{"id":"01","quantity":2}]');

		await page.getByRole('link', { name: 'カートを見る' }).click();
		await expect(page).toHaveURL(/\/cart$/);
		await expect(page.getByRole('heading', { level: 1 })).toHaveText('カゴの中の商品');
		const item = page.locator('.cart-item');
		await expect(item).toHaveCount(1);
		await expect(item.getByRole('link', { name: 'チェーンソー SD466' })).toHaveAttribute('href', '/products/01/');
		await expect(item.locator('.cart-item__amount')).toHaveText('¥5,960（税込）');

		const quantity = page.getByLabel('SD466 の数量');
		await expect(quantity).toHaveValue('2');
		await quantity.fill('3');
		// すぐ変わる：金額・合計・件数
		await expect(item.locator('.cart-item__amount')).toHaveText('¥8,940（税込）');
		await expect(page.locator('[data-cart-subtotal]')).toHaveText('¥8,940');
		await expect(page.locator('[data-cart-shipping]')).toHaveText('¥800');
		await expect(page.locator('[data-cart-total]')).toHaveText('¥9,740');
		await expect(page.locator('[data-cart-tax]')).toHaveText('¥885');
		await expect(headerCart(page)).toHaveAttribute('aria-label', 'カート 3 点');
		// 読み上げでも合計を伝える
		await expect(page.locator('.cart__status')).toHaveText('SD466 を 3 点にしました。合計 ¥9,740（税込）');

		// 読み込み直しても残る
		await page.reload();
		await expect(page.getByLabel('SD466 の数量')).toHaveValue('3');
		await expect(page.locator('[data-cart-total]')).toHaveText('¥9,740');

		// 削除
		const remove = page.getByRole('button', { name: 'SD466 を削除' });
		await expect(remove).toHaveText('削除');
		await remove.click();
		await expect(page.locator('.cart__status')).toHaveText('SD466 を削除しました');
		await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
		await expect(page.getByText('カートに商品がありません')).toBeVisible();
		await expect(page.locator('.cart__empty').getByRole('link', { name: '買い物を続ける' })).toHaveAttribute('href', '/#sale');
		await expect(page.locator('.cart-summary')).toBeHidden();
		await expect(headerCart(page)).toHaveAttribute('aria-label', 'カート');
		await page.reload();
		await expect(page.getByText('カートに商品がありません')).toBeVisible();
	});

	test('請求金額：dl で、小計（税込）・送料・合計・うち消費税（配送先のページと同じ並び）。消費税は足さない', async ({ page }) => {
		await seed(page, '[{"id":"01","quantity":1},{"id":"06","quantity":2}]');
		await page.reload();
		const rows = await page.locator('.cart-summary dl > div').evaluateAll((divs) =>
			divs.map((d) => `${d.querySelector('dt')!.textContent}:${d.querySelector('dd')!.textContent}`),
		);
		// 2980 × 3 = 8940（10,000 円未満なので送料 800）、消費税は (8940 + 800) × 10 ÷ 110 = 885.4… → 885（src/lib/pricing.ts）
		expect(rows).toEqual(['小計（税込）:¥8,940', '送料:¥800', '合計:¥9,740', 'うち消費税:¥885']);
		await expect(page.getByRole('link', { name: '購入手続きへ進む' })).toHaveAttribute('href', '/checkout/shipping');
		await expect(page.locator('.cart-summary').getByRole('link', { name: '買い物を続ける' })).toHaveAttribute('href', '/#sale');
	});

	test('削除したら、フォーカスは次の商品の「削除」へ。なければ見出しへ', async ({ page }) => {
		await seed(page, '[{"id":"01","quantity":1},{"id":"02","quantity":1},{"id":"03","quantity":1}]');
		await page.reload();
		await page.getByRole('button', { name: 'SD500 を削除' }).click();
		await expect(page.getByRole('button', { name: 'SD261 を削除' })).toBeFocused();
		await expect(page.locator('.cart__status')).toHaveText('SD500 を削除しました');
		// 最後の商品を消すと、次がないため見出しへ
		await page.getByRole('button', { name: 'SD261 を削除' }).press('Enter');
		await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
		await expect(page.locator('.cart-item')).toHaveCount(1);
	});

	test('送料：商品の合計が 10,000 円未満は ¥800、10,000 円以上は「無料」（合計に足さない）。dl の行は「送料:無料」', async ({ page }) => {
		// 2,980 × 3 = 8,940 → 送料 ¥800
		await seed(page, '[{"id":"01","quantity":3}]');
		await page.reload();
		const shipping = page.locator('[data-cart-shipping]');
		await expect(shipping).toHaveText('¥800');
		// 2,980 × 4 = 11,920 → 送料「無料」、合計 11,920、消費税 11,920 × 10 ÷ 110 = 1,083.6… → 1,083
		await page.getByLabel('SD466 の数量').fill('4');
		await expect(shipping).toHaveText('無料');
		const rows = await page.locator('.cart-summary dl > div').evaluateAll((divs) =>
			divs.map((d) => `${d.querySelector('dt')!.textContent}:${d.querySelector('dd')!.textContent}`),
		);
		expect(rows).toEqual(['小計（税込）:¥11,920', '送料:無料', '合計:¥11,920', 'うち消費税:¥1,083']);
		// 読み込み直しても同じ
		await page.reload();
		await expect(shipping).toHaveText('無料');
		// ちょうど 10,000 円は今の商品（すべて 2,980 円）では作れないため、境目（9,999／10,000）は tests/unit/pricing.test.ts で確かめる
	});

	test('数量：範囲外は文字のエラーで、金額は変えない', async ({ page }) => {
		await seed(page, '[{"id":"01","quantity":2}]');
		await page.reload();
		const quantity = page.getByLabel('SD466 の数量');
		for (const value of ['0', '11', '1.5', '']) {
			await quantity.fill(value);
			await quantity.press('Tab');
			await expect(page.locator('#cart-quantity-01-error'), value).toHaveText('数量は 1〜10 の整数で入力してください');
			await expect(quantity).toHaveAttribute('aria-invalid', 'true');
			await expect(page.locator('[data-cart-total]')).toHaveText('¥6,760'); // 5,960 ＋ 送料 800
		}
		await quantity.fill('4');
		await expect(page.locator('#cart-quantity-01-error')).toBeHidden();
		await expect(page.locator('[data-cart-total]')).toHaveText('¥11,920'); // 10,000 円以上は送料無料
	});

	test('同じ商品は合算し、10 を超える分は足さずに文字で伝える', async ({ page }) => {
		await page.goto('/products/02/');
		await page.getByLabel('数量').fill('7');
		await page.getByRole('button', { name: 'カートに入れる' }).click();
		await expect(page.getByRole('status')).toHaveText('カートに入れました');
		await page.getByLabel('数量').fill('5');
		await page.getByRole('button', { name: 'カートに入れる' }).click();
		await expect(page.getByRole('status')).toHaveText('カートに入れました。1 商品 10 点までのため、2 点は入れていません');
		await page.getByRole('button', { name: 'カートに入れる' }).click();
		await expect(page.getByRole('status')).toHaveText('1 商品 10 点までのため、カートに入れられませんでした（カートに 10 点あります）');
		expect(await page.evaluate(() => localStorage.getItem('sokuden-cart'))).toBe('[{"id":"02","quantity":10}]');
		await expect(headerCart(page)).toHaveAttribute('aria-label', 'カート 10 点');
	});

	test('お気に入りは「準備中です」のまま', async ({ page }) => {
		await page.goto('/products/01/');
		await page.getByRole('button', { name: 'お気に入りに追加' }).click();
		await expect(page.getByRole('status')).toHaveText('準備中です');
		await expect(page.getByRole('link', { name: 'カートを見る' })).toBeHidden();
		expect(await page.evaluate(() => localStorage.getItem('sokuden-cart'))).toBeNull();
	});

	test('壊れたデータ・ない id・範囲外の数量は捨てて、エラーにしない', async ({ page }) => {
		const errors: string[] = [];
		page.on('pageerror', (e) => errors.push(e.message));
		await seed(page, '{壊れた');
		await page.reload();
		await expect(page.getByText('カートに商品がありません')).toBeVisible();
		await seed(page, '[{"id":"99","quantity":1},{"id":"01","quantity":0},{"id":"02","quantity":11},{"id":"03","quantity":2.5},{"id":"04","quantity":"2"},{"id":"05","quantity":2}]');
		await page.reload();
		await expect(page.locator('.cart-item')).toHaveCount(1);
		await expect(page.getByLabel('346SD の数量')).toHaveValue('2');
		await expect(headerCart(page)).toHaveAttribute('aria-label', 'カート 2 点');
		expect(errors).toEqual([]);
	});

	test('別のタブで変えたときも反映する', async ({ context }) => {
		const a = await context.newPage();
		const b = await context.newPage();
		await a.goto('/cart');
		await b.goto('/products/03/');
		await expect(a.getByText('カートに商品がありません')).toBeVisible();
		await b.getByLabel('数量').fill('2');
		await b.getByRole('button', { name: 'カートに入れる' }).click();
		// a のタブ：カートの中身と件数が変わる
		await expect(a.locator('.cart-item')).toHaveCount(1);
		await expect(a.getByLabel('SD261 の数量')).toHaveValue('2');
		await expect(a.locator('.site-header__cart').first()).toHaveAttribute('aria-label', 'カート 2 点');
		// a で数量を変えると、b のヘッダーも変わる
		await a.getByLabel('SD261 の数量').fill('5');
		await expect(b.locator('.site-header__cart').first()).toHaveAttribute('aria-label', 'カート 5 点');
		// a で消すと、b のヘッダーも 0 に
		await a.getByRole('button', { name: 'SD261 を削除' }).click();
		await expect(b.locator('.site-header__cart').first()).toHaveAttribute('aria-label', 'カート');
	});

	test('localStorage が使えないときは、その画面の間だけ動かし、文字で伝える', async ({ page }) => {
		await page.addInitScript(() => {
			Object.defineProperty(window, 'localStorage', {
				get() {
					throw new DOMException('denied', 'SecurityError');
				},
			});
		});
		await page.goto('/products/01/');
		await page.getByRole('button', { name: 'カートに入れる' }).click();
		await expect(page.getByRole('status')).toHaveText('カートに入れました。ブラウザに保存できないため、この画面を離れるとカートは空になります');
		await expect(headerCart(page)).toHaveAttribute('aria-label', 'カート 1 点');
		await page.goto('/cart');
		await expect(page.getByText('ブラウザに保存できないため、カートはこの画面の間だけ使えます。ほかのページへ移ると空になります')).toBeVisible();
		await expect(page.getByText('カートに商品がありません')).toBeVisible();
	});

	// Playwright では JavaScript を切ると <noscript> の中が出ない（javaScriptEnabled: false）か、検査の道具も動かない
	// （Chromium の設定で切ったとき）ため、配る HTML を確かめる。画面に出ることはスクリーンショットで確かめた（PR の説明）
	test('JavaScript が使えないときは、その旨を文字で出す（配る HTML）', async ({ request }) => {
		const cart = await (await request.get('/cart')).text();
		expect(cart).toMatch(/<noscript><p class="cart__message">カートを表示するには、ブラウザの JavaScript を有効にしてください<\/p><\/noscript>/);
		// 商品の一覧・請求金額・空の表示は、JavaScript が動くまで出さない
		expect(cart).toMatch(/<div class="cart__content" hidden data-cart-content>/);
		expect(cart).toMatch(/<div class="cart__empty" hidden data-cart-empty>/);
		const detail = await (await request.get('/products/01/')).text();
		expect(detail).toMatch(/<noscript><p class="product-detail__noscript">カートに入れるには、ブラウザの JavaScript を有効にしてください<\/p><\/noscript>/);
	});

	test('ヘッダーの件数：100 以上は「99+」、読み上げは本当の数。丸からはみ出さない', async ({ page }) => {
		const all = JSON.stringify(['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11'].map((id) => ({ id, quantity: 10 })));
		for (const [value, text, label] of [
			['[{"id":"01","quantity":10},{"id":"02","quantity":10},{"id":"03","quantity":10},{"id":"04","quantity":10},{"id":"05","quantity":10},{"id":"06","quantity":10},{"id":"07","quantity":10},{"id":"08","quantity":10},{"id":"09","quantity":10},{"id":"10","quantity":9}]', '99', 'カート 99 点'],
			[all, '99+', 'カート 110 点'],
		]) {
			for (const width of [375, 1440]) {
				await page.setViewportSize({ width, height: 900 });
				await seed(page, value);
				await page.reload();
				await page.evaluate(() => document.fonts.ready);
				const cart = page.locator(width < 1024 ? '.site-header__sp .site-header__cart' : '.site-header__cart--pc');
				await expect(cart).toHaveAttribute('aria-label', label);
				const badge = cart.locator('[data-cart-count]');
				await expect(badge).toHaveText(text);
				// 数字の矩形が丸の矩形に収まり、PC は直径 26 の丸のまま
				const fit = await badge.evaluate((el) => {
					const b = el.getBoundingClientRect();
					const r = document.createRange();
					r.selectNodeContents(el);
					const t = r.getBoundingClientRect();
					return { inside: t.left >= b.left && t.right <= b.right && t.top >= b.top - 0.5 && t.bottom <= b.bottom + 0.5, width: b.width, height: b.height };
				});
				expect(fit.inside, `${text} ${width}px`).toBe(true);
				if (width >= 1024) expect([fit.width, fit.height]).toEqual([26, 26]);
			}
		}
	});

	test('PC ヘッダーのカート：「ランキング」と「ログイン」の間、/cart へ', async ({ page }) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		await seed(page, '[{"id":"01","quantity":3}]');
		await page.reload();
		const cart = page.locator('.site-header__cart--pc');
		await expect(cart).toBeVisible();
		await expect(cart).toHaveAttribute('href', '/cart');
		await expect(cart).toHaveAttribute('aria-label', 'カート 3 点');
		await expect(cart.locator('[data-cart-count]')).toHaveText('3');
		const order = await page.locator('.site-header__pc a').evaluateAll((links) => links.map((a) => a.getAttribute('aria-label') ?? a.textContent!.trim()));
		expect(order).toEqual(['ホーム', 'カテゴリ', 'ランキング', 'カート 3 点', 'ログイン']);
	});
});
