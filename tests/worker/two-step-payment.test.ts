// 2 段決済（PR #31）のテスト：requires_capture → 在庫を sold → capture → paid。在庫切れ・二重の支払い・額の違いは cancel。
// 偽物の Stripe（tests/worker/fake-stripe.ts）とローカルの D1 で試す（本物の Stripe が受け付けるかは、ここでは分からない）
import { createScheduledController } from 'cloudflare:test';
import { env, exports } from 'cloudflare:workers';
import Stripe from 'stripe';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../../worker/index';
import { installFakeStripe, type FakeStripe } from './fake-stripe';
import { setPlentyOfStock } from './stock';

const ORIGIN = 'https://shop.example';
const WEBHOOK_SECRET = 'whsec_vitest_dummy';
const shipping = { name: '山田 太郎', postalCode: '100-0001', prefecture: '東京都', city: '千代田区', address: '千代田1', tel: '090-0000-0000' };
const newIp = () => `203.0.113.${Math.floor(Math.random() * 250) + 1}-${crypto.randomUUID()}`;
const nowSec = () => Math.floor(Date.now() / 1000);

let stripe: FakeStripe;

beforeEach(async () => {
	await setPlentyOfStock();
	stripe = installFakeStripe();
});

afterEach(() => {
	vi.restoreAllMocks();
});

type Order = { orderId: string; cookie: string; sessionId: string; total: number };

/** 注文を作り、「お支払いへ」で在庫を押さえてセッションを作る（偽物の Stripe） */
const placeOrder = async (productId: string, quantity: number): Promise<Order> => {
	const response = await exports.default.fetch(
		new Request(`${ORIGIN}/api/orders`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'CF-Connecting-IP': newIp(), 'Idempotency-Key': crypto.randomUUID() },
			body: JSON.stringify({ items: [{ productId, quantity }], shipping }),
		}),
	);
	expect(response.status).toBe(201);
	const { orderId } = await response.json<{ orderId: string }>();
	const cookie = (response.headers.get('Set-Cookie') ?? '').split(';')[0];
	const checkout = await exports.default.fetch(
		new Request(`${ORIGIN}/api/orders/${orderId}/checkout`, { method: 'POST', headers: { Origin: ORIGIN, Cookie: cookie, 'CF-Connecting-IP': newIp() } }),
	);
	expect(checkout.status).toBe(200);
	const row = await env.DB.prepare('SELECT total_amount, stripe_checkout_session_id AS sid FROM orders WHERE id = ?1').bind(orderId).first<{ total_amount: number; sid: string }>();
	return { orderId, cookie, sessionId: row!.sid, total: row!.total_amount };
};

/** 署名つきで webhook を送る */
const sendEvent = async (type: string, o: { orderId: string; sessionId: string; total: number }, pi: string | null, options: { id?: string; amountTotal?: number } = {}) => {
	const event = {
		id: options.id ?? `evt_${crypto.randomUUID()}`,
		object: 'event',
		api_version: '2026-11-18.endive',
		created: nowSec(),
		livemode: false,
		type,
		data: {
			object: {
				id: o.sessionId,
				object: 'checkout.session',
				mode: 'payment',
				metadata: { order_id: o.orderId, environment: 'production' },
				client_reference_id: o.orderId,
				// manual capture のセッションは、払ったあとでも unpaid（サンドボックスで確かめた値）
				payment_status: 'unpaid',
				amount_total: options.amountTotal ?? o.total,
				currency: 'jpy',
				payment_intent: pi,
			},
		},
	};
	const payload = JSON.stringify(event);
	const signature = await Stripe.webhooks.generateTestHeaderStringAsync({ payload, secret: WEBHOOK_SECRET, cryptoProvider: Stripe.createSubtleCryptoProvider() });
	const response = await exports.default.fetch(new Request(`${ORIGIN}/api/stripe/webhook`, { method: 'POST', headers: { 'Stripe-Signature': signature }, body: payload }));
	return { response, eventId: event.id };
};

