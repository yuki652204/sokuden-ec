// POST /api/stripe/webhook のテスト。署名は Stripe の SDK でテスト用の秘密の値から作る（本物の Stripe にはつながない）
import { env, exports } from 'cloudflare:workers';
import Stripe from 'stripe';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setPlentyOfStock } from './stock';
import { createOrderCookieValue } from '../../src/lib/order-cookie';

const ORIGIN = 'https://shop.example';
const SECRET = 'whsec_vitest_dummy';
const shipping = { name: '山田 太郎', postalCode: '100-0001', prefecture: '東京都', city: '千代田区', address: '千代田1', tel: '090-0000-0000' };
const newIp = () => `198.51.100.${Math.floor(Math.random() * 250) + 1}-${crypto.randomUUID()}`;

/** 注文を作り（2,980 × 3 ＋ 送料 800 ＝ 9,740 円）、セッション ID を記録する */
const createOrder = async (sessionId = `cs_test_${crypto.randomUUID()}`) => {
	const response = await exports.default.fetch(
		new Request(`${ORIGIN}/api/orders`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'CF-Connecting-IP': newIp(), 'Idempotency-Key': crypto.randomUUID() },
			body: JSON.stringify({ items: [{ productId: '01', quantity: 3 }], shipping }),
		}),
	);
	const { orderId } = await response.json<{ orderId: string }>();
	await env.DB.prepare('UPDATE orders SET stripe_checkout_session_id = ?2, stripe_checkout_expires_at = ?3 WHERE id = ?1').bind(orderId, sessionId, 1_900_000_000).run();
	return { orderId, sessionId, cookie: (response.headers.get('Set-Cookie') ?? '').split(';')[0] };
};

type SessionFields = {
	id: string;
	orderId: string;
	payment_status?: string;
	amount_total?: number;
	currency?: string;
	payment_intent?: string;
	client_reference_id?: string;
	/** metadata.environment。undefined はテストの ENVIRONMENT（production）、null は入れない */
	environment?: string | null;
};

const stripeEvent = (type: string, s: SessionFields, id = `evt_${crypto.randomUUID()}`) => ({
	id,
	object: 'event',
	api_version: '2026-11-18.endive',
	created: 1_800_000_000,
	livemode: false,
	type,
	data: {
		object: {
			id: s.id,
			object: 'checkout.session',
			mode: 'payment',
			metadata: s.environment === null ? { order_id: s.orderId } : { order_id: s.orderId, environment: s.environment ?? 'production' },
			client_reference_id: s.client_reference_id ?? s.orderId,
			payment_status: s.payment_status ?? 'paid',
			amount_total: s.amount_total ?? 9740,
			currency: s.currency ?? 'jpy',
			payment_intent: s.payment_intent ?? `pi_${s.id}`,
			customer_details: { email: 'taro@example.com', name: '山田 太郎' },
		},
	},
});

const send = async (event: unknown, options: { secret?: string; signature?: string | null; tamper?: boolean } = {}) => {
	const payload = JSON.stringify(event);
	const header =
		options.signature !== undefined
			? options.signature
			: await Stripe.webhooks.generateTestHeaderStringAsync({ payload, secret: options.secret ?? SECRET, cryptoProvider: Stripe.createSubtleCryptoProvider() });
	const headers = new Headers({ 'Content-Type': 'application/json' });
	if (header !== null) headers.set('Stripe-Signature', header);
	const body = options.tamper ? payload.replace('"amount_total":9740', '"amount_total":1') : payload;
	return exports.default.fetch(new Request(`${ORIGIN}/api/stripe/webhook`, { method: 'POST', headers, body }));
};

const statusOf = (orderId: string) => env.DB.prepare('SELECT status FROM orders WHERE id = ?1').bind(orderId).first<string>('status');
const eventCount = async () => (await env.DB.prepare('SELECT COUNT(*) AS n FROM stripe_events').first<number>('n')) ?? 0;
const refundsOf = async (orderId: string) => (await env.DB.prepare('SELECT * FROM refunds WHERE order_id = ?1').bind(orderId).all()).results;

/**
 * PaymentIntent を読み直したときの status（2 段決済：webhook は payment_status ではなく PaymentIntent で決める）。
 * このファイルは 2 段にする前の支払い（確定済み：succeeded）の道を試すので、既定は succeeded
 */
