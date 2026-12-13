// 在庫（PR #30）のテスト：「お支払いへ」で押さえる・セッションを作れなければ戻す・webhook で sold／戻す・掃除の cron。
// Stripe への fetch は差し替える（本物の Stripe にはつながない）。D1 は本物と同じ SQLite（ローカル）
import { createScheduledController } from 'cloudflare:test';
import { env, exports } from 'cloudflare:workers';
import Stripe from 'stripe';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../../worker/index';

const ORIGIN = 'https://shop.example';
const WEBHOOK_SECRET = 'whsec_vitest_dummy';
const shipping = { name: '山田 太郎', postalCode: '100-0001', prefecture: '東京都', city: '千代田区', address: '千代田1', tel: '090-0000-0000' };
const newIp = () => `192.0.2.${Math.floor(Math.random() * 250) + 1}-${crypto.randomUUID()}`;
const nowSec = () => Math.floor(Date.now() / 1000);

type Item = { productId: string; quantity: number };

const createOrder = async (items: Item[]) => {
	const response = await exports.default.fetch(
		new Request(`${ORIGIN}/api/orders`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'CF-Connecting-IP': newIp(), 'Idempotency-Key': crypto.randomUUID() },
			body: JSON.stringify({ items, shipping }),
		}),
	);
	expect(response.status).toBe(201);
	const { orderId } = await response.json<{ orderId: string }>();
	return { orderId, cookie: (response.headers.get('Set-Cookie') ?? '').split(';')[0] };
};

const checkout = (order: { orderId: string; cookie: string }) =>
	exports.default.fetch(
		new Request(`${ORIGIN}/api/orders/${order.orderId}/checkout`, { method: 'POST', headers: { Origin: ORIGIN, Cookie: order.cookie, 'CF-Connecting-IP': newIp() } }),
	);

type StripeCall = { method: string; path: string; idempotencyKey: string | null };

/**
 * api.stripe.com への fetch を差し替える。
 * - POST /v1/checkout/sessions：createSession が返事を決める（既定は、送られた expires_at の開いたセッション）
 * - GET /v1/payment_intents/:id：確定済み（succeeded）の支払いを返す（2 段にする前の支払い）
 * - POST /v1/refunds：返金を作ったことにする
 */
const mockStripe = (options: { createSession?: () => { status: number; body: unknown } } = {}) => {
	const calls: StripeCall[] = [];
	const sessions = new Map<string, unknown>();
	const original = globalThis.fetch;
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (url.hostname !== 'api.stripe.com') return original(input, init);
		const body = new URLSearchParams(request.method === 'GET' ? '' : await request.text());
		const saved = sessions.get(url.pathname.replace('/v1/checkout/sessions/', ''));
		if (request.method === 'GET' && saved) {
			calls.push({ method: request.method, path: url.pathname, idempotencyKey: null });
			return new Response(JSON.stringify(saved), { status: 200, headers: { 'Content-Type': 'application/json', 'Request-Id': 'req_test' } });
		}
		calls.push({ method: request.method, path: url.pathname, idempotencyKey: request.headers.get('Idempotency-Key') });
		const reply = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json', 'Request-Id': 'req_test' } });
		if (url.pathname === '/v1/checkout/sessions' && request.method === 'POST') {
			if (options.createSession) {
				const r = options.createSession();
				return reply(r.status, r.body);
			}
			const id = `cs_test_${crypto.randomUUID()}`;
			const created = { id, object: 'checkout.session', status: 'open', url: `https://checkout.stripe.com/c/pay/${id}`, expires_at: Number(body.get('expires_at')) };
			sessions.set(id, created);
			return reply(200, created);
		}
		// 2 段決済（PR #31）：webhook は PaymentIntent を読み直す。このファイルは 2 段にする前の支払い（確定済み：succeeded）の道を試す
		if (url.pathname.startsWith('/v1/payment_intents/') && request.method === 'GET') {
			const id = url.pathname.replace('/v1/payment_intents/', '');
			return reply(200, { id, object: 'payment_intent', status: 'succeeded', amount: 0, amount_capturable: 0, currency: 'jpy' });
		}
		if (url.pathname === '/v1/refunds') return reply(200, { id: `re_${crypto.randomUUID()}`, object: 'refund', amount: 3780, currency: 'jpy', status: 'succeeded' });
		return reply(404, { error: { type: 'invalid_request_error', message: 'not mocked' } });
	});
	return calls;
};