const orderStatus = (orderId: string) => env.DB.prepare('SELECT status FROM orders WHERE id = ?1').bind(orderId).first<string>('status');
const eventResult = (eventId: string) => env.DB.prepare('SELECT result FROM stripe_events WHERE event_id = ?1').bind(eventId).first<string>('result');
const stockOf = (productId: string) => env.DB.prepare('SELECT stock FROM inventory WHERE product_id = ?1').bind(productId).first<number>('stock');
const setStock = (productId: string, stock: number) => env.DB.prepare('UPDATE inventory SET stock = ?2 WHERE product_id = ?1').bind(productId, stock).run();
const reservations = async (orderId: string) =>
	(await env.DB.prepare('SELECT product_id, quantity, status FROM inventory_reservations WHERE order_id = ?1 ORDER BY product_id').bind(orderId).all()).results;
const captures = (pi: string) => stripe.calls.filter((c) => c.method === 'POST' && c.path === `/v1/payment_intents/${pi}/capture`);
const cancels = (pi: string) => stripe.calls.filter((c) => c.method === 'POST' && c.path === `/v1/payment_intents/${pi}/cancel`);
const refunds = () => stripe.calls.filter((c) => c.path === '/v1/refunds');
const getOrder = async (o: Order) => (await exports.default.fetch(new Request(`${ORIGIN}/api/orders/${o.orderId}`, { headers: { Cookie: o.cookie } }))).json<{ status: string; paymentCanceledReason: string | null }>();

describe('requires_capture → sold → capture → paid', () => {
	it('在庫を sold にしてから capture を 1 回だけ呼び、注文を paid にする。同じイベントの 2 回目は何もしない', async () => {
		await setStock('01', 5);
		const o = await placeOrder('01', 2);
		expect(await stockOf('01')).toBe(3);
		const pi = stripe.authorize(o.sessionId, o.total);

		const { response, eventId } = await sendEvent('checkout.session.completed', o, pi);
		expect(response.status).toBe(200);
		expect(await orderStatus(o.orderId)).toBe('paid');
		expect(await eventResult(eventId)).toBe('paid');
		expect(await reservations(o.orderId)).toEqual([{ product_id: '01', quantity: 2, status: 'sold' }]);
		expect(await stockOf('01')).toBe(3);
		expect(captures(pi).map((c) => c.idempotencyKey)).toEqual([`capture:${pi}`]);
		expect(captures(pi)[0].body.toString()).toBe(''); // 全額を capture（引数なし）
		expect(stripe.intents.get(pi)?.status).toBe('succeeded');

		// 同じイベントの 2 回目
		expect((await sendEvent('checkout.session.completed', o, pi, { id: eventId })).response.status).toBe(200);
		expect(captures(pi)).toHaveLength(1);
		expect(cancels(pi)).toHaveLength(0);
		expect(refunds()).toHaveLength(0);
	});

	it('判断は PaymentIntent を読み直してから（payment_status は unpaid のまま送っている）', async () => {
		const o = await placeOrder('02', 1);
		const pi = stripe.authorize(o.sessionId, o.total);
		await sendEvent('checkout.session.completed', o, pi);
		expect(stripe.count('GET', new RegExp(`^/v1/payment_intents/${pi}$`))).toBe(1);
		expect(await orderStatus(o.orderId)).toBe('paid');
	});
});

