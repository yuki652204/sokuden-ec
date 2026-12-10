import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

// WCAG 2.1 の A と AA
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

const pages = [
	{ name: 'トップ', path: '/' },
	{ name: 'スタイルガイド', path: '/styleguide/' },
	{ name: '商品詳細', path: '/products/01/' },
	{ name: '404', path: '/this-page-does-not-exist' },
];
const widths = [375, 1440];

for (const page of pages) {
	for (const width of widths) {
		test(`axe: ${page.name}（${width}px）`, async ({ page: p }) => {
			await p.setViewportSize({ width, height: 900 });
			await p.goto(page.path);
			await p.evaluate(() => document.fonts.ready);
			const results = await new AxeBuilder({ page: p }).withTags(WCAG_TAGS).analyze();
			const summary = results.violations.map((v) => `${v.id}（${v.impact}）: ${v.nodes.length} 件 — ${v.nodes.map((n) => n.target.join(' ')).join(' / ')}`);
			expect(summary, summary.join('\n')).toEqual([]);
		});
	}
}

// 商品詳細：数量のエラーと「準備中です」を出した状態も検査する
for (const width of [375, 1440]) {
	test(`axe: 商品詳細（${width}px、数量のエラーと「準備中です」を出した状態）`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		await page.goto('/products/01/');
		// 数量のエラーを出したまま、お気に入りで「準備中です」を出す
		await page.getByLabel('数量').fill('11');
		await page.getByRole('button', { name: 'カートに入れる' }).click();
		await expect(page.locator('#quantity-error')).toBeVisible();
		await page.getByRole('button', { name: 'お気に入りに追加' }).click();
		await expect(page.getByRole('status')).toHaveText('準備中です');
		const results = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
		const summary = results.violations.map((v) => `${v.id}（${v.impact}）: ${v.nodes.length} 件`);
		expect(summary, summary.join('\n')).toEqual([]);
	});
}

// SP のメニューを開いた状態も検査する
test('axe: トップ（375px、メニューを開いた状態）', async ({ page }) => {
	await page.setViewportSize({ width: 375, height: 900 });
	await page.goto('/');
	await page.getByRole('button', { name: 'メニュー' }).click();
	await expect(page.locator('#site-header-menu')).toBeVisible();
	const results = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
	const summary = results.violations.map((v) => `${v.id}（${v.impact}）: ${v.nodes.length} 件`);
	expect(summary, summary.join('\n')).toEqual([]);
});
