// POST /api/orders/:id/checkout（Stripe Checkout のセッションを作る）のテスト。
// Stripe への fetch は差し替え、送った中身を確かめる（本物の Stripe にはつながない）
import { env, exports } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setPlentyOfStock } from './stock';
import { createOrderCookieValue } from '../../src/lib/order-cookie';

const ORIGIN = 'https://shop.example';
const SECRET = 'test-order-cookie-secret';
const shipping = { name: '山田 太郎', postalCode: '100-0001', prefecture: '東京都', city: '千代田区', address: '千代田1', tel: '090-0000-0000' };
const newIp = () => `203.0.113.${Math.floor(Math.random() * 250) + 1}-${crypto.randomUUID()}`;
const nowSec = () => Math.floor(Date.now() / 1000);

/** 注文を作り、Cookie を返す */
const createOrder = async (items = [{ productId: '01', quantity: 3 }]) => {
	const response = await exports.default.fetch(
		new Request(`${ORIGIN}/api/orders`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'CF-Connecting-IP': newIp(), 'Idempotency-Key': crypto.randomUUID() },
			body: JSON.stringify({ items, shipping }),
		}),
	);
	const { orderId } = await response.json<{ orderId: string }>();
	return { orderId, cookie: (response.headers.get('Set-Cookie') ?? '').split(';')[0] };
};

const checkout = (orderId: string, options: { cookie?: string; origin?: string | null; ip?: string } = {}) => {
	const headers = new Headers({ 'CF-Connecting-IP': options.ip ?? newIp() });
	if (options.origin !== null) headers.set('Origin', options.origin ?? ORIGIN);
	if (options.cookie) headers.set('Cookie', options.cookie);
	return exports.default.fetch(new Request(`${ORIGIN}/api/orders/${orderId}/checkout`, { method: 'POST', headers }));
};

type StripeCall = { method: string; path: string; body: URLSearchParams; idempotencyKey: string | null; authorization: string | null };

/** api.stripe.com への fetch を差し替える。handler が返事を決める */
const mockStripe = (handler: (call: StripeCall) => { status: number; body: unknown } | Promise<{ status: number; body: unknown }>) => {
	const calls: StripeCall[] = [];
	const original = globalThis.fetch;
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (url.hostname !== 'api.stripe.com') return original(input, init);
		const call = {
			method: request.method,
			path: url.pathname,
			body: new URLSearchParams(request.method === 'GET' ? '' : await request.text()),
			idempotencyKey: request.headers.get('Idempotency-Key'),
			authorization: request.headers.get('Authorization'),
		};
		calls.push(call);
		const reply = await handler(call);
		return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'Content-Type': 'application/json', 'Request-Id': 'req_test' } });
	});
	return calls;
};

const session = (id: string, extra: Record<string, unknown> = {}) => ({
	id,
	object: 'checkout.session',
	status: 'open',
	url: `https://checkout.stripe.com/c/pay/${id}`,
	expires_at: nowSec() + 31 * 60,
	...extra,
});

const orderRow = (orderId: string) =>
	env.DB.prepare('SELECT stripe_checkout_session_id AS sid, stripe_checkout_expires_at AS exp FROM orders WHERE id = ?1').bind(orderId).first<{ sid: string | null; exp: number | null }>();

beforeEach(setPlentyOfStock);

afterEach(() => {
	vi.restoreAllMocks();
});