describe('capture が一時的に失敗する', () => {
	it('1 回目は 500（予約は sold のまま、capture_pending）。やり直しで capture が 1 回だけ成功して paid。在庫は 1 回だけ減る', async () => {
		await setStock('03', 5);
		const o = await placeOrder('03', 1);
		const pi = stripe.authorize(o.sessionId, o.total);
		vi.spyOn(console, 'error').mockImplementation(() => {});
		// Stripe が処理を始める前の失敗（429）：Stripe は答えを保存しないので、同じ鍵でやり直せる
		stripe.failing.capture = { status: 429 };
		const first = await sendEvent('checkout.session.completed', o, pi);
		expect(first.response.status).toBe(500);
		expect(await orderStatus(o.orderId)).toBe('pending_payment');
		expect(await eventResult(first.eventId)).toBe('capture_pending');
		expect(await reservations(o.orderId)).toEqual([{ product_id: '03', quantity: 1, status: 'sold' }]);
		expect(await stockOf('03')).toBe(4);
		expect(stripe.intents.get(pi)?.status).toBe('requires_capture');
		const failedAttempts = captures(pi).length;

		// Stripe のやり直し（同じイベント）
		stripe.failing.capture = null;
		const retry = await sendEvent('checkout.session.completed', o, pi, { id: first.eventId });
		expect(retry.response.status).toBe(200);
		expect(await orderStatus(o.orderId)).toBe('paid');
		expect(await eventResult(first.eventId)).toBe('paid');
		expect(await stockOf('03')).toBe(4);
		expect(captures(pi).length).toBe(failedAttempts + 1);
		expect(new Set(captures(pi).map((c) => c.idempotencyKey))).toEqual(new Set([`capture:${pi}`]));
		expect(stripe.intents.get(pi)?.status).toBe('succeeded');
	});

	it('Stripe では capture が終わったのに答えが失敗した：やり直しでは読み直して succeeded を見るので、もう capture しない（二重の請求にならない）', async () => {
		const o = await placeOrder('04', 1);
		const pi = stripe.authorize(o.sessionId, o.total);
		vi.spyOn(console, 'error').mockImplementation(() => {});
		stripe.failing.capture = { status: 429, applied: true };
		const first = await sendEvent('checkout.session.completed', o, pi);
		expect(first.response.status).toBe(500);
		const attempts = captures(pi).length;
		stripe.failing.capture = null;
		expect((await sendEvent('checkout.session.completed', o, pi, { id: first.eventId })).response.status).toBe(200);
		expect(captures(pi).length).toBe(attempts);
		expect(await orderStatus(o.orderId)).toBe('paid');
	});

	it('Stripe が 500 を返して答えを保存した：24 時間は同じ鍵に同じ 500 が返り、注文は支払い待ちのまま（sold のまま）。答えが消えたあとのやり直しで paid', async () => {
		const o = await placeOrder('05', 1);
		const pi = stripe.authorize(o.sessionId, o.total);
		vi.spyOn(console, 'error').mockImplementation(() => {});
		stripe.failing.capture = { status: 500 };
		const first = await sendEvent('checkout.session.completed', o, pi);
		expect(first.response.status).toBe(500);
		stripe.failing.capture = null;
		// 保存された 500 が返り続ける
		expect((await sendEvent('checkout.session.completed', o, pi, { id: first.eventId })).response.status).toBe(500);
		expect(await orderStatus(o.orderId)).toBe('pending_payment');
		expect(await eventResult(first.eventId)).toBe('capture_pending');
		expect(stripe.intents.get(pi)?.status).toBe('requires_capture');
		// 24 時間たって Stripe が鍵を忘れた
		stripe.forgetIdempotency();
		expect((await sendEvent('checkout.session.completed', o, pi, { id: first.eventId })).response.status).toBe(200);
		expect(await orderStatus(o.orderId)).toBe('paid');
		expect(stripe.intents.get(pi)?.status).toBe('succeeded');
	});
});

