// 「無視する」と決めた webhook のイベントは、必ず記録して 200 を返す（本番とプレビューの両方の ENVIRONMENT で確かめる）。
// プレビューと本番は同じ Stripe のサンドボックスを使うので、ほかの環境の注文の知らせが届く（その注文はこの D1 にない）
import { env } from 'cloudflare:workers';
import Stripe from 'stripe';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleStripeWebhook } from '../../worker/webhook';

const SECRET = 'whsec_vitest_dummy';

/** 本物のイベントの形（stripe trigger や、ほかの環境で払った注文の知らせ） */
const sessionEvent = (session: Record<string, unknown>) => ({
	id: `evt_${crypto.randomUUID()}`,
	object: 'event',
	api_version: '2026-11-18.endive',
	created: 1_800_000_000,
	livemode: false,
	type: 'checkout.session.completed',
	data: {
		object: {
			id: `cs_test_${crypto.randomUUID()}`,
			object: 'checkout.session',
			mode: 'payment',
			payment_status: 'paid',
			amount_total: 9740,
			currency: 'jpy',
			payment_intent: `pi_${crypto.randomUUID()}`,
			customer_details: { email: 'taro@example.com' },
			...session,
		},
	},
});

const send = async (event: unknown, environment: string, options: { secret?: string; envSecret?: string } = {}) => {
	const payload = JSON.stringify(event);
	const signature = await Stripe.webhooks.generateTestHeaderStringAsync({ payload, secret: options.secret ?? SECRET, cryptoProvider: Stripe.createSubtleCryptoProvider() });
	const request = new Request('https://shop.example/api/stripe/webhook', { method: 'POST', headers: { 'Stripe-Signature': signature }, body: payload });
	return handleStripeWebhook(request, { ...env, ENVIRONMENT: environment, STRIPE_WEBHOOK_SECRET: options.envSecret ?? SECRET });
};

const recorded = (eventId: string) => env.DB.prepare('SELECT order_id, result FROM stripe_events WHERE event_id = ?1').bind(eventId).first<{ order_id: string | null; result: string }>();
const counts = async () => {
	const [o, s, r] = await env.DB.batch([
		env.DB.prepare("SELECT COUNT(*) AS n, SUM(status = 'paid') AS paid FROM orders"),
		env.DB.prepare('SELECT COUNT(*) AS n FROM order_shipping'),
		env.DB.prepare('SELECT COUNT(*) AS n FROM refunds'),
	]);
	return { orders: o.results[0], shipping: s.results[0], refunds: r.results[0] };
};

/** Stripe の API（返金）が呼ばれたら記録する */
const watchStripe = () => {
	const calls: string[] = [];
	const original = globalThis.fetch;
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const url = new URL(new Request(input, init).url);
		if (url.hostname === 'api.stripe.com') {
			calls.push(url.pathname);
			return new Response('{}', { status: 500 });
		}
		return original(input, init);
	});
	return calls;
};

afterEach(() => {
	vi.restoreAllMocks();
});

for (const own of ['production', 'preview']) {
	const other = own === 'production' ? 'preview' : 'production';

	describe(`ENVIRONMENT = ${own}：無視するイベントは記録して 200`, () => {
		for (const [label, environment, expected] of [
			['environment が production で、その注文はこの D1 にない', 'production', own === 'production' ? 'ignored:order_not_found' : 'ignored:other_env'],
			['environment が preview で、その注文はこの D1 にない', 'preview', own === 'preview' ? 'ignored:order_not_found' : 'ignored:other_env'],
			[`environment は合っている（${own}）が、注文がない`, own, 'ignored:order_not_found'],
			[`ほかの環境（${other}）の注文`, other, 'ignored:other_env'],
		] as const) {
			it(`${label} → 200、${expected} を記録。注文・返金・refunds は変わらない`, async () => {
				const orderId = crypto.randomUUID(); // この D1 にない注文
				const calls = watchStripe();
				const before = await counts();
				const event = sessionEvent({ metadata: { order_id: orderId, environment }, client_reference_id: orderId });
				const response = await send(event, own);
				expect(response.status).toBe(200);
				expect(await recorded(event.id)).toEqual({ order_id: orderId, result: expected });
				expect(await counts()).toEqual(before);
				expect(calls).toEqual([]);
				// 同じイベントが 2 回届いても 200
				expect((await send(event, own)).status).toBe(200);
			});
		}

		it('stripe trigger で作ったイベント（metadata も client_reference_id もない）→ 200、ignored:other_env', async () => {
			const calls = watchStripe();
			const before = await counts();
			const event = sessionEvent({ metadata: {}, client_reference_id: null, payment_intent: null });
			expect((await send(event, own)).status).toBe(200);
			expect(await recorded(event.id)).toEqual({ order_id: null, result: 'ignored:other_env' });
			expect(await counts()).toEqual(before);
			expect(calls).toEqual([]);
		});

		it('注文ID の食い違い（metadata と client_reference_id が違う）→ 200、記録する', async () => {
			const event = sessionEvent({ metadata: { order_id: crypto.randomUUID(), environment: own }, client_reference_id: crypto.randomUUID() });
			expect((await send(event, own)).status).toBe(200);
			expect((await recorded(event.id))?.result).toBe('ignored:no_order_id');
		});
	});
}

describe('500 になる場合（再現）', () => {
	it('この Worker の STRIPE_WEBHOOK_SECRET が空：署名を確かめる前に 500 を返し、何も記録しない（イベントの中身によらない）', async () => {
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		for (const event of [
			sessionEvent({ metadata: {}, client_reference_id: null }), // stripe trigger の形
			sessionEvent({ metadata: { order_id: crypto.randomUUID(), environment: 'production' }, client_reference_id: crypto.randomUUID() }), // ほかの環境の注文の形
		]) {
			const response = await send(event, 'preview', { envSecret: '' });
			expect(response.status).toBe(500);
			expect(await recorded(event.id)).toBeNull();
		}
		// ログには「STRIPE_WEBHOOK_SECRET が設定されていない」ことだけが出る（2 回とも同じ 1 行）
		const line = JSON.stringify({ event: 'webhook_secret_missing', message: 'STRIPE_WEBHOOK_SECRET が設定されていない' });
		expect(errors.mock.calls.map((c) => c[0])).toEqual([line, line]);
	});

	it('秘密の値が空のときのログに、値・長さ・頭の文字は出ない（秘密の値の名前だけ）', async () => {
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		const logs = vi.spyOn(console, 'log');
		await send(sessionEvent({ metadata: {}, client_reference_id: null }), 'preview', { envSecret: '' });
		const text = [...errors.mock.calls, ...logs.mock.calls].map((c) => String(c[0])).join('\n');
		expect(text).toContain('STRIPE_WEBHOOK_SECRET が設定されていない');
		expect(text).not.toMatch(/whsec_|length|"len"|\b0\b/);
	});

	it('ほかのアカウント（別の秘密の値）で署名したイベント：秘密の値が入っていれば 400（500 ではない）', async () => {
		const event = sessionEvent({ metadata: {}, client_reference_id: null });
		expect((await send(event, 'preview', { secret: 'whsec_other_account' })).status).toBe(400);
		expect(await recorded(event.id)).toBeNull();
	});
});
