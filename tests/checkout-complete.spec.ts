import { test, expect, type Page } from '@playwright/test';
import { contrastOf, expectTargetSize, runAxe } from './helpers/a11y';
import { ORDER_ID, sampleOrder } from './helpers/orders';

// Stripe の支払い画面から戻るページ。状態は GET /api/orders/:id で見る（ここでは page.route で返す）
const COMPLETE = `/checkout/complete/?id=${ORDER_ID}&session_id=cs_test_playwright`;
const CART = '[{"id":"01","quantity":3}]';

/** 順に返す状態（最後のものを繰り返す）。404 は 'not_found' */
const mockStatuses = async (page: Page, statuses: string[]) => {
	const requests: string[] = [];
	await page.route('**/api/orders/*', (route) => {
		requests.push(new URL(route.request().url()).pathname);
		const status = statuses[Math.min(requests.length - 1, statuses.length - 1)];
		if (status === 'not_found') return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not_found"}' });
		return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(sampleOrder({ status })) });
	});
	return requests;
};

/** カートに商品を入れてから、完了ページを開く */
const openWithCart = async (page: Page, url = COMPLETE) => {
	await page.goto('/');
	await page.evaluate((cart) => localStorage.setItem('sokuden-cart', cart), CART);
	await page.goto(url);
};
const cartInStorage = (page: Page) => page.evaluate(() => localStorage.getItem('sokuden-cart'));
const status = (page: Page) => page.locator('[data-complete-status]');