describe('在庫を確定できない → cancel', () => {
	it('予約を戻したあとで在庫が足りない：cancel が 1 回だけ。注文は expired（paid にならない）、返金は呼ばれない。完了ページ用に out_of_stock を返す', async () => {
		await setStock('06', 5);
		const o = await placeOrder('06', 2);
		// 予約が戻され、ほかの注文が売り切った
		await env.DB.batch([
			env.DB.prepare("UPDATE inventory_reservations SET status = 'released' WHERE order_id = ?1").bind(o.orderId),
			env.DB.prepare("UPDATE inventory SET stock = 1 WHERE product_id = '06'"),
		]);
		const pi = stripe.authorize(o.sessionId, o.total);
		const { response, eventId } = await sendEvent('checkout.session.completed', o, pi);
		expect(response.status).toBe(200);
		expect(await orderStatus(o.orderId)).toBe('expired');
		expect(await eventResult(eventId)).toBe('canceled:out_of_stock');
		expect(cancels(pi).map((c) => [c.idempotencyKey, c.body.get('cancellation_reason')])).toEqual([[`cancel:${pi}`, 'abandoned']]);
		expect(captures(pi)).toHaveLength(0);
		expect(refunds()).toHaveLength(0);
		expect(stripe.intents.get(pi)?.status).toBe('canceled');
		expect(await stockOf('06')).toBe(1);
		expect(await reservations(o.orderId)).toEqual([{ product_id: '06', quantity: 2, status: 'released' }]);
		expect(await getOrder(o)).toMatchObject({ status: 'expired', paymentCanceledReason: 'out_of_stock' });

		// 同じイベント・別のイベントがもう一度届いても、cancel は 1 回だけ
		expect((await sendEvent('checkout.session.completed', o, pi, { id: eventId })).response.status).toBe(200);
		expect((await sendEvent('checkout.session.completed', o, pi)).response.status).toBe(200);
		expect(cancels(pi)).toHaveLength(1);
		expect(refunds()).toHaveLength(0);
	});

	it('cancel が一時的に失敗：500（cancel_pending:out_of_stock）。やり直しで cancel が成功し、expired', async () => {
		const o = await placeOrder('07', 1);
		await env.DB.batch([
			env.DB.prepare("UPDATE inventory_reservations SET status = 'released' WHERE order_id = ?1").bind(o.orderId),
			env.DB.prepare("UPDATE inventory SET stock = 0 WHERE product_id = '07'"),
		]);
		const pi = stripe.authorize(o.sessionId, o.total);
		vi.spyOn(console, 'error').mockImplementation(() => {});
		stripe.failing.cancel = { status: 429 };
		const first = await sendEvent('checkout.session.completed', o, pi);
		expect(first.response.status).toBe(500);
		expect(await eventResult(first.eventId)).toBe('cancel_pending:out_of_stock');
		expect(await orderStatus(o.orderId)).toBe('pending_payment');
		stripe.failing.cancel = null;
		expect((await sendEvent('checkout.session.completed', o, pi, { id: first.eventId })).response.status).toBe(200);
		expect(await eventResult(first.eventId)).toBe('canceled:out_of_stock');
		expect(await orderStatus(o.orderId)).toBe('expired');
		expect(stripe.intents.get(pi)?.status).toBe('canceled');
		expect(captures(pi)).toHaveLength(0);
	});
});