const piStatus = new Map<string, string>();

/** api.stripe.com への fetch を差し替える（返金を使う。PaymentIntent の読み直しは calls に入れずに答える） */
const mockStripe = (reply: (path: string) => { status: number; body: unknown }) => {
	const calls: { method: string; path: string; body: URLSearchParams; idempotencyKey: string | null }[] = [];
	const original = globalThis.fetch;
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (url.hostname !== 'api.stripe.com') return original(input, init);
		if (request.method === 'GET' && url.pathname.startsWith('/v1/payment_intents/')) {
			const id = url.pathname.replace('/v1/payment_intents/', '');
			const body = { id, object: 'payment_intent', status: piStatus.get(id) ?? 'succeeded', amount: 9740, amount_capturable: 0, currency: 'jpy' };
			return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json', 'Request-Id': 'req_test' } });
		}
		calls.push({ method: request.method, path: url.pathname, body: new URLSearchParams(await request.text()), idempotencyKey: request.headers.get('Idempotency-Key') });
		const r = reply(url.pathname);
		return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'Content-Type': 'application/json', 'Request-Id': 'req_test' } });
	});
	return calls;
};

beforeEach(async () => {
	await setPlentyOfStock();
	piStatus.clear();
	// 既定：PaymentIntent の読み直しだけに答える（ほかの Stripe の API は 404）
	mockStripe(() => ({ status: 404, body: { error: { type: 'invalid_request_error', message: 'not mocked' } } }));
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe('POST /api/stripe/webhook：署名', () => {
	it('署名がない・別の秘密の値・本文を書き換えた：400。D1 は変わらない', async () => {
		const { orderId, sessionId } = await createOrder();
		const event = stripeEvent('checkout.session.completed', { id: sessionId, orderId });
		const before = await eventCount();
		for (const options of [{ signature: null }, { secret: 'whsec_other' }, { tamper: true }, { signature: 't=1,v1=abc' }]) {
			const response = await send(event, options);
			expect(response.status).toBe(400);
			expect(await response.json()).toEqual({ error: 'invalid_signature' });
		}
		expect(await statusOf(orderId)).toBe('pending_payment');
		expect(await eventCount()).toBe(before);
	});

	it('Origin の検査と Cookie は使わない（ないままで通る）。GET は 405', async () => {
		const { orderId, sessionId } = await createOrder();
		expect((await send(stripeEvent('checkout.session.completed', { id: sessionId, orderId }))).status).toBe(200);
		const get = await exports.default.fetch(new Request(`${ORIGIN}/api/stripe/webhook`));
		expect(get.status).toBe(405);
		expect(get.headers.get('Allow')).toBe('POST');
	});

	it('本文が上限（256KB）を超える：413', async () => {
		const response = await exports.default.fetch(
			new Request(`${ORIGIN}/api/stripe/webhook`, { method: 'POST', headers: { 'Stripe-Signature': 't=1,v1=x' }, body: 'x'.repeat(256 * 1024 + 1) }),
		);
		expect(response.status).toBe(413);
	});
});

describe('POST /api/stripe/webhook：状態の変更', () => {
	it('completed（paid）：paid になり、イベントが記録される。同じイベントの 2 回目は何も変えない', async () => {
		const { orderId, sessionId } = await createOrder();
		const event = stripeEvent('checkout.session.completed', { id: sessionId, orderId });
		const logs = vi.spyOn(console, 'log');
		expect((await send(event)).status).toBe(200);
		expect(await statusOf(orderId)).toBe('paid');
		expect(await env.DB.prepare('SELECT type, order_id, result FROM stripe_events WHERE event_id = ?1').bind(event.id).first()).toEqual({
			type: 'checkout.session.completed',
			order_id: orderId,
			result: 'paid',
		});
		const before = await eventCount();
		// 2 回目：paid のまま、記録も増えない
		await env.DB.prepare("UPDATE orders SET status = 'pending_payment' WHERE id = ?1").bind(orderId).run(); // 2 回目に処理すれば paid に戻るはずの状態にする
		expect((await send(event)).status).toBe(200);
		expect(await statusOf(orderId)).toBe('pending_payment');
		expect(await eventCount()).toBe(before);
		// ログにメールアドレス・氏名は出ない
		const text = logs.mock.calls.map((c) => String(c[0])).join('\n');
		expect(text).not.toContain('taro@example.com');
		expect(text).not.toContain('山田');
	});

	it('completed で、読み直した PaymentIntent がまだ払われていない（requires_action）：何もしない。あとの async_payment_succeeded（succeeded）で paid', async () => {
		const { orderId, sessionId } = await createOrder();
		const pi = `pi_${sessionId}`;
		piStatus.set(pi, 'requires_action');
		const completed = stripeEvent('checkout.session.completed', { id: sessionId, orderId, payment_status: 'unpaid' });
		expect((await send(completed)).status).toBe(200);
		expect(await statusOf(orderId)).toBe('pending_payment');
		expect(await env.DB.prepare('SELECT result FROM stripe_events WHERE event_id = ?1').bind(completed.id).first('result')).toBe('ignored:unexpected_pi_status');
		piStatus.set(pi, 'succeeded');
		await send(stripeEvent('checkout.session.async_payment_succeeded', { id: sessionId, orderId }));
		expect(await statusOf(orderId)).toBe('paid');
	});

	it('payment_status には頼らない：completed が unpaid でも、読み直した PaymentIntent が succeeded なら paid', async () => {
		const { orderId, sessionId } = await createOrder();
		expect((await send(stripeEvent('checkout.session.completed', { id: sessionId, orderId, payment_status: 'unpaid' }))).status).toBe(200);
		expect(await statusOf(orderId)).toBe('paid');
	});

	it('金額か通貨が違う：paid にならない。ログは注文ID とイベントID だけ', async () => {
		const { orderId, sessionId } = await createOrder();
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		const amount = stripeEvent('checkout.session.completed', { id: sessionId, orderId, amount_total: 9741 });
		const currency = stripeEvent('checkout.session.completed', { id: sessionId, orderId, currency: 'usd' });
		expect((await send(amount)).status).toBe(200);
		expect((await send(currency)).status).toBe(200);
		expect(await statusOf(orderId)).toBe('pending_payment');
		expect(errors.mock.calls.map((c) => c[0])).toEqual([
			JSON.stringify({ event: 'webhook_amount_mismatch', orderId, eventId: amount.id }),
			JSON.stringify({ event: 'webhook_amount_mismatch', orderId, eventId: currency.id }),
		]);
	});

	it('metadata と client_reference_id の注文ID が違う：無視', async () => {
		const { orderId, sessionId } = await createOrder();
		await send(stripeEvent('checkout.session.completed', { id: sessionId, orderId, client_reference_id: crypto.randomUUID() }));
		expect(await statusOf(orderId)).toBe('pending_payment');
	});

	it('expired・async_payment_failed（記録したセッション）：expired', async () => {
		for (const type of ['checkout.session.expired', 'checkout.session.async_payment_failed']) {
			const { orderId, sessionId } = await createOrder();
			expect((await send(stripeEvent(type, { id: sessionId, orderId, payment_status: 'unpaid' }))).status).toBe(200);
			expect(await statusOf(orderId)).toBe('expired');
		}
	});

	it('古いセッションの expired：無視（支払い待ちのまま）', async () => {
		const { orderId } = await createOrder('cs_test_current');
		expect((await send(stripeEvent('checkout.session.expired', { id: 'cs_test_old', orderId, payment_status: 'unpaid' }))).status).toBe(200);
		expect(await statusOf(orderId)).toBe('pending_payment');
	});

	it('paid のあとの expired：無視（paid のまま）', async () => {
		const { orderId, sessionId } = await createOrder();
		await send(stripeEvent('checkout.session.completed', { id: sessionId, orderId }));
		await send(stripeEvent('checkout.session.expired', { id: sessionId, orderId, payment_status: 'unpaid' }));
		expect(await statusOf(orderId)).toBe('paid');
	});

	it('知らない注文・登録していないイベント：200 で何もしない', async () => {
		expect((await send(stripeEvent('checkout.session.completed', { id: 'cs_x', orderId: crypto.randomUUID() }))).status).toBe(200);
		const other = { id: `evt_${crypto.randomUUID()}`, object: 'event', type: 'payment_intent.succeeded', api_version: '2026-11-18.endive', created: 1, livemode: false, data: { object: { id: 'pi_1', object: 'payment_intent' } } };
		expect((await send(other)).status).toBe(200);
	});
});

describe('POST /api/stripe/webhook：ほかの環境のイベント', () => {
	it('metadata.environment が違う・ない：状態は変わらず、返金も呼ばない。ignored:other_env として記録して 200', async () => {
		const pending = await createOrder();
		const paid = await createOrder();
		await send(stripeEvent('checkout.session.completed', { id: paid.sessionId, orderId: paid.orderId }));
		const calls = mockStripe(() => ({ status: 200, body: { id: 're_x', object: 'refund', amount: 9740, currency: 'jpy' } }));
		for (const environment of ['preview', null]) {
			const events = [
				stripeEvent('checkout.session.completed', { id: pending.sessionId, orderId: pending.orderId, environment }), // そのままなら paid になるもの
				stripeEvent('checkout.session.expired', { id: pending.sessionId, orderId: pending.orderId, payment_status: 'unpaid', environment }), // expired になるもの
				stripeEvent('checkout.session.completed', { id: 'cs_other_env', orderId: paid.orderId, payment_intent: 'pi_other_env', environment }), // 返金になるもの
			];
			for (const event of events) {
				expect((await send(event)).status).toBe(200);
				expect(await env.DB.prepare('SELECT result FROM stripe_events WHERE event_id = ?1').bind(event.id).first('result')).toBe('ignored:other_env');
			}
		}
		expect(await statusOf(pending.orderId)).toBe('pending_payment');
		expect(await statusOf(paid.orderId)).toBe('paid');
		expect(calls).toEqual([]);
		expect(await refundsOf(paid.orderId)).toEqual([]);
	});
});

describe('POST /api/stripe/webhook：二重の支払い', () => {
	it('2 つのセッションの paid がほぼ同時に来て、片方の UPDATE が 0 行：1 回目は 500 で何も記録しない。やり直しで返金を 1 回だけ呼び、記録が残る', async () => {
		const { orderId } = await createOrder('cs_test_A');
		const calls = mockStripe(() => ({ status: 200, body: { id: 're_test_race', object: 'refund', amount: 9740, currency: 'jpy', status: 'succeeded', payment_intent: 'pi_A' } }));
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		// cs_test_A の paid が注文を読んだあと、書く前に、もう 1 つのセッション cs_test_B の支払いで注文が paid になった（cs_test_B を記録）
		const original = env.DB.batch.bind(env.DB);
		let raced = false;
		vi.spyOn(env.DB, 'batch').mockImplementation(async (statements) => {
			if (!raced) {
				raced = true;
				await env.DB.prepare("UPDATE orders SET status = 'paid', stripe_checkout_session_id = 'cs_test_B' WHERE id = ?1").bind(orderId).run();
			}
			return original(statements);
		});
		const eventA = stripeEvent('checkout.session.completed', { id: 'cs_test_A', orderId, payment_intent: 'pi_A' });

		const first = await send(eventA);
		expect(first.status).toBe(500);
		expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM stripe_events WHERE event_id = ?1').bind(eventA.id).first('n')).toBe(0);
		expect(calls).toEqual([]);
		expect(errors.mock.calls.map((c) => c[0])).toEqual([JSON.stringify({ event: 'webhook_state_changed', orderId, eventId: eventA.id })]);

		// Stripe のやり直し（同じイベント）：注文はもう cs_test_B で paid なので、cs_test_A の支払いは返金する
		expect((await send(eventA)).status).toBe(200);
		expect((await send(eventA)).status).toBe(200); // さらにもう 1 回届いても何もしない
		expect(calls.map((c) => `${c.method} ${c.path} ${c.idempotencyKey}`)).toEqual(['POST /v1/refunds refund:pi_A']);
		expect(await refundsOf(orderId)).toEqual([expect.objectContaining({ refund_id: 're_test_race', checkout_session_id: 'cs_test_A', payment_intent_id: 'pi_A', event_id: eventA.id })]);
		expect(await env.DB.prepare('SELECT result FROM stripe_events WHERE event_id = ?1').bind(eventA.id).first('result')).toBe('refunded');
		expect(await statusOf(orderId)).toBe('paid');
	});

	it('expired の UPDATE が 0 行のときも、記録せず 500', async () => {
		const { orderId, sessionId } = await createOrder();
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const original = env.DB.batch.bind(env.DB);
		let raced = false;
		vi.spyOn(env.DB, 'batch').mockImplementation(async (statements) => {
			if (!raced) {
				raced = true;
				await env.DB.prepare("UPDATE orders SET status = 'paid' WHERE id = ?1").bind(orderId).run();
			}
			return original(statements);
		});
		const event = stripeEvent('checkout.session.expired', { id: sessionId, orderId, payment_status: 'unpaid' });
		expect((await send(event)).status).toBe(500);
		expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM stripe_events WHERE event_id = ?1').bind(event.id).first('n')).toBe(0);
		expect(await statusOf(orderId)).toBe('paid');
		// やり直し：paid のあとの expired は無視して記録する
		expect((await send(event)).status).toBe(200);
		expect(await env.DB.prepare('SELECT result FROM stripe_events WHERE event_id = ?1').bind(event.id).first('result')).toBe('ignored:already_paid');
	});

	it('すでに paid の注文に別のセッションの paid：返金を 1 回だけ呼び、記録を残す（同じイベントの 2 回目・別のイベントでも 1 回）', async () => {
		const { orderId, sessionId } = await createOrder();
		await send(stripeEvent('checkout.session.completed', { id: sessionId, orderId }));
		const calls = mockStripe(() => ({ status: 200, body: { id: 're_test_1', object: 'refund', amount: 9740, currency: 'jpy', status: 'succeeded', payment_intent: 'pi_dup' } }));
		const dup = stripeEvent('checkout.session.completed', { id: 'cs_test_dup', orderId, payment_intent: 'pi_dup' });
		expect((await send(dup)).status).toBe(200);
		expect((await send(dup)).status).toBe(200); // 同じイベントの 2 回目
		expect((await send(stripeEvent('checkout.session.async_payment_succeeded', { id: 'cs_test_dup', orderId, payment_intent: 'pi_dup' }))).status).toBe(200); // 別のイベント

		expect(calls).toHaveLength(1);
		expect(calls[0].method).toBe('POST');
		expect(calls[0].path).toBe('/v1/refunds');
		expect(calls[0].idempotencyKey).toBe('refund:pi_dup');
		expect(calls[0].body.get('payment_intent')).toBe('pi_dup');
		expect(calls[0].body.get('reason')).toBe('duplicate');
		expect(calls[0].body.get('metadata[order_id]')).toBe(orderId);
		expect(await statusOf(orderId)).toBe('paid');
		expect(await refundsOf(orderId)).toEqual([
			expect.objectContaining({ refund_id: 're_test_1', order_id: orderId, checkout_session_id: 'cs_test_dup', payment_intent_id: 'pi_dup', amount: 9740, currency: 'jpy', reason: 'duplicate_payment', event_id: dup.id }),
		]);
	});

	it('返金で Stripe がエラー：500（イベントは記録しないので、Stripe があとでやり直す）', async () => {
		const { orderId, sessionId } = await createOrder();
		await send(stripeEvent('checkout.session.completed', { id: sessionId, orderId }));
		mockStripe(() => ({ status: 400, body: { error: { type: 'invalid_request_error', code: 'charge_already_refunded', message: 'x' } } }));
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const dup = stripeEvent('checkout.session.completed', { id: 'cs_test_dup2', orderId, payment_intent: 'pi_dup2' });
		expect((await send(dup)).status).toBe(500);
		expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM stripe_events WHERE event_id = ?1').bind(dup.id).first('n')).toBe(0);
		expect(await refundsOf(orderId)).toEqual([]);
	});
});

describe('GET /api/orders/:id（完了ページが状態を見る道）', () => {
	it('paid の状態は、自分の Cookie でだけ見える。他人の注文ID では 404', async () => {
		const mine = await createOrder();
		const other = await createOrder();
		await send(stripeEvent('checkout.session.completed', { id: mine.sessionId, orderId: mine.orderId }));
		const get = (id: string, cookie: string) => exports.default.fetch(new Request(`${ORIGIN}/api/orders/${id}`, { headers: { Cookie: cookie } }));
		const own = await get(mine.orderId, mine.cookie);
		expect(own.status).toBe(200);
		expect((await own.json<{ status: string }>()).status).toBe('paid');
		expect((await get(mine.orderId, other.cookie)).status).toBe(404);
		const forged = `__Host-order=${await createOrderCookieValue('wrong-secret', mine.orderId, Math.floor(Date.now() / 1000))}`;
		expect((await get(mine.orderId, forged)).status).toBe(404);
	});
});