test.describe('お支払いの確認（/checkout/complete/）', () => {
	test('paid：注文番号と「ご注文ありがとうございました」。このときにカートを空にする', async ({ page }) => {
		const requests = await mockStatuses(page, ['paid']);
		await openWithCart(page);
		await expect(page).toHaveTitle('お支払いの確認 | 速伝promotion（デモ）');
		await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
		await expect(status(page)).toHaveAttribute('aria-live', 'polite');
		await expect(status(page)).toContainText('ご注文ありがとうございました');
		await expect(status(page)).toContainText(`注文番号：${ORDER_ID}`);
		await expect(page.locator('main').getByRole('link', { name: 'トップページへ' })).toHaveAttribute('href', '/');
		await expect.poll(() => cartInStorage(page)).toBe('[]');
		expect(requests).toEqual([`/api/orders/${ORDER_ID}`]);
	});

	test('pending_payment → paid：2 秒おきに見直し、paid になったら出し方を変える', async ({ page }) => {
		await page.clock.install();
		const requests = await mockStatuses(page, ['pending_payment', 'pending_payment', 'paid']);
		await openWithCart(page);
		await expect(status(page)).toHaveText('お支払いを確認しています');
		expect(await cartInStorage(page)).toBe(CART);
		await page.clock.runFor(2000);
		await expect.poll(() => requests.length).toBe(2);
		await page.clock.runFor(2000);
		await expect(status(page)).toContainText('ご注文ありがとうございました');
		await expect.poll(() => cartInStorage(page)).toBe('[]');
	});

	test('pending_payment のまま：最初の 1 回と見直し 5 回のあと、時間がかかっている旨を出す。カートは消さない', async ({ page }) => {
		await page.clock.install();
		const requests = await mockStatuses(page, ['pending_payment']);
		await openWithCart(page);
		await expect(status(page)).toHaveText('お支払いを確認しています');
		for (let i = 0; i < 5; i++) await page.clock.runFor(2000);
		await expect(status(page)).toHaveText('確認に時間がかかっています。しばらくしてからこのページを開き直してください');
		await page.clock.runFor(10_000);
		expect(requests).toHaveLength(6);
		expect(await cartInStorage(page)).toBe(CART);
		await expect(page.locator('main').getByRole('link')).toHaveCount(0);
	});

	for (const [label, statuses, message] of [
		['expired', ['expired'], 'お支払いの期限が切れたため、ご注文は完了していません'],
		['見つからない（他人の注文・Cookie がない：404）', ['not_found'], 'ご注文が見つかりませんでした'],
	] as const) {
		test(`${label}：カートに戻るリンク。カートは消さない。状態は見えない`, async ({ page }) => {
			await mockStatuses(page, [...statuses]);
			await openWithCart(page);
			await expect(status(page)).toHaveText(message);
			await expect(page.locator('main').getByRole('link', { name: 'カートに戻る' })).toHaveAttribute('href', '/cart');
			await expect(page.getByText('ご注文ありがとうございました')).toHaveCount(0);
			await expect(page.getByText(/注文番号/)).toBeHidden();
			expect(await cartInStorage(page)).toBe(CART);
		});
	}

	test('2 段決済で在庫がなくなり取り消した注文（expired ＋ paymentCanceledReason: out_of_stock）：請求がない旨を読み上げ、カートに戻るリンク。カートは消さない', async ({ page }) => {
		await page.route('**/api/orders/*', (route) =>
			route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...sampleOrder({ status: 'expired' }), paymentCanceledReason: 'out_of_stock' }) }),
		);
		await openWithCart(page);
		await expect(status(page)).toHaveAttribute('aria-live', 'polite');
		await expect(status(page)).toHaveText('在庫がなくなったため、お支払いを取り消しました。カードへの請求はありません');
		await expect(page.locator('main').getByRole('link', { name: 'カートに戻る' })).toHaveAttribute('href', '/cart');
		await expect(page.getByText('ご注文ありがとうございました')).toHaveCount(0);
		expect(await contrastOf(page, '[data-complete-message]')).toBeGreaterThanOrEqual(4.5);
		expect(await cartInStorage(page)).toBe(CART);
	});

	test('id がない：注文の API に問い合わせず「ご注文が見つかりませんでした」。カートは消さない', async ({ page }) => {
		const requests: string[] = [];
		// 商品カードの在庫（/api/inventory）は数えない。確かめるのは注文の API だけ
		page.on('request', (r) => r.url().includes('/api/orders') && requests.push(r.url()));
		await openWithCart(page, '/checkout/complete/?session_id=cs_test');
		await expect(status(page)).toHaveText('ご注文が見つかりませんでした');
		expect(requests).toEqual([]);
		expect(await cartInStorage(page)).toBe(CART);
	});

	test('URL の引数では paid にならない：session_id や status を付けても、API が pending_payment ならカートを消さない', async ({ page }) => {
		await page.clock.install();
		await mockStatuses(page, ['pending_payment']);
		await openWithCart(page, `${COMPLETE}&status=paid&payment_status=paid`);
		await expect(status(page)).toHaveText('お支払いを確認しています');
		expect(await cartInStorage(page)).toBe(CART);
	});

	test('リンクはキーボードで押せる（Tab で移り Enter）', async ({ page }) => {
		await mockStatuses(page, ['expired']);
		await openWithCart(page);
		const link = page.locator('main').getByRole('link', { name: 'カートに戻る' });
		await expect(link).toBeVisible();
		for (let i = 0; i < 40 && !(await link.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press('Tab');
		await expect(link).toBeFocused();
		expect(await link.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe('none');
		await page.keyboard.press('Enter');
		await page.waitForURL('**/cart');
	});

	test('検索エンジンに載せない（noindex）。JavaScript が使えないときは、その旨を文字で出す', async ({ request }) => {
		const html = await (await request.get('/checkout/complete/')).text();
		expect(html).toMatch(/<meta name="robots" content="noindex, nofollow"/);
		expect(html).toContain('お支払いの結果を表示するには、ブラウザの JavaScript を有効にしてください');
	});

	for (const width of [375, 1440]) {
		test(`axe・押せる範囲（${width}px、paid・expired・在庫がなくなって取り消した）`, async ({ page }) => {
			await page.setViewportSize({ width, height: 900 });
			await mockStatuses(page, ['paid']);
			await page.goto(COMPLETE);
			await expect(status(page)).toContainText('ご注文ありがとうございました');
			let violations = await runAxe(page);
			expect(violations, violations.join('\n')).toEqual([]);
			await expectTargetSize(page.locator('main').getByRole('link', { name: 'トップページへ' }), 44);

			await page.unroute('**/api/orders/*');
			await mockStatuses(page, ['expired']);
			await page.reload();
			await expect(status(page)).toContainText('期限が切れた');
			violations = await runAxe(page);
			expect(violations, violations.join('\n')).toEqual([]);
			await expectTargetSize(page.locator('main').getByRole('link', { name: 'カートに戻る' }), 44);

			// 在庫がなくなって取り消した注文
			await page.unroute('**/api/orders/*');
			await page.route('**/api/orders/*', (route) =>
				route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...sampleOrder({ status: 'expired' }), paymentCanceledReason: 'out_of_stock' }) }),
			);
			await page.reload();
			await expect(status(page)).toContainText('お支払いを取り消しました');
			violations = await runAxe(page);
			expect(violations, violations.join('\n')).toEqual([]);
			expect(await contrastOf(page, '[data-complete-message]')).toBeGreaterThanOrEqual(4.5);
		});
	}
});
