import { test, expect } from '@playwright/test';
import { expectTargetSize, runAxe } from './helpers/a11y';
import { ORDER_ID, mockGetOrder, sampleOrder } from './helpers/orders';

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

	test('「お支払いへ（準備中）」は押せない。準備中であることは名前で読み上げられる', async ({ page }) => {
		await mockGetOrder(page, { status: 200, body: sampleOrder() });
		await page.goto(REVIEW);
		const pay = page.getByRole('button', { name: 'お支払いへ（準備中）' });
		await expect(pay).toBeVisible();
		await expect(pay).toBeDisabled();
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
			await expectTargetSize(page.getByRole('button', { name: 'お支払いへ（準備中）' }), 44);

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