describe('二重の支払い・額の違い・ほかの状態', () => {
	it('すでに paid の注文に、別のセッションの requires_capture：cancel（duplicate）。返金は呼ばれない。注文は paid のまま', async () => {
		const o = await placeOrder('08', 1);
		const pi = stripe.authorize(o.sessionId, o.total);
		await sendEvent('checkout.session.completed', o, pi);
		expect(await orderStatus(o.orderId)).toBe('paid');

		const dupSession = `cs_test_dup_${crypto.randomUUID()}`;
		const dupPi = stripe.authorize(dupSession, o.total);
		const dup = await sendEvent('checkout.session.completed', { ...o, sessionId: dupSession }, dupPi);
		expect(dup.response.status).toBe(200);
		expect(await eventResult(dup.eventId)).toBe('canceled:duplicate_payment');
		expect(cancels(dupPi).map((c) => [c.idempotencyKey, c.body.get('cancellation_reason')])).toEqual([[`cancel:${dupPi}`, 'duplicate']]);
		expect(captures(dupPi)).toHaveLength(0);
		expect(refunds()).toHaveLength(0);
		expect(await orderStatus(o.orderId)).toBe('paid');
		expect(await reservations(o.orderId)).toEqual([{ product_id: '08', quantity: 1, status: 'sold' }]);
		// 2 回目
		expect((await sendEvent('checkout.session.completed', { ...o, sessionId: dupSession }, dupPi, { id: dup.eventId })).response.status).toBe(200);
		expect(cancels(dupPi)).toHaveLength(1);
	});

	it('押さえた額・通貨・セッションの額が注文と違う：cancel して注文は expired、amount_mismatch と記録。在庫は戻る', async () => {
		const cases = [
			{ label: 'amount_capturable', authorize: { capturable: 1 }, amountTotal: undefined },
			{ label: 'currency', authorize: { currency: 'usd' }, amountTotal: undefined },
			{ label: 'session amount_total', authorize: {}, amountTotal: 1 },
		];
		for (const c of cases) {
			await setStock('09', 5);
			const o = await placeOrder('09', 1);
			expect(await stockOf('09')).toBe(4);
			const pi = stripe.authorize(o.sessionId, o.total, c.authorize);
			const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
			const { response, eventId } = await sendEvent('checkout.session.completed', o, pi, { amountTotal: c.amountTotal });
			expect(response.status, c.label).toBe(200);
			expect(await orderStatus(o.orderId), c.label).toBe('expired');
			expect(await eventResult(eventId), c.label).toBe('amount_mismatch');
			expect(cancels(pi).map((x) => x.idempotencyKey), c.label).toEqual([`cancel:${pi}`]);
			expect(captures(pi), c.label).toHaveLength(0);
			expect(await stockOf('09'), c.label).toBe(5);
			expect(errors.mock.calls.map((x) => x[0]), c.label).toContain(JSON.stringify({ event: 'webhook_amount_mismatch', orderId: o.orderId, eventId }));
			expect((await getOrder(o)).paymentCanceledReason, c.label).toBeNull();
			errors.mockRestore();
		}
		expect(refunds()).toHaveLength(0);
	});

	it('PaymentIntent がもう取り消されている（cron・7 日の期限）：注文は expired、在庫は戻る。capture も cancel も呼ばない', async () => {
		await setStock('01', 5);
		const o = await placeOrder('01', 1);
		const pi = stripe.authorize(o.sessionId, o.total, { status: 'canceled' });
		const { response, eventId } = await sendEvent('checkout.session.completed', o, pi);
		expect(response.status).toBe(200);
		expect(await eventResult(eventId)).toBe('canceled:payment_intent');
		expect(await orderStatus(o.orderId)).toBe('expired');
		expect(await stockOf('01')).toBe(5);
		expect(captures(pi)).toHaveLength(0);
		expect(cancels(pi)).toHaveLength(0);
	});

	it('processing：500 で何も記録しない（Stripe のやり直しを待つ）', async () => {
		const o = await placeOrder('02', 1);
		const pi = stripe.authorize(o.sessionId, o.total, { status: 'processing' });
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const { response, eventId } = await sendEvent('checkout.session.completed', o, pi);
		expect(response.status).toBe(500);
		expect(await eventResult(eventId)).toBeNull();
		expect(await orderStatus(o.orderId)).toBe('pending_payment');
	});

	it('PaymentIntent を読み直せない（Stripe のエラー）：500 で何も記録しない', async () => {
		const o = await placeOrder('03', 1);
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const { response, eventId } = await sendEvent('checkout.session.completed', o, 'pi_missing');
		expect(response.status).toBe(500);
		expect(await eventResult(eventId)).toBeNull();
	});
});