const setStock = (productId: string, stock: number) => env.DB.prepare('UPDATE inventory SET stock = ?2 WHERE product_id = ?1').bind(productId, stock).run();
const stockOf = (productId: string) => env.DB.prepare('SELECT stock FROM inventory WHERE product_id = ?1').bind(productId).first<number>('stock');
const reservationsOf = async (orderId: string) =>
	(
		await env.DB.prepare('SELECT product_id, quantity, status FROM inventory_reservations WHERE order_id = ?1 ORDER BY product_id')
			.bind(orderId)
			.all<{ product_id: string; quantity: number; status: string }>()
	).results;
const orderOf = (orderId: string) =>
	env.DB.prepare('SELECT status, total_amount, stripe_checkout_session_id AS sid FROM orders WHERE id = ?1')
		.bind(orderId)
		.first<{ status: string; total_amount: number; sid: string | null }>();

/** 署名つきで webhook を送る（イベントの中身は、その注文に保存したセッション・合計に合わせる） */
const sendEvent = async (type: string, orderId: string, options: { id?: string; paymentIntent?: string } = {}) => {
	const order = await orderOf(orderId);
	const event = {
		id: options.id ?? `evt_${crypto.randomUUID()}`,
		object: 'event',
		api_version: '2026-11-18.endive',
		created: 1_800_000_000,
		livemode: false,
		type,
		data: {
			object: {
				id: order?.sid,
				object: 'checkout.session',
				mode: 'payment',
				metadata: { order_id: orderId, environment: 'production' },
				client_reference_id: orderId,
				payment_status: type === 'checkout.session.expired' ? 'unpaid' : 'paid',
				amount_total: order?.total_amount,
				currency: 'jpy',
				payment_intent: options.paymentIntent ?? `pi_${orderId}`,
			},
		},
	};
	const payload = JSON.stringify(event);
	const signature = await Stripe.webhooks.generateTestHeaderStringAsync({ payload, secret: WEBHOOK_SECRET, cryptoProvider: Stripe.createSubtleCryptoProvider() });
	return exports.default.fetch(new Request(`${ORIGIN}/api/stripe/webhook`, { method: 'POST', headers: { 'Stripe-Signature': signature }, body: payload }));
};

afterEach(() => {
	vi.restoreAllMocks();
});

