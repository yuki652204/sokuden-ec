// カート・配送先・確認ページの金額の表示がそろっているか（数量 3：送料 ¥800、数量 4：送料「無料」）
import { test, expect, type Page } from '@playwright/test';
import { priceOrder } from '../src/lib/pricing';
import { ORDER_ID, mockCreateOrder, mockGetOrder, sampleOrder } from './helpers/orders';

type Shown = { subtotal: string; shipping: string; total: string; tax: string };
const text = async (page: Page, selector: string) => ((await page.locator(selector).textContent()) ?? '').trim();

const cases: { quantity: number; expected: Shown }[] = [
	// 2,980 × 3 = 8,940（10,000 円未満なので送料 800）、消費税 (8,940 + 800) × 10 ÷ 110 = 885.4… → 885
	{ quantity: 3, expected: { subtotal: '¥8,940', shipping: '¥800', total: '¥9,740', tax: '¥885' } },
	// 2,980 × 4 = 11,920（送料無料）、消費税 11,920 × 10 ÷ 110 = 1,083.6… → 1,083
	{ quantity: 4, expected: { subtotal: '¥11,920', shipping: '無料', total: '¥11,920', tax: '¥1,083' } },
];

for (const { quantity, expected } of cases) {
	test(`数量 ${quantity}：カート・配送先・確認ページで、小計・送料・合計・消費税が同じ表示（${expected.shipping}）`, async ({ page }) => {
		// 確認ページの API は、サーバーと同じ関数（src/lib/pricing.ts）で出した金額を返す
		const amounts = priceOrder([{ unitPrice: 2980, quantity }]);
		await mockCreateOrder(page, { status: 201, body: { orderId: ORDER_ID } });
		await mockGetOrder(page, {
			status: 200,
			body: sampleOrder({ items: [{ lineNo: 1, productId: '01', productName: 'チェーンソー SD466', unitPrice: 2980, quantity, lineAmount: amounts.subtotal }], amounts }),
		});

		await page.goto('/cart');
		await page.evaluate((q) => localStorage.setItem('sokuden-cart', JSON.stringify([{ id: '01', quantity: q }])), quantity);
		await page.reload();
		await expect(page.locator('[data-cart-total]')).not.toBeEmpty();
		const cart: Shown = {
			subtotal: await text(page, '[data-cart-subtotal]'),
			shipping: await text(page, '[data-cart-shipping]'),
			total: await text(page, '[data-cart-total]'),
			tax: await text(page, '[data-cart-tax]'),
		};

		await page.getByRole('link', { name: '購入手続きへ進む' }).click();
		await expect(page.locator('[data-order-total]')).not.toBeEmpty();
		const shippingPage: Shown = {
			subtotal: await text(page, '[data-order-subtotal]'),
			shipping: await text(page, '[data-order-shipping]'),
			total: await text(page, '[data-order-total]'),
			tax: await text(page, '[data-order-tax]'),
		};

		await page.getByLabel('氏名').fill('速伝 太郎');
		await page.getByLabel('郵便番号').fill('100-0001');
		await page.getByLabel('都道府県').selectOption('東京都');
		await page.getByLabel('市区町村').fill('千代田区');
		await page.getByLabel('番地/建物名').fill('1-2-3');
		await page.getByLabel('電話番号').fill('0312345678');
		await page.getByRole('button', { name: 'お支払いへ進む' }).click();
		await expect(page.locator('[data-review-content]')).toBeVisible();
		const taxNote = await text(page, '[data-review-tax]');
		const review: Shown = {
			subtotal: await text(page, '[data-review-subtotal]'),
			shipping: await text(page, '[data-review-shipping]'),
			total: await text(page, '[data-review-total]'),
			tax: taxNote.replace(/^（うち消費税 (.+)）$/, '$1'),
		};

		expect(cart, 'カート').toEqual(expected);
		expect(shippingPage, '配送先').toEqual(expected);
		expect(review, '確認ページ').toEqual(expected);
		expect(taxNote).toBe(`（うち消費税 ${expected.tax}）`);
		// 確認ページの商品の行も同じ形
		await expect(page.locator('[data-review-item-unit-price]')).toHaveText('¥2,980');
		await expect(page.locator('[data-review-item-amount]')).toHaveText(expected.subtotal);
	});
}