describe('確定済み（succeeded）の古い支払い：今の返金の道', () => {
	it('2 段にする前のセッション（succeeded）：capture せずに paid', async () => {
		const o = await placeOrder('04', 1);
		const pi = stripe.authorize(o.sessionId, o.total, { status: 'succeeded' });
		const { response, eventId } = await sendEvent('checkout.session.completed', o, pi);
		expect(response.status).toBe(200);
		expect(await eventResult(eventId)).toBe('paid');
		expect(await orderStatus(o.orderId)).toBe('paid');
		expect(captures(pi)).toHaveLength(0);
		expect(cancels(pi)).toHaveLength(0);
	});

	it('succeeded で在庫を押さえ直せない：今までどおり返金（refund:<pi>）。cancel は呼ばない', async () => {
		const o = await placeOrder('05', 2);
		await env.DB.batch([
			env.DB.prepare("UPDATE inventory_reservations SET status = 'released' WHERE order_id = ?1").bind(o.orderId),
			env.DB.prepare("UPDATE inventory SET stock = 1 WHERE product_id = '05'"),
		]);
		const pi = stripe.authorize(o.sessionId, o.total, { status: 'succeeded' });
		const { eventId } = await sendEvent('checkout.session.completed', o, pi);
		expect(await eventResult(eventId)).toBe('refunded:out_of_stock');
		expect(refunds().map((c) => c.idempotencyKey)).toEqual([`refund:${pi}`]);
		expect(cancels(pi)).toHaveLength(0);
		expect(await orderStatus(o.orderId)).toBe('pending_payment');
	});

	it('succeeded の二重の支払い：今までどおり返金（cancel は呼ばない）', async () => {
		const o = await placeOrder('06', 1);
		await sendEvent('checkout.session.completed', o, stripe.authorize(o.sessionId, o.total));
		const dupSession = `cs_test_dup_${crypto.randomUUID()}`;
		const dupPi = stripe.authorize(dupSession, o.total, { status: 'succeeded' });
		const { eventId } = await sendEvent('checkout.session.completed', { ...o, sessionId: dupSession }, dupPi);
		expect(await eventResult(eventId)).toBe('refunded');
		expect(refunds().map((c) => c.idempotencyKey)).toEqual([`refund:${dupPi}`]);
		expect(cancels(dupPi)).toHaveLength(0);
	});
});