describe('在庫を押さえる（POST /api/orders/:id/checkout）', () => {
	it('最後の 1 個を 2 つの注文が同時に押さえる：1 つは 200、1 つは 409。在庫は 0 でマイナスにならない', async () => {
		await setStock('09', 1);
		const a = await createOrder([{ productId: '09', quantity: 1 }]);
		const b = await createOrder([{ productId: '09', quantity: 1 }]);
		mockStripe();
		const responses = await Promise.all([checkout(a), checkout(b)]);
		expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
		const loser = responses.find((r) => r.status === 409);
		expect(await loser?.json()).toEqual({ error: 'out_of_stock', message: '在庫が足りない商品があります', items: [{ product_id: '09', available: 0 }] });
		expect(await stockOf('09')).toBe(0);
		const rows = [...(await reservationsOf(a.orderId)), ...(await reservationsOf(b.orderId))];
		expect(rows).toEqual([{ product_id: '09', quantity: 1, status: 'reserved' }]);
	});

	it('2 つの商品のうち 1 つだけ足りない：409。もう 1 つの商品の在庫も減らず、予約の行も残らない（batch 全体が戻る）。Stripe は呼ばない', async () => {
		await setStock('02', 5);
		await setStock('08', 0);
		const order = await createOrder([
			{ productId: '02', quantity: 2 },
			{ productId: '08', quantity: 1 },
		]);
		const calls = mockStripe();
		const response = await checkout(order);
		expect(response.status).toBe(409);
		expect((await response.json<{ items: unknown }>()).items).toEqual([{ product_id: '08', available: 0 }]);
		expect(await stockOf('02')).toBe(5);
		expect(await stockOf('08')).toBe(0);
		expect(await reservationsOf(order.orderId)).toEqual([]);
		expect(calls).toEqual([]);
	});

	it('CHECK 違反ではない D1 のエラー（batch が一時的に失敗）：409 にせず 500。在庫も予約も変わらない', async () => {
		await setStock('03', 5);
		const order = await createOrder([{ productId: '03', quantity: 2 }]);
		const calls = mockStripe();
		const original = env.DB.batch.bind(env.DB);
		let n = 0;
		vi.spyOn(env.DB, 'batch').mockImplementation(async (statements) => {
			n += 1;
			// 1 回目は注文を読む batch、2 回目が在庫を押さえる batch
			if (n === 2) throw new Error('D1_ERROR: Network connection lost.');
			return original(statements);
		});
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		const response = await checkout(order);
		expect(response.status).toBe(500);
		expect(errors.mock.calls.map((c) => c[0])).toContain(JSON.stringify({ event: 'api_error', kind: 'Error' }));
		expect(await stockOf('03')).toBe(5);
		expect(await reservationsOf(order.orderId)).toEqual([]);
		expect(calls).toEqual([]);
	});

	it('CHECK 違反ではない D1 のエラー（在庫の行がない商品：外部キー違反）：409 にせず 500。ほかの商品の在庫も予約も変わらない', async () => {
		await setStock('04', 5);
		const order = await createOrder([{ productId: '04', quantity: 1 }]);
		// 在庫の行がない商品を明細に足す（products.json に商品を足し、在庫の行を入れ忘れたとき）。合計も合わせる
		await env.DB.batch([
			env.DB.prepare("INSERT INTO order_items (order_id, line_no, product_id, product_name, unit_price, quantity, line_amount) VALUES (?1, 2, 'zz', 'チェーンソー ZZ', 2980, 1, 2980)").bind(order.orderId),
			env.DB.prepare('UPDATE orders SET subtotal_amount = subtotal_amount + 2980, total_amount = total_amount + 2980 WHERE id = ?1').bind(order.orderId),
		]);
		const calls = mockStripe();
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const response = await checkout(order);
		expect(response.status).toBe(500);
		expect(await stockOf('04')).toBe(5);
		expect(await reservationsOf(order.orderId)).toEqual([]);
		expect(calls).toEqual([]);
	});

	it('同じ注文で 2 回押す：2 回目は押さえない（在庫は 1 回分だけ減る）', async () => {
		await setStock('05', 5);
		const order = await createOrder([{ productId: '05', quantity: 2 }]);
		mockStripe();
		expect((await checkout(order)).status).toBe(200);
		expect((await checkout(order)).status).toBe(200);
		expect(await stockOf('05')).toBe(3);
		expect(await reservationsOf(order.orderId)).toEqual([{ product_id: '05', quantity: 2, status: 'reserved' }]);
	});

	it('セッションを作れない（Stripe が断る）：502 で、押さえた在庫を戻す（予約は released）。押し直すと押さえ直す', async () => {
		await setStock('06', 5);
		const order = await createOrder([{ productId: '06', quantity: 2 }]);
		mockStripe({ createSession: () => ({ status: 400, body: { error: { type: 'invalid_request_error', code: 'parameter_invalid', message: 'x' } } }) });
		vi.spyOn(console, 'error').mockImplementation(() => {});
		expect((await checkout(order)).status).toBe(502);
		expect(await stockOf('06')).toBe(5);
		expect(await reservationsOf(order.orderId)).toEqual([{ product_id: '06', quantity: 2, status: 'released' }]);

		vi.restoreAllMocks();
		mockStripe();
		expect((await checkout(order)).status).toBe(200);
		expect(await stockOf('06')).toBe(3);
		expect(await reservationsOf(order.orderId)).toEqual([{ product_id: '06', quantity: 2, status: 'reserved' }]);
	});

	it('セッションを作れない（Stripe につながらない）：在庫を戻す', async () => {
		await setStock('07', 5);
		const order = await createOrder([{ productId: '07', quantity: 1 }]);
		const original = globalThis.fetch;
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
			if (new URL(new Request(input, init).url).hostname === 'api.stripe.com') throw new TypeError('fetch failed');
			return original(input, init);
		});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		expect((await checkout(order)).status).toBe(502);
		expect(await stockOf('07')).toBe(5);
		expect(await reservationsOf(order.orderId)).toEqual([{ product_id: '07', quantity: 1, status: 'released' }]);
	});

	it('GET /api/inventory：商品ごとの在庫を返す（Cache-Control: no-store）', async () => {
		await setStock('08', 2);
		const response = await exports.default.fetch(new Request(`${ORIGIN}/api/inventory`));
		expect(response.status).toBe(200);
		expect(response.headers.get('Cache-Control')).toBe('no-store');
		const { items } = await response.json<{ items: { product_id: string; stock: number }[] }>();
		expect(items).toHaveLength(11);
		expect(items.find((i) => i.product_id === '08')).toEqual({ product_id: '08', stock: 2 });
		expect((await exports.default.fetch(new Request(`${ORIGIN}/api/inventory`, { method: 'POST' }))).status).toBe(405);
	});
});

