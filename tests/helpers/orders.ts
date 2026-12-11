/**
 * 画面のテスト（Playwright）で /api/orders の代わりをする。test:a11y は静的なファイルの server で動くため、
 * API は page.route で返す（本物の Worker の動きは tests/worker/ で確かめる）。
 */
import type { Page, Request } from '@playwright/test';

export const ORDER_ID = '0b7e6c2a-1f3d-4c5e-9a8b-7d6c5b4a3f21';

export type ReviewOrder = {
	orderId: string;
	status: string;
	createdAt: number;
	items: { lineNo: number; productId: string; productName: string; unitPrice: number; quantity: number; lineAmount: number }[];
	amounts: { subtotal: number; shipping: number; total: number; tax: number };
	shipping: { name: string; postalCode: string; prefecture: string; city: string; address: string; tel: string } | null;
};

/** 確認ページの見本（2,980 × 3 ＋ 9,999 × 1 = 18,939 円、送料無料） */
export const sampleOrder = (overrides: Partial<ReviewOrder> = {}): ReviewOrder => ({
	orderId: ORDER_ID,
	status: 'pending_payment',
	createdAt: 1_800_000_000,
	items: [
		{ lineNo: 1, productId: '01', productName: 'チェーンソー SD466', unitPrice: 2980, quantity: 3, lineAmount: 8940 },
		{ lineNo: 2, productId: '06', productName: 'チェーンソー SD150', unitPrice: 9999, quantity: 1, lineAmount: 9999 },
	],
	amounts: { subtotal: 18939, shipping: 0, total: 18939, tax: 1721 },
	shipping: { name: '速伝 太郎', postalCode: '100-0001', prefecture: '東京都', city: '千代田区', address: '1-2-3 速伝ビル 101', tel: '09012345678' },
	...overrides,
});

type Reply = { status: number; body: unknown; delayMs?: number };

/** POST /api/orders の返事を決める。送られた要求を記録する */
export const mockCreateOrder = async (page: Page, replies: Reply | ((request: Request, count: number) => Reply)) => {
	const requests: Request[] = [];
	await page.route('**/api/orders', async (route) => {
		const request = route.request();
		requests.push(request);
		const reply = typeof replies === 'function' ? replies(request, requests.length) : replies;
		if (reply.delayMs) await new Promise((resolve) => setTimeout(resolve, reply.delayMs));
		await route.fulfill({ status: reply.status, contentType: 'application/json', body: JSON.stringify(reply.body) });
	});
	return requests;
};

/** GET /api/orders/:id の返事を決める */
export const mockGetOrder = async (page: Page, reply: Reply) => {
	await page.route('**/api/orders/*', (route) =>
		route.fulfill({ status: reply.status, contentType: 'application/json', headers: { 'Cache-Control': 'no-store' }, body: JSON.stringify(reply.body) }),
	);
};

/** POST /api/orders/:id/checkout の返事を決める。送られた要求を記録する（* は / をまたがないので GET の mock とは重ならない） */
export const mockCheckout = async (page: Page, replies: Reply | ((request: Request, count: number) => Reply)) => {
	const requests: Request[] = [];
	await page.route('**/api/orders/*/checkout', async (route) => {
		const request = route.request();
		requests.push(request);
		const reply = typeof replies === 'function' ? replies(request, requests.length) : replies;
		if (reply.delayMs) await new Promise((resolve) => setTimeout(resolve, reply.delayMs));
		await route.fulfill({ status: reply.status, contentType: 'application/json', headers: { 'Cache-Control': 'no-store' }, body: JSON.stringify(reply.body) });
	});
	return requests;
};

/** 見本の Stripe の支払い画面の URL（テストでは移る前に止める） */
export const STRIPE_CHECKOUT_URL = 'https://checkout.stripe.com/c/pay/cs_test_playwright';
