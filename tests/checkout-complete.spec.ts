import { test, expect } from '@playwright/test';
import { expectTargetSize, runAxe } from './helpers/a11y';

// Stripe の支払い画面から戻るページ（仮）。支払いの結果は次の PR で webhook から出す
const COMPLETE = '/checkout/complete/?session_id=cs_test_playwright';

test.describe('お支払いの確認（仮）', () => {
	test('「お支払いの結果を確認しています。」とトップへのリンクだけ。h1 は 1 つ。API は呼ばない', async ({ page }) => {
		const requested: string[] = [];
		page.on('request', (r) => r.url().includes('/api/') && requested.push(r.url()));
		await page.goto(COMPLETE);
		await expect(page).toHaveTitle('お支払いの確認 | 速伝promotion（デモ）');
		await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
		await expect(page.locator('main').getByText('お支払いの結果を確認しています。')).toBeVisible();
		await expect(page.locator('main').getByRole('link')).toHaveCount(1);
		await expect(page.locator('main').getByRole('link', { name: 'トップページへ' })).toHaveAttribute('href', '/');
		await page.waitForTimeout(300);
		expect(requested).toEqual([]);
	});

	test('検索エンジンに載せない（noindex）', async ({ request }) => {
		const html = await (await request.get('/checkout/complete/')).text();
		expect(html).toMatch(/<meta name="robots" content="noindex, nofollow"/);
	});

	for (const width of [375, 1440]) {
		test(`axe・押せる範囲（${width}px）`, async ({ page }) => {
			await page.setViewportSize({ width, height: 900 });
			await page.goto(COMPLETE);
			const violations = await runAxe(page);
			expect(violations, violations.join('\n')).toEqual([]);
			await expectTargetSize(page.locator('main').getByRole('link', { name: 'トップページへ' }), 44);
		});
	}
});