describe('webhook：売れた・戻す', () => {
	it('paid：押さえた分を sold にする（在庫の数は変えない）', async () => {
		await setStock('01', 5);
		const order = await createOrder([{ productId: '01', quantity: 2 }]);
		mockStripe();
		expect((await checkout(order)).status).toBe(200);
		expect((await sendEvent('checkout.session.completed', order.orderId)).status).toBe(200);
		expect((await orderOf(order.orderId))?.status).toBe('paid');
		expect(await stockOf('01')).toBe(3);
		expect(await reservationsOf(order.orderId)).toEqual([{ product_id: '01', quantity: 2, status: 'sold' }]);
	});

	it('expired が 2 回届く（同じイベントの送り直し・別のイベント）：在庫は 1 回だけ戻る', async () => {
		await setStock('02', 5);
		const order = await createOrder([{ productId: '02', quantity: 2 }]);
		mockStripe();
		expect((await checkout(order)).status).toBe(200);
		expect(await stockOf('02')).toBe(3);
		const id = `evt_${crypto.randomUUID()}`;
		expect((await sendEvent('checkout.session.expired', order.orderId, { id })).status).toBe(200);
		expect(await stockOf('02')).toBe(5);
		expect((await sendEvent('checkout.session.expired', order.orderId, { id })).status).toBe(200);
		expect((await sendEvent('checkout.session.async_payment_failed', order.orderId)).status).toBe(200);
		expect(await stockOf('02')).toBe(5);
		expect((await orderOf(order.orderId))?.status).toBe('expired');
		expect(await reservationsOf(order.orderId)).toEqual([{ product_id: '02', quantity: 2, status: 'released' }]);
	});

	it('async_payment_failed：押さえた分を戻す', async () => {
		await setStock('03', 5);
		const order = await createOrder([{ productId: '03', quantity: 1 }]);
		mockStripe();
		expect((await checkout(order)).status).toBe(200);
		expect((await sendEvent('checkout.session.async_payment_failed', order.orderId)).status).toBe(200);
		expect(await stockOf('03')).toBe(5);
		expect(await reservationsOf(order.orderId)).toEqual([{ product_id: '03', quantity: 1, status: 'released' }]);
	});

	it('戻したあとに paid が届き、在庫がある：押さえ直して sold。返金しない', async () => {
		await setStock('04', 5);
		const order = await createOrder([{ productId: '04', quantity: 2 }]);
		const calls = mockStripe();
		expect((await checkout(order)).status).toBe(200);
		await env.DB.batch([env.DB.prepare("UPDATE inventory SET stock = stock + 2 WHERE product_id = '04'"), env.DB.prepare("UPDATE inventory_reservations SET status = 'released' WHERE order_id = ?1").bind(order.orderId)]);
		expect(await stockOf('04')).toBe(5);
		expect((await sendEvent('checkout.session.completed', order.orderId)).status).toBe(200);
		expect((await orderOf(order.orderId))?.status).toBe('paid');
		expect(await stockOf('04')).toBe(3);
		expect(await reservationsOf(order.orderId)).toEqual([{ product_id: '04', quantity: 2, status: 'sold' }]);
		expect(calls.filter((c) => c.path === '/v1/refunds')).toEqual([]);
	});

	it('戻したあとに paid が届き、在庫がない：返金が 1 回だけ呼ばれる（同じイベント・別のイベントが届いても）。注文と在庫は変わらない', async () => {
		await setStock('05', 5);
		const order = await createOrder([{ productId: '05', quantity: 2 }]);
		const calls = mockStripe();
		expect((await checkout(order)).status).toBe(200);
		// 戻したあと、ほかの注文が売り切った
		await env.DB.batch([env.DB.prepare("UPDATE inventory_reservations SET status = 'released' WHERE order_id = ?1").bind(order.orderId), env.DB.prepare("UPDATE inventory SET stock = 1 WHERE product_id = '05'")]);
		const id = `evt_${crypto.randomUUID()}`;
		expect((await sendEvent('checkout.session.completed', order.orderId, { id })).status).toBe(200);
		expect((await sendEvent('checkout.session.completed', order.orderId, { id })).status).toBe(200);
		expect((await sendEvent('checkout.session.async_payment_succeeded', order.orderId)).status).toBe(200);
		const refunds = calls.filter((c) => c.path === '/v1/refunds');
		expect(refunds).toHaveLength(1);
		expect(refunds[0].idempotencyKey).toBe(`refund:pi_${order.orderId}`);
		expect((await env.DB.prepare('SELECT reason FROM refunds WHERE order_id = ?1').bind(order.orderId).all()).results).toEqual([{ reason: 'out_of_stock' }]);
		expect(
			(await env.DB.prepare('SELECT result FROM stripe_events WHERE order_id = ?1 ORDER BY received_at, result').bind(order.orderId).all<{ result: string }>()).results.map((r) => r.result).sort(),
		).toEqual(['already_refunded', 'refunded:out_of_stock']);
		expect((await orderOf(order.orderId))?.status).toBe('pending_payment');
		expect(await stockOf('05')).toBe(1);
		expect(await reservationsOf(order.orderId)).toEqual([{ product_id: '05', quantity: 2, status: 'released' }]);
	});

	it('予約の記録がない注文（PR #30 の前に「お支払いへ」を押した注文）に paid：在庫があれば押さえて sold', async () => {
		await setStock('06', 5);
		const order = await createOrder([{ productId: '06', quantity: 1 }]);
		await env.DB.prepare('UPDATE orders SET stripe_checkout_session_id = ?2, stripe_checkout_expires_at = ?3 WHERE id = ?1').bind(order.orderId, `cs_test_${crypto.randomUUID()}`, nowSec() + 1800).run();
		mockStripe();
		expect((await sendEvent('checkout.session.completed', order.orderId)).status).toBe(200);
		expect((await orderOf(order.orderId))?.status).toBe('paid');
		expect(await stockOf('06')).toBe(4);
		expect(await reservationsOf(order.orderId)).toEqual([{ product_id: '06', quantity: 1, status: 'sold' }]);
	});
});

