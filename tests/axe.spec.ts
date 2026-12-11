import { test, expect } from '@playwright/test';
import { axe, runAxe } from './helpers/a11y';

// WCAG 2.1 の A と AA に、WCAG 2.2 の target-size（押せる範囲 最低 24px）だけを足す（tests/helpers/a11y.ts）

const pages = [
	{ name: 'トップ', path: '/' },
	{ name: 'スタイルガイド', path: '/styleguide/' },
	{ name: '商品詳細', path: '/products/01/' },
	{ name: 'カート（空）', path: '/cart' },
	{ name: '配送先（カートが空）', path: '/checkout/shipping' },
	{ name: 'ご注文内容の確認（注文が見つからない）', path: '/checkout/review/' },
	{ name: 'お支払いの確認（仮）', path: '/checkout/complete/' },
	{ name: '404', path: '/this-page-does-not-exist' },
];
const widths = [375, 1440];

for (const page of pages) {
	for (const width of widths) {
		test(`axe: ${page.name}（${width}px）`, async ({ page: p }) => {
			await p.setViewportSize({ width, height: 900 });
			await p.goto(page.path);
			await p.evaluate(() => document.fonts.ready);
			const results = await axe(p).analyze();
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
		const results = await axe(page).analyze();
		const summary = results.violations.map((v) => `${v.id}（${v.impact}）: ${v.nodes.length} 件`);
		expect(summary, summary.join('\n')).toEqual([]);
	});
}

// カート：商品あり、数量のエラー、localStorage が使えないとき
for (const width of [375, 1440]) {
	test(`axe: カート（${width}px、商品あり・数量のエラー）`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		await page.goto('/cart');
		await page.evaluate(() => localStorage.setItem('sokuden-cart', '[{"id":"01","quantity":3},{"id":"06","quantity":1},{"id":"10","quantity":2}]'));
		await page.reload();
		await expect(page.locator('.cart-item')).toHaveCount(3);
		let results = await axe(page).analyze();
		expect(results.violations.map((v) => `${v.id}: ${v.nodes.length}`), '商品あり').toEqual([]);
		await page.getByLabel('SD466 の数量').fill('11');
		await page.getByLabel('SD466 の数量').press('Tab');
		await expect(page.locator('#cart-quantity-01-error')).toBeVisible();
		results = await axe(page).analyze();
		expect(results.violations.map((v) => `${v.id}: ${v.nodes.length}`), 'エラー').toEqual([]);
	});
}

// 配送先：商品あり、入力のエラー、送信できなかった後（サーバーの返事は page.route で決める）
for (const width of [375, 1440]) {
	test(`axe: 配送先（${width}px、商品あり・入力のエラー・送信できなかった後）`, async ({ page }) => {
		await page.route('**/api/orders', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"internal"}' }));
		await page.setViewportSize({ width, height: 900 });
		await page.goto('/cart');
		await page.evaluate(() => localStorage.setItem('sokuden-cart', '[{"id":"01","quantity":1},{"id":"06","quantity":1}]'));
		await page.goto('/checkout/shipping');
		await expect(page.locator('.order-item')).toHaveCount(2);
		let results = await axe(page).analyze();
		expect(results.violations.map((v) => `${v.id}: ${v.nodes.length}`), '商品あり').toEqual([]);
		await page.getByRole('button', { name: 'お支払いへ進む' }).click();
		await expect(page.locator('#shipping-tel-error')).toBeVisible();
		results = await axe(page).analyze();
		expect(results.violations.map((v) => `${v.id}: ${v.nodes.length}`), 'エラー').toEqual([]);
		await page.getByLabel('氏名').fill('速伝 太郎');
		await page.getByLabel('郵便番号').fill('1000001');
		await page.getByLabel('都道府県').selectOption('東京都');
		await page.getByLabel('市区町村').fill('千代田区');
		await page.getByLabel('番地/建物名').fill('1-2-3');
		await page.getByLabel('電話番号').fill('09012345678');
		await page.getByRole('button', { name: 'お支払いへ進む' }).click();
		await expect(page.getByRole('status')).toHaveText('送信できませんでした。時間をおいてもう一度お試しください');
		results = await axe(page).analyze();
		expect(results.violations.map((v) => `${v.id}: ${v.nodes.length}`), '送信できなかった後').toEqual([]);
	});
}

test('axe: カート（375px、localStorage が使えないとき）', async ({ page }) => {
	await page.setViewportSize({ width: 375, height: 900 });
	await page.addInitScript(() => Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('denied', 'SecurityError'); } }));
	await page.goto('/cart');
	await expect(page.locator('[data-cart-storage-notice]')).toBeVisible();
	const results = await axe(page).analyze();
	expect(results.violations.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([]);
});

// SP のメニューを開いた状態も検査する
test('axe: トップ（375px、メニューを開いた状態）', async ({ page }) => {
	await page.setViewportSize({ width: 375, height: 900 });
	await page.goto('/');
	await page.getByRole('button', { name: 'メニュー' }).click();
	await expect(page.locator('#site-header-menu')).toBeVisible();
	const results = await axe(page).analyze();
	const summary = results.violations.map((v) => `${v.id}（${v.impact}）: ${v.nodes.length} 件`);
	expect(summary, summary.join('\n')).toEqual([]);
});

// target-size は WCAG 2.1 のタグに入らないため、個別に有効にしている。本当に動いているかを確かめる
test('axe: target-size のルールが動いている（配送先 375px）', async ({ page }) => {
	await page.setViewportSize({ width: 375, height: 900 });
	await page.goto('/cart');
	await page.evaluate(() => localStorage.setItem('sokuden-cart', '[{"id":"01","quantity":1}]'));
	await page.goto('/checkout/shipping');
	await expect(page.locator('.order-item')).toHaveCount(1);
	const violations = await runAxe(page);
	expect(violations, violations.join('\n')).toEqual([]);
});
