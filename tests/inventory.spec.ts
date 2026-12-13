import { test, expect, type Page } from '@playwright/test';
import { axe } from './helpers/a11y';
import { ORDER_ID, mockCheckout, mockGetOrder, sampleOrder } from './helpers/orders';

// 在庫の表示（PR #30）。test:a11y は静的なファイルの server で動くため、GET /api/inventory は page.route で返す
// （本物の在庫の確保は tests/worker/inventory.test.ts で確かめる）

/** 09 は残り 1（残りわずか）、08 は 0（売り切れ）、ほかは 5 */
const STOCKS: Record<string, number> = { '01': 5, '02': 5, '03': 5, '04': 5, '05': 5, '06': 5, '07': 5, '08': 0, '09': 1, '10': 1, '11': 0 };

const mockInventory = async (page: Page, stocks: Record<string, number> = STOCKS) => {
	await page.route('**/api/inventory', (route) =>
		route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: Object.entries(stocks).map(([product_id, stock]) => ({ product_id, stock })) }) }),
	);
};

const violations = async (page: Page) => (await axe(page).analyze()).violations.map((v) => `${v.id}（${v.impact}）: ${v.nodes.map((n) => n.target.join(' ')).join(' / ')}`);

/** 文字と背景の色の比（WCAG 2.1）。背景は要素か、いちばん近い親の background-color */
const contrastOf = (page: Page, selector: string) =>
	page.locator(selector).first().evaluate((el) => {
		const parse = (c: string) => (c.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
		const lum = (rgb: number[]) => {
			const [r, g, b] = rgb.map((v) => {
				const s = v / 255;
				return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
			});
			return 0.2126 * r + 0.7152 * g + 0.0722 * b;
		};
		// 背景が透明なら、親をたどって最初の色を使う（なければ白）
		let bg = 'rgb(255, 255, 255)';
		for (let node: Element | null = el; node; node = node.parentElement) {
			const c = getComputedStyle(node).backgroundColor;
			if (c !== 'transparent' && !/rgba\(.*,\s*0\)$/.test(c)) {
				bg = c;
				break;
			}
		}
		const [a, b] = [lum(parse(getComputedStyle(el).color)), lum(parse(bg))].sort((x, y) => y - x);
		return (a + 0.05) / (b + 0.05);
	});

test.describe('在庫の表示', () => {
	for (const width of [375, 1440]) {
		test(`商品一覧（${width}px）：在庫 0 は「売り切れ」、1〜2 は「残りわずか」、それ以上は出さない。比 4.5 以上、axe の違反なし`, async ({ page }) => {
			await page.setViewportSize({ width, height: 900 });
			await mockInventory(page);
			await page.goto('/');
			const card = (model: string) => page.locator('.product-card').filter({ has: page.getByRole('link', { name: model, exact: true }) }).first();
			await expect(card('446SD').locator('.stock-label')).toHaveText('売り切れ');
			await expect(card('SD0516').locator('.stock-label')).toHaveText('残りわずか');
			await expect(card('SD466').locator('.stock-label')).toBeHidden();
			expect(await contrastOf(page, '.stock-label--sold-out')).toBeGreaterThanOrEqual(4.5);
			expect(await contrastOf(page, '.stock-label--low')).toBeGreaterThanOrEqual(4.5);
			// 表示は画像の右上に重ねる（カードの高さを変えない）
			const [withLabel, without] = await Promise.all([card('446SD').boundingBox(), card('SD466').boundingBox()]);
			expect(withLabel?.height).toBe(without?.height);
			expect(await violations(page)).toEqual([]);
		});

		test(`商品詳細（${width}px）・売り切れ：「カートに入れる」は disabled で、読み上げも「売り切れ」。文字の比 4.5 以上、axe の違反なし`, async ({ page }) => {
			await page.setViewportSize({ width, height: 900 });
			await mockInventory(page);
			await page.goto('/products/08/');
			const button = page.getByRole('button', { name: '売り切れ', exact: true });
			await expect(button).toBeDisabled();
			await expect(page.getByRole('button', { name: 'カートに入れる' })).toHaveCount(0);
			await expect(page.locator('.product-detail .stock-label')).toHaveText('売り切れ');
			await expect(page.getByLabel('数量')).toBeDisabled();
			expect(await contrastOf(page, '.product-detail__cart')).toBeGreaterThanOrEqual(4.5);
			expect(await violations(page)).toEqual([]);
		});
	}

	test('商品詳細・残りわずか（在庫 1）：2 点は選べず、エラーを出す。1 点なら入れられる', async ({ page }) => {
		await mockInventory(page);
		await page.goto('/products/09/');
		await expect(page.locator('.product-detail .stock-label')).toHaveText('残りわずか');
		await expect(page.getByLabel('数量')).toHaveAttribute('max', '1');
		await page.getByLabel('数量').fill('2');
		await page.getByRole('button', { name: 'カートに入れる' }).click();
		await expect(page.locator('#quantity-error')).toHaveText('在庫が残り 1 点のため、1 点までにしてください');
		await expect(page.getByLabel('数量')).toHaveAttribute('aria-invalid', 'true');
		await page.getByLabel('数量').fill('1');
		await page.getByRole('button', { name: 'カートに入れる' }).click();
		await expect(page.getByRole('status')).toHaveText('カートに入れました');
	});

	test('在庫を読めない（API がない・失敗）：何も出さず、今までどおり入れられる（決めるのはサーバー）', async ({ page }) => {
		await page.route('**/api/inventory', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"internal"}' }));
		await page.goto('/products/08/');
		await expect(page.locator('.product-detail .stock-label')).toBeHidden();
		await page.getByRole('button', { name: 'カートに入れる' }).click();
		await expect(page.getByRole('status')).toHaveText('カートに入れました');
	});

	test('カート：在庫より多い数はエラー（売り切れは「削除してください」）。数を減らせば消える', async ({ page }) => {
		await mockInventory(page);
		await page.goto('/cart');
		await page.evaluate(() => localStorage.setItem('sokuden-cart', '[{"id":"01","quantity":2},{"id":"09","quantity":3},{"id":"08","quantity":1}]'));
		await page.reload();
		await expect(page.locator('#cart-quantity-09-error')).toHaveText('在庫が残り 1 点のため、1 点までにしてください');
		await expect(page.locator('#cart-quantity-08-error')).toHaveText('売り切れです。削除してください');
		await expect(page.locator('#cart-quantity-01-error')).toHaveText('');
		await expect(page.locator('.cart-item').filter({ hasText: 'SD0516' }).locator('.stock-label')).toHaveText('残りわずか');
		await page.getByLabel('SD0516 の数量').fill('1');
		await expect(page.locator('#cart-quantity-09-error')).toHaveText('');
	});

	for (const width of [375, 1440]) {
		test(`「お支払いへ」で 409（在庫が足りない）（${width}px）：カートに戻し、どの商品が足りないかを role="alert" で出す。axe の違反なし`, async ({ page }) => {
			await page.setViewportSize({ width, height: 900 });
			await mockInventory(page);
			await page.goto('/cart');
			await page.evaluate(() => localStorage.setItem('sokuden-cart', '[{"id":"01","quantity":3},{"id":"09","quantity":2}]'));
			await mockGetOrder(page, { status: 200, body: sampleOrder() });
			await mockCheckout(page, {
				status: 409,
				body: { error: 'out_of_stock', message: '在庫が足りない商品があります', items: [{ product_id: '09', available: 1 }] },
			});
			await page.goto(`/checkout/review/?id=${ORDER_ID}`);
			await page.getByRole('button', { name: 'お支払いへ', exact: true }).click();
			await page.waitForURL(/\/cart$/);
			const alert = page.getByRole('alert');
			await expect(alert).toHaveText('在庫が足りない商品があります：SD0516（残り 1 点）。数量を減らすか、削除してください');
			expect(await contrastOf(page, '.cart__alert')).toBeGreaterThanOrEqual(4.5);
			expect(await violations(page)).toEqual([]);
			// 知らせは 1 回だけ（読み込み直すと出ない）
			await page.reload();
			await expect(page.locator('.cart__alert')).toHaveText('');
		});
	}

	test('409 でも在庫の話でない（注文が支払い待ちでない）：カートに戻さず、今までの文を出す', async ({ page }) => {
		await mockGetOrder(page, { status: 200, body: sampleOrder() });
		await mockCheckout(page, { status: 409, body: { error: 'not_pending_payment' } });
		await page.goto(`/checkout/review/?id=${ORDER_ID}`);
		await page.getByRole('button', { name: 'お支払いへ', exact: true }).click();
		await expect(page.locator('[data-review-payment-error]')).toHaveText('お支払いの画面を開けませんでした。時間をおいてもう一度お試しください');
		await expect(page).toHaveURL(/\/checkout\/review\//);
	});
});