describe('取り残しの掃除（cron）', () => {
	it('期限を過ぎて 10 分以上たった reserved だけを戻す。10 分たっていない・completed を受け取った・sold は戻さない', async () => {
		await setStock('07', 20);
		await setStock('08', 20);
		mockStripe();
		const make = async (productId: string) => {
			const order = await createOrder([{ productId, quantity: 1 }]);
			expect((await checkout(order)).status).toBe(200);
			return order.orderId;
		};
		const now = nowSec();
		const stale = await make('07'); // 期限を 11 分過ぎた
		const recent = await make('07'); // 期限を 5 分過ぎた
		const completedUnpaid = await make('08'); // 期限を 11 分過ぎたが、completed（未払い）を受け取っている
		const sold = await make('08'); // 売れた
		const setExpires = (orderId: string, at: number) => env.DB.prepare('UPDATE orders SET stripe_checkout_expires_at = ?2 WHERE id = ?1').bind(orderId, at).run();
		await setExpires(stale, now - 11 * 60);
		await setExpires(recent, now - 5 * 60);
		await setExpires(completedUnpaid, now - 11 * 60);
		await env.DB.prepare("INSERT INTO stripe_events (event_id, type, order_id, result, received_at) VALUES (?1, 'checkout.session.completed', ?2, 'ignored:unpaid', ?3)")
			.bind(`evt_${crypto.randomUUID()}`, completedUnpaid, now)
			.run();
		expect((await sendEvent('checkout.session.completed', sold)).status).toBe(200);
		await setExpires(sold, now - 11 * 60);
		expect(await stockOf('07')).toBe(18);
		expect(await stockOf('08')).toBe(18);

		const logs = vi.spyOn(console, 'log');
		await worker.scheduled(createScheduledController({ scheduledTime: now * 1000, cron: '0 * * * *' }), env);

		expect((await reservationsOf(stale))[0].status).toBe('released');
		expect((await reservationsOf(recent))[0].status).toBe('reserved');
		expect((await reservationsOf(completedUnpaid))[0].status).toBe('reserved');
		expect((await reservationsOf(sold))[0].status).toBe('sold');
		expect(await stockOf('07')).toBe(19);
		expect(await stockOf('08')).toBe(18);
		expect(logs.mock.calls.map((c) => c[0])).toContain(JSON.stringify({ event: 'stock_released', count: 1 }));

		// もう一度動かしても変わらない
		await worker.scheduled(createScheduledController({ scheduledTime: now * 1000, cron: '0 * * * *' }), env);
		expect(await stockOf('07')).toBe(19);
	});
});