describe('POST /api/orders/:id/checkout', () => {
	it('新しく作る：D1 の金額で line_items と送料を送り、個人情報は送らない。セッションの ID と期限を保存して { url } を返す', async () => {
		const { orderId, cookie } = await createOrder(); // 2,980 × 3 ＝ 8,940 ＋ 送料 800
		const calls = mockStripe((call) => ({ status: 200, body: session('cs_test_new', { expires_at: Number(call.body.get('expires_at')) }) }));
		const response = await checkout(orderId, { cookie });
		expect(response.status).toBe(200);
		expect(response.headers.get('Cache-Control')).toBe('no-store');
		expect(await response.json()).toEqual({ url: 'https://checkout.stripe.com/c/pay/cs_test_new' });

		expect(calls).toHaveLength(1);
		const [call] = calls;
		expect(call.method).toBe('POST');
		expect(call.path).toBe('/v1/checkout/sessions');
		expect(call.idempotencyKey).toBe(`checkout:v2:${orderId}:${call.body.get('expires_at')}`);
		expect(call.authorization).toBe('Bearer sk_test_vitest_dummy');
		const b = call.body;
		expect(b.get('mode')).toBe('payment');
		// apiVersion 2026-11-18.endive では payment_method_types は使えない（allowed_payment_method_types を使う）
		expect(b.getAll('allowed_payment_method_types[0]')).toEqual(['card']);
		expect([...b.keys()].filter((k) => k.startsWith('allowed_payment_method_types'))).toEqual(['allowed_payment_method_types[0]']);
		expect([...b.keys()].some((k) => k.startsWith('payment_method_types'))).toBe(false);
		expect(b.get('locale')).toBe('ja');
		expect(b.get('line_items[0][price_data][currency]')).toBe('jpy');
		expect(b.get('line_items[0][price_data][unit_amount]')).toBe('2980');
		expect(b.get('line_items[0][price_data][product_data][name]')).toBe('チェーンソー SD466');
		expect(b.get('line_items[0][quantity]')).toBe('3');
		expect(b.get('shipping_options[0][shipping_rate_data][fixed_amount][amount]')).toBe('800');
		expect(b.get('shipping_options[0][shipping_rate_data][display_name]')).toBe('送料');
		expect(b.get('client_reference_id')).toBe(orderId);
		expect(b.get('metadata[order_id]')).toBe(orderId);
		expect(b.get('metadata[environment]')).toBe('production'); // テストの ENVIRONMENT（wrangler.jsonc の vars）
		// 2 段決済：カードは押さえるだけ。PaymentIntent にも注文ID と環境を付ける
		expect(b.get('payment_intent_data[capture_method]')).toBe('manual');
		expect(b.get('payment_intent_data[metadata][order_id]')).toBe(orderId);
		expect(b.get('payment_intent_data[metadata][environment]')).toBe('production');
		expect(b.get('success_url')).toBe(`${ORIGIN}/checkout/complete/?id=${orderId}&session_id={CHECKOUT_SESSION_ID}`);
		expect(b.get('cancel_url')).toBe(`${ORIGIN}/checkout/review/?id=${orderId}`);
		const expiresAt = Number(b.get('expires_at'));
		expect(expiresAt - nowSec()).toBeGreaterThan(30 * 60);
		// 個人情報・自動の税計算は送らない
		const sent = decodeURIComponent(b.toString());
		for (const word of ['山田', '千代田', '09000000000', '100-0001', 'shipping_address_collection', 'automatic_tax', 'customer_email']) expect(sent).not.toContain(word);

		expect(await orderRow(orderId)).toEqual({ sid: 'cs_test_new', exp: expiresAt });
	});

	it('10,000 円以上は送料を送らない', async () => {
		const { orderId, cookie } = await createOrder([{ productId: '01', quantity: 4 }]); // 11,920
		const calls = mockStripe(() => ({ status: 200, body: session('cs_test_free') }));
		expect((await checkout(orderId, { cookie })).status).toBe(200);
		expect(calls[0].body.get('line_items[0][quantity]')).toBe('4');
		expect([...calls[0].body.keys()].some((k) => k.startsWith('shipping_options'))).toBe(false);
	});

	it('期限まで 5 分以上ある開いたセッションがあれば、新しく作らずに同じ URL を返す', async () => {
		const { orderId, cookie } = await createOrder();
		await env.DB.prepare('UPDATE orders SET stripe_checkout_session_id = ?2, stripe_checkout_expires_at = ?3 WHERE id = ?1').bind(orderId, 'cs_test_open', nowSec() + 20 * 60).run();
		const calls = mockStripe((call) => (call.method === 'GET' ? { status: 200, body: session('cs_test_open') } : { status: 500, body: {} }));
		for (let i = 0; i < 2; i++) {
			const response = await checkout(orderId, { cookie });
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ url: 'https://checkout.stripe.com/c/pay/cs_test_open' });
		}
		expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /v1/checkout/sessions/cs_test_open', 'GET /v1/checkout/sessions/cs_test_open']);
	});

	it('期限まで 5 分未満のセッションは閉じてから、別の Idempotency-Key で作り直す', async () => {
		const { orderId, cookie } = await createOrder();
		await env.DB.prepare('UPDATE orders SET stripe_checkout_session_id = ?2, stripe_checkout_expires_at = ?3 WHERE id = ?1').bind(orderId, 'cs_test_old', nowSec() + 60).run();
		const calls = mockStripe((call) =>
			call.method === 'GET' ? { status: 200, body: session('cs_test_old') } : call.path.endsWith('/expire') ? { status: 200, body: session('cs_test_old', { status: 'expired' }) } : { status: 200, body: session('cs_test_next') },
		);
		const response = await checkout(orderId, { cookie });
		expect(await response.json()).toEqual({ url: 'https://checkout.stripe.com/c/pay/cs_test_next' });
		expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /v1/checkout/sessions/cs_test_old', 'POST /v1/checkout/sessions/cs_test_old/expire', 'POST /v1/checkout/sessions']);
		expect(calls[2].idempotencyKey).toBe(`checkout:v2:${orderId}:cs_test_old:${calls[2].body.get('expires_at')}`);
		expect((await orderRow(orderId))?.sid).toBe('cs_test_next');
	});

	it('1 回目が失敗し、1 分以上あとに押し直す：期限が変わり、Stripe へ送る鍵も前と違う', async () => {
		const { orderId, cookie } = await createOrder();
		const minute = (Math.floor(Date.now() / 60_000) + 1) * 60_000;
		const clock = vi.spyOn(Date, 'now').mockReturnValue(minute + 10_000);
		// 1 回目の要求の間は失敗させる（SDK は 500 を同じ鍵で自動でもう一度送るので、それも失敗させる）
		let failing = true;
		const calls = mockStripe(() => (failing ? { status: 500, body: { error: { type: 'api_error', message: 'x' } } } : { status: 200, body: session('cs_test_retry') }));
		vi.spyOn(console, 'error').mockImplementation(() => {});
		expect((await checkout(orderId, { cookie })).status).toBe(502);
		failing = false;
		clock.mockReturnValue(minute + 75_000);
		expect((await checkout(orderId, { cookie })).status).toBe(200);
		const creates = calls.filter((c) => c.path === '/v1/checkout/sessions');
		expect(creates.length).toBeGreaterThanOrEqual(2);
		const [first, last] = [creates[0], creates.at(-1)!];
		expect(last.body.get('expires_at')).not.toBe(first.body.get('expires_at'));
		expect(last.idempotencyKey).not.toBe(first.idempotencyKey);
		expect(last.idempotencyKey).toBe(`checkout:v2:${orderId}:${last.body.get('expires_at')}`);
	});

	it('同じ分のうちの押し直し：送る中身も鍵も同じ', async () => {
		const { orderId, cookie } = await createOrder();
		const minute = (Math.floor(Date.now() / 60_000) + 1) * 60_000;
		const clock = vi.spyOn(Date, 'now').mockReturnValue(minute + 1_000);
		// 1 回目の要求の間は失敗させる（SDK は 500 を同じ鍵で自動でもう一度送るので、それも失敗させる）
		let failing = true;
		const calls = mockStripe(() => (failing ? { status: 500, body: { error: { type: 'api_error', message: 'x' } } } : { status: 200, body: session('cs_test_same') }));
		vi.spyOn(console, 'error').mockImplementation(() => {});
		expect((await checkout(orderId, { cookie })).status).toBe(502);
		failing = false;
		clock.mockReturnValue(minute + 58_000);
		expect((await checkout(orderId, { cookie })).status).toBe(200);
		const creates = calls.filter((c) => c.path === '/v1/checkout/sessions');
		expect(creates.at(-1)!.idempotencyKey).toBe(creates[0].idempotencyKey);
		expect(creates.at(-1)!.body.toString()).toBe(creates[0].body.toString());
	});

	it('同じ分に 2 回同時に届く：Stripe が同じセッションを返すので、閉じずに 2 回とも同じ URL', async () => {
		const { orderId, cookie } = await createOrder();
		// 同じ鍵には同じセッションを返す（Stripe の Idempotency-Key と同じ動き）
		const byKey = new Map<string, string>();
		const calls = mockStripe((call) => {
			if (call.method === 'GET') return { status: 200, body: session(byKey.values().next().value ?? 'cs_none') };
			const id = byKey.get(call.idempotencyKey!) ?? `cs_test_${byKey.size + 1}`;
			byKey.set(call.idempotencyKey!, id);
			return { status: 200, body: session(id) };
		});
		const [a, b] = await Promise.all([checkout(orderId, { cookie }), checkout(orderId, { cookie })]);
		expect([a.status, b.status]).toEqual([200, 200]);
		const urls = [await a.json(), await b.json()];
		expect(urls[0]).toEqual(urls[1]);
		expect(calls.some((c) => c.path.endsWith('/expire'))).toBe(false);
		expect(byKey.size).toBe(1);
	});

	it('保存のとき、ほかの要求が先に別のセッションを保存していた（条件つきの UPDATE が 0 行）：いま作った方を閉じ、保存されている URL を返す', async () => {
		const { orderId, cookie } = await createOrder();
		const calls = mockStripe(async (call) => {
			if (call.method === 'POST' && call.path === '/v1/checkout/sessions') {
				// Stripe が作っている間に、ほかの要求が先に保存した
				await env.DB.prepare('UPDATE orders SET stripe_checkout_session_id = ?2, stripe_checkout_expires_at = ?3 WHERE id = ?1').bind(orderId, 'cs_test_saved', nowSec() + 31 * 60).run();
				return { status: 200, body: session('cs_test_mine') };
			}
			if (call.path.endsWith('/expire')) return { status: 200, body: session('cs_test_mine', { status: 'expired' }) };
			return { status: 200, body: session('cs_test_saved') };
		});
		const response = await checkout(orderId, { cookie });
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ url: 'https://checkout.stripe.com/c/pay/cs_test_saved' });
		expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
			'POST /v1/checkout/sessions',
			'POST /v1/checkout/sessions/cs_test_mine/expire',
			'GET /v1/checkout/sessions/cs_test_saved',
		]);
		expect((await orderRow(orderId))?.sid).toBe('cs_test_saved');
	});

	it('Stripe が idempotency_error を返す：502。ログは event と注文ID だけ', async () => {
		const { orderId, cookie } = await createOrder();
		mockStripe(() => ({
			status: 400,
			body: { error: { type: 'idempotency_error', message: `Keys for idempotent requests can only be used with the same parameters they were first used with. Try using a key other than 'checkout:${orderId}:x'` } },
		}));
		const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
		const response = await checkout(orderId, { cookie });
		expect(response.status).toBe(502);
		expect(await response.json()).toEqual({ error: 'payment_unavailable', message: 'お支払いの画面を開けませんでした。時間をおいてもう一度お試しください' });
		expect(logs.mock.calls.map((c) => c[0])).toEqual([JSON.stringify({ event: 'checkout_idempotency_error', orderId })]);
		expect((await orderRow(orderId))?.sid).toBeNull();
	});

	it('Origin が違う・ない：403（Stripe を呼ばない）', async () => {
		const { orderId, cookie } = await createOrder();
		const calls = mockStripe(() => ({ status: 200, body: session('cs_x') }));
		for (const origin of ['https://evil.example', null]) expect((await checkout(orderId, { cookie, origin })).status).toBe(403);
		expect(calls).toHaveLength(0);
	});

	it('Cookie がない・別の注文の Cookie・期限切れ：404（Stripe を呼ばない）', async () => {
		const a = await createOrder();
		const b = await createOrder();
		const calls = mockStripe(() => ({ status: 200, body: session('cs_x') }));
		const expired = `__Host-order=${await createOrderCookieValue(SECRET, a.orderId, nowSec() - 8 * 86400)}`;
		for (const cookie of [undefined, b.cookie, expired]) {
			const response = await checkout(a.orderId, { cookie });
			expect(response.status).toBe(404);
			expect(await response.json()).toEqual({ error: 'not_found' });
		}
		expect(calls).toHaveLength(0);
		expect((await orderRow(a.orderId))?.sid).toBeNull();
	});

	for (const status of ['paid', 'expired', 'refunded']) {
		it(`pending_payment でない注文（${status}）：409（Stripe を呼ばない）`, async () => {
			const { orderId, cookie } = await createOrder();
			await env.DB.prepare('UPDATE orders SET status = ?2 WHERE id = ?1').bind(orderId, status).run();
			const calls = mockStripe(() => ({ status: 200, body: session('cs_x') }));
			const response = await checkout(orderId, { cookie });
			expect(response.status).toBe(409);
			expect(calls).toHaveLength(0);
		});
	}

	it('Stripe 側で支払いが済んでいるセッション：409（新しく作らない）', async () => {
		const { orderId, cookie } = await createOrder();
		await env.DB.prepare('UPDATE orders SET stripe_checkout_session_id = ?2, stripe_checkout_expires_at = ?3 WHERE id = ?1').bind(orderId, 'cs_test_paid', nowSec() + 20 * 60).run();
		const calls = mockStripe(() => ({ status: 200, body: session('cs_test_paid', { status: 'complete', url: null }) }));
		expect((await checkout(orderId, { cookie })).status).toBe(409);
		expect(calls.map((c) => c.method)).toEqual(['GET']);
	});

	it('回数制限：同じ CF-Connecting-IP から 11 回目は 429', async () => {
		const { orderId, cookie } = await createOrder();
		const ip = newIp();
		mockStripe(() => ({ status: 200, body: session('cs_test_rate') }));
		const statuses: number[] = [];
		for (let i = 0; i < 11; i++) statuses.push((await checkout(orderId, { cookie, ip })).status);
		expect(statuses.slice(0, 10).every((s) => s === 200)).toBe(true);
		expect(statuses[10]).toBe(429);
	});

	it('D1 の合計が明細と 1 円でも違う：500、Stripe を呼ばず、ログは注文ID だけ', async () => {
		const { orderId, cookie } = await createOrder();
		await env.DB.prepare('UPDATE orders SET total_amount = total_amount + 1 WHERE id = ?1').bind(orderId).run();
		const calls = mockStripe(() => ({ status: 200, body: session('cs_x') }));
		const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
		const response = await checkout(orderId, { cookie });
		expect(response.status).toBe(500);
		expect(calls).toHaveLength(0);
		expect(logs.mock.calls.map((c) => c[0])).toEqual([JSON.stringify({ event: 'checkout_total_mismatch', orderId })]);
	});

	it('Stripe がエラーを返す：502 と日本語の短い文。ログは注文ID と code だけ', async () => {
		const { orderId, cookie } = await createOrder();
		mockStripe(() => ({ status: 400, body: { error: { type: 'invalid_request_error', code: 'parameter_invalid_integer', message: 'Invalid integer: 山田' } } }));
		const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
		const response = await checkout(orderId, { cookie });
		expect(response.status).toBe(502);
		expect(await response.json()).toEqual({ error: 'payment_unavailable', message: 'お支払いの画面を開けませんでした。時間をおいてもう一度お試しください' });
		expect(logs.mock.calls.map((c) => c[0])).toEqual([JSON.stringify({ event: 'stripe_error', orderId, code: 'parameter_invalid_integer' })]);
		expect((await orderRow(orderId))?.sid).toBeNull();
	});

	it('GET は 405（Allow: POST）', async () => {
		const response = await exports.default.fetch(new Request(`${ORIGIN}/api/orders/${crypto.randomUUID()}/checkout`));
		expect(response.status).toBe(405);
		expect(response.headers.get('Allow')).toBe('POST');
	});
});