describe('取り残しの掃除（cron）', () => {
	const HOUR = 60 * 60;
	/** completed を受け取った記録を、指定の古さで入れる */
	const recordCompleted = async (orderId: string, result: string, age: number) => {
		const eventId = `evt_${crypto.randomUUID()}`;
		await env.DB.prepare('INSERT INTO stripe_events (event_id, type, order_id, result, received_at) VALUES (?1, ?2, ?3, ?4, ?5)')
			.bind(eventId, 'checkout.session.completed', orderId, result, nowSec() - age)
			.run();
		return eventId;
	};
	const runCron = () => worker.scheduled!(createScheduledController({ scheduledTime: Date.now(), cron: '0 * * * *' }), env);
	/** ほかのテストの取り残しを片付ける（cron は D1 全体を見るため） */
	const clearStale = () => env.DB.prepare("UPDATE stripe_events SET result = 'test_cleared' WHERE type = 'checkout.session.completed' AND (result IN ('capture_pending', 'ignored:unpaid', 'ignored:unexpected_pi_status') OR result LIKE 'cancel_pending:%')").run();

	it('1 時間以上たった requires_capture だけを capture か cancel する。1 時間たっていないもの・paid の注文は触らない', async () => {
		await clearStale();
		await setStock('07', 100);
		vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.spyOn(console, 'error').mockImplementation(() => {});

		// a：webhook が capture_pending で止まった（sold のまま）→ capture
		const a = await placeOrder('07', 1);
		const piA = stripe.authorize(a.sessionId, a.total);
		await env.DB.prepare("UPDATE inventory_reservations SET status = 'sold' WHERE order_id = ?1").bind(a.orderId).run();
		const evA = await recordCompleted(a.orderId, 'capture_pending', HOUR + 60);
		// b：ロールバック中の前のコードが ignored:unpaid で 200 を返した（reserved のまま）→ 在庫があるので capture
		const b = await placeOrder('07', 1);
		const piB = stripe.authorize(b.sessionId, b.total);
		const evB = await recordCompleted(b.orderId, 'ignored:unpaid', 2 * HOUR);
		// c：ignored:unpaid で、予約が戻され在庫もない → cancel
		const c = await placeOrder('08', 1);
		await env.DB.batch([
			env.DB.prepare("UPDATE inventory_reservations SET status = 'released' WHERE order_id = ?1").bind(c.orderId),
			env.DB.prepare("UPDATE inventory SET stock = 0 WHERE product_id = '08'"),
		]);
		const piC = stripe.authorize(c.sessionId, c.total);
		const evC = await recordCompleted(c.orderId, 'ignored:unpaid', 3 * HOUR);
		// d：1 時間たっていない → 触らない
		const d = await placeOrder('07', 1);
		const piD = stripe.authorize(d.sessionId, d.total);
		const evD = await recordCompleted(d.orderId, 'capture_pending', HOUR - 60);
		// e：capture_pending のまま 7 日の期限で取り消された → expired、sold も戻す
		await setStock('09', 10);
		const e = await placeOrder('09', 2);
		const piE = stripe.authorize(e.sessionId, e.total, { status: 'canceled' });
		await env.DB.prepare("UPDATE inventory_reservations SET status = 'sold' WHERE order_id = ?1").bind(e.orderId).run();
		const evE = await recordCompleted(e.orderId, 'capture_pending', 7 * 24 * HOUR);
		// f：注文はもう paid → 対象にしない
		const f = await placeOrder('07', 1);
		const piF = stripe.authorize(f.sessionId, f.total);
		await env.DB.prepare("UPDATE orders SET status = 'paid' WHERE id = ?1").bind(f.orderId).run();
		await recordCompleted(f.orderId, 'ignored:unpaid', 2 * HOUR);
		const stock07 = await stockOf('07');

		await runCron();

		expect([await orderStatus(a.orderId), await eventResult(evA), captures(piA).length]).toEqual(['paid', 'paid', 1]);
		expect([await orderStatus(b.orderId), await eventResult(evB), captures(piB).length]).toEqual(['paid', 'paid', 1]);
		expect(await reservations(b.orderId)).toEqual([{ product_id: '07', quantity: 1, status: 'sold' }]);
		expect([await orderStatus(c.orderId), await eventResult(evC), cancels(piC).length, captures(piC).length]).toEqual(['expired', 'canceled:out_of_stock', 1, 0]);
		expect([await orderStatus(d.orderId), await eventResult(evD), captures(piD).length, cancels(piD).length]).toEqual(['pending_payment', 'capture_pending', 0, 0]);
		expect([await orderStatus(e.orderId), await eventResult(evE), cancels(piE).length]).toEqual(['expired', 'canceled:payment_intent', 0]);
		expect(await stockOf('09')).toBe(10);
		expect([await orderStatus(f.orderId), captures(piF).length, cancels(piF).length]).toEqual(['paid', 0, 0]);
		expect(await stockOf('07')).toBe(stock07); // a は sold のまま・b は reserved → sold（数は変わらない）
		expect(refunds()).toHaveLength(0);

		// もう一度動かしても、何も増えない
		await runCron();
		expect([captures(piA).length, captures(piB).length, cancels(piC).length]).toEqual([1, 1, 1]);
	});

	it('1 回の cron で見るのは 20 件まで、Stripe を呼ぶのは 40 回まで。残りは次の cron', async () => {
		await clearStale();
		await setStock('01', 1000);
		vi.spyOn(console, 'log').mockImplementation(() => {});
		const orders: { orderId: string; pi: string }[] = [];
		for (let i = 0; i < 25; i += 1) {
			const o = await placeOrder('01', 1);
			const pi = stripe.authorize(o.sessionId, o.total);
			await recordCompleted(o.orderId, 'ignored:unpaid', 2 * HOUR + i);
			orders.push({ orderId: o.orderId, pi });
		}
		const before = stripe.calls.length;
		await runCron();
		const used = stripe.calls.slice(before);
		expect(used.length).toBeLessThanOrEqual(40);
		expect(used.filter((c) => c.method === 'GET' && c.path.startsWith('/v1/checkout/sessions/'))).toHaveLength(20);
		const paidCount = async () => (await Promise.all(orders.map((o) => orderStatus(o.orderId)))).filter((s) => s === 'paid').length;
		expect(await paidCount()).toBe(20);
		await runCron();
		expect(await paidCount()).toBe(25);
	});
});
