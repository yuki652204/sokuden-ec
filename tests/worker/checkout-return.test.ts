// ←で戻ったときの二重の請求を防ぐ（PR #32）：戻ったらセッションを閉じる・支払い待ちの注文を使い回す。
// 偽物の Stripe（tests/worker/fake-stripe.ts）とローカルの D1 で試す（本物の Stripe が受け付けるかは、ここでは分からない）
import { env, exports } from 'cloudflare:workers';
import Stripe from 'stripe';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeStripe, type FakeStripe } from './fake-stripe';
import { setPlentyOfStock } from './stock';

const ORIGIN = 'https://shop.example';
const WEBHOOK_SECRET = 'whsec_vitest_dummy';
const shipping = {
	name: '山田 太郎',
	postalCode: '100-0001',
	prefecture: '東京都',
	city: '千代田区',
	address: '千代田1',
	tel: '090-0000-0000',
};
const newIp = () => `198.18.0.${Math.floor(Math.random() * 250) + 1}-${crypto.randomUUID()}`;
const nowSec = () => Math.floor(Date.now() / 1000);

let stripe: FakeStripe;

beforeEach(async () => {
	await setPlentyOfStock();
	stripe = installFakeStripe();
	vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
	vi.restoreAllMocks();
});

type Item = { productId: string; quantity: number };

/** 注文を送る（配送先のページの「お支払いへ進む」）。cookie を渡すと、その Cookie を付けて送る */
const postOrder = (items: Item[], cookie?: string, ship = shipping) =>
	exports.default.fetch(
		new Request(`${ORIGIN}/api/orders`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Origin: ORIGIN,
				'CF-Connecting-IP': newIp(),
				'Idempotency-Key': crypto.randomUUID(),
				...(cookie ? { Cookie: cookie } : {}),
			},
			body: JSON.stringify({ items, shipping: ship }),
		}),
	);

const cookieOf = (response: Response) => (response.headers.get('Set-Cookie') ?? '').split(';')[0];

/** 「お支払いへ」：セッションを作る */
const checkout = (orderId: string, cookie: string) =>
	exports.default.fetch(
		new Request(`${ORIGIN}/api/orders/${orderId}/checkout`, {
			method: 'POST',
			headers: { Origin: ORIGIN, Cookie: cookie, 'CF-Connecting-IP': newIp() },
		}),
	);

/** 支払い画面の「←」で、カートに戻った（カートの画面が呼ぶ） */
const returnFrom = (orderId: string, cookie: string | null) =>
	exports.default.fetch(
		new Request(`${ORIGIN}/api/orders/${orderId}/checkout/return`, {
			method: 'POST',
			headers: {
				Origin: ORIGIN,
				'CF-Connecting-IP': newIp(),
				...(cookie ? { Cookie: cookie } : {}),
			},
		}),
	);

/** 注文を作って「お支払いへ」を押した（在庫を押さえ、セッションを開いた） */
const startPayment = async (items: Item[]) => {
	const created = await postOrder(items);
	expect(created.status).toBe(201);
	const { orderId } = await created.json<{ orderId: string }>();
	const cookie = cookieOf(created);
	expect((await checkout(orderId, cookie)).status).toBe(200);
	const sessionId = (await sessionOf(orderId))!;
	return { orderId, cookie, sessionId, total: (await totalOf(orderId))! };
};

const sessionOf = (orderId: string) =>
	env.DB.prepare('SELECT stripe_checkout_session_id FROM orders WHERE id = ?1').bind(orderId).first<string | null>('stripe_checkout_session_id');
const statusOf = (orderId: string) => env.DB.prepare('SELECT status FROM orders WHERE id = ?1').bind(orderId).first<string>('status');
const totalOf = (orderId: string) => env.DB.prepare('SELECT total_amount FROM orders WHERE id = ?1').bind(orderId).first<number>('total_amount');
const stockOf = (productId: string) => env.DB.prepare('SELECT stock FROM inventory WHERE product_id = ?1').bind(productId).first<number>('stock');
const setStock = (productId: string, stock: number) => env.DB.prepare('UPDATE inventory SET stock = ?2 WHERE product_id = ?1').bind(productId, stock).run();
const reservations = async (orderId: string) =>
	(await env.DB.prepare('SELECT product_id, quantity, status FROM inventory_reservations WHERE order_id = ?1 ORDER BY product_id').bind(orderId).all()).results;
const closures = async (orderId: string) =>
	(await env.DB.prepare('SELECT session_id FROM checkout_session_closures WHERE order_id = ?1').bind(orderId).all()).results;
const orderCount = async () => (await env.DB.prepare('SELECT COUNT(*) AS n FROM orders').first<number>('n')) ?? 0;
const expires = (sessionId: string) => stripe.calls.filter((c) => c.method === 'POST' && c.path === `/v1/checkout/sessions/${sessionId}/expire`);
const eventResult = (eventId: string) => env.DB.prepare('SELECT result FROM stripe_events WHERE event_id = ?1').bind(eventId).first<string>('result');

/** 署名つきで webhook を送る（セッションは引数のもの。注文に記録したものとは限らない） */
const sendEvent = async (type: string, o: { orderId: string; sessionId: string; total: number }, pi: string | null) => {
	const event = {
		id: `evt_${crypto.randomUUID()}`,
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
				payment_status: 'unpaid',
				amount_total: o.total,
				currency: 'jpy',
				payment_intent: pi,
			},
		},
	};
	const payload = JSON.stringify(event);
	const signature = await Stripe.webhooks.generateTestHeaderStringAsync({
		payload,
		secret: WEBHOOK_SECRET,
		cryptoProvider: Stripe.createSubtleCryptoProvider(),
	});
	const response = await exports.default.fetch(
		new Request(`${ORIGIN}/api/stripe/webhook`, {
			method: 'POST',
			headers: { 'Stripe-Signature': signature },
			body: payload,
		}),
	);
	return { response, eventId: event.id };
};

describe('←で戻ったら閉じる（POST /api/orders/:id/checkout/return）', () => {
	it('先に D1（セッション ID を消す・閉じたセッションを記録・在庫を戻す）、そのあと expire を 1 回（expire:<セッション>）。注文は支払い待ちのまま。もう一度戻っても expire は増えない', async () => {
		await setStock('01', 5);
		const o = await startPayment([{ productId: '01', quantity: 2 }]);
		expect(await stockOf('01')).toBe(3);

		const response = await returnFrom(o.orderId, o.cookie);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ state: 'returned', expired: true });
		expect(expires(o.sessionId).map((c) => c.idempotencyKey)).toEqual([`expire:${o.sessionId}`]);
		expect(stripe.sessions.get(o.sessionId)?.status).toBe('expired');
		expect(await statusOf(o.orderId)).toBe('pending_payment');
		expect(await sessionOf(o.orderId)).toBeNull();
		expect(await closures(o.orderId)).toEqual([{ session_id: o.sessionId }]);
		expect(await stockOf('01')).toBe(5);
		expect(await reservations(o.orderId)).toEqual([{ product_id: '01', quantity: 2, status: 'released' }]);

		// もう一度戻る（画面を開き直した）
		expect(await (await returnFrom(o.orderId, o.cookie)).json()).toEqual({
			state: 'none',
		});
		expect(expires(o.sessionId)).toHaveLength(1);
		expect(await stockOf('01')).toBe(5);
	});

	it('URL の注文 ID と Cookie の注文が違う・Cookie がない：404。expire しない、D1 は変わらない', async () => {
		const mine = await startPayment([{ productId: '02', quantity: 1 }]);
		const other = await startPayment([{ productId: '02', quantity: 1 }]);
		expect((await returnFrom(mine.orderId, other.cookie)).status).toBe(404);
		expect((await returnFrom(mine.orderId, null)).status).toBe(404);
		expect(expires(mine.sessionId)).toHaveLength(0);
		expect(await sessionOf(mine.orderId)).toBe(mine.sessionId);
		expect(await reservations(mine.orderId)).toEqual([{ product_id: '02', quantity: 1, status: 'reserved' }]);
	});

	it('戻る前に別のタブで払い終わっていた：expire しない。paid なら paid、webhook がまだなら processing（どちらも完了ページへ案内）', async () => {
		const o = await startPayment([{ productId: '03', quantity: 1 }]);
		const pi = stripe.authorize(o.sessionId, o.total); // セッションは complete
		expect(await (await returnFrom(o.orderId, o.cookie)).json()).toEqual({
			state: 'processing',
		});
		expect(await sessionOf(o.orderId)).toBe(o.sessionId);
		await sendEvent('checkout.session.completed', o, pi);
		expect(await statusOf(o.orderId)).toBe('paid');
		expect(await (await returnFrom(o.orderId, o.cookie)).json()).toEqual({
			state: 'paid',
		});
		expect(expires(o.sessionId)).toHaveLength(0);
		expect(await closures(o.orderId)).toEqual([]);
	});

	it('Stripe が読めない：何もしない（unavailable）。セッション ID も予約もそのまま', async () => {
		const o = await startPayment([{ productId: '04', quantity: 1 }]);
		vi.spyOn(console, 'error').mockImplementation(() => {});
		stripe.sessions.delete(o.sessionId); // 読むと 404
		expect(await (await returnFrom(o.orderId, o.cookie)).json()).toEqual({
			state: 'unavailable',
		});
		expect(await sessionOf(o.orderId)).toBe(o.sessionId);
		expect(await reservations(o.orderId)).toEqual([{ product_id: '04', quantity: 1, status: 'reserved' }]);
	});

	it('(a) expire のすぐあとに expired の知らせが届いても、注文は expired にならない（古いセッションとして無視）。在庫も二重に戻らない', async () => {
		await setStock('05', 5);
		const o = await startPayment([{ productId: '05', quantity: 1 }]);
		await returnFrom(o.orderId, o.cookie);
		expect(await stockOf('05')).toBe(5);
		const { response, eventId } = await sendEvent('checkout.session.expired', o, null);
		expect(response.status).toBe(200);
		expect(await eventResult(eventId)).toBe('ignored:old_session');
		expect(await statusOf(o.orderId)).toBe('pending_payment');
		expect(await stockOf('05')).toBe(5);
	});

	it('(b) expire が失敗したあとに、古いセッションで支払いが完了しても cancel（二重の支払いの道）。注文は支払い待ちのまま、capture も返金もしない', async () => {
		await setStock('06', 5);
		const o = await startPayment([{ productId: '06', quantity: 1 }]);
		vi.spyOn(console, 'error').mockImplementation(() => {});
		stripe.failing.expire = { status: 429 };
		expect(await (await returnFrom(o.orderId, o.cookie)).json()).toEqual({
			state: 'returned',
			expired: false,
		});
		expect(stripe.sessions.get(o.sessionId)?.status).toBe('open');
		expect(await statusOf(o.orderId)).toBe('pending_payment');
		expect(await sessionOf(o.orderId)).toBeNull();
		expect(await stockOf('06')).toBe(5);

		// 古いタブで払われた
		const pi = stripe.authorize(o.sessionId, o.total);
		const { response, eventId } = await sendEvent('checkout.session.completed', o, pi);
		expect(response.status).toBe(200);
		expect(await eventResult(eventId)).toBe('canceled:duplicate_payment');
		expect(stripe.intents.get(pi)?.status).toBe('canceled');
		expect(stripe.calls.filter((c) => c.path === `/v1/payment_intents/${pi}/capture`)).toHaveLength(0);
		expect(stripe.calls.filter((c) => c.path === '/v1/refunds')).toHaveLength(0);
		expect(await statusOf(o.orderId)).toBe('pending_payment');
		expect(await stockOf('06')).toBe(5);
	});

	it('戻ってすぐ（同じ分のうちに）「お支払いへ」：閉じたセッションを鍵に入れるので、新しいセッションができる（閉じたものは返らない）。在庫はもう一度押さえる', async () => {
		await setStock('07', 5);
		const minute = (Math.floor(Date.now() / 60_000) + 1) * 60_000;
		vi.spyOn(Date, 'now').mockReturnValue(minute + 1_000);
		const o = await startPayment([{ productId: '07', quantity: 1 }]);
		await returnFrom(o.orderId, o.cookie);
		const again = await checkout(o.orderId, o.cookie);
		expect(again.status).toBe(200);
		const creates = stripe.calls.filter((c) => c.method === 'POST' && c.path === '/v1/checkout/sessions');
		const [first, last] = [creates.at(-2)!, creates.at(-1)!];
		expect(first.idempotencyKey).toBe(`checkout:v3:${o.orderId}:${first.body.get('expires_at')}`);
		expect(last.idempotencyKey).toBe(`checkout:v3:${o.orderId}:${o.sessionId}:${last.body.get('expires_at')}`);
		const newSession = await sessionOf(o.orderId);
		expect(newSession).not.toBe(o.sessionId);
		expect(stripe.sessions.get(newSession!)?.status).toBe('open');
		expect(await stockOf('07')).toBe(4);
	});
});

describe('支払い待ちの注文を使い回す（POST /api/orders）', () => {
	it('同じ中身・配送先でもう一度「お支払いへ」：注文は増えず、同じ注文 ID（200）。←で戻ったあとも同じ', async () => {
		const o = await startPayment([{ productId: '08', quantity: 2 }]);
		const before = await orderCount();
		const again = await postOrder([{ productId: '08', quantity: 2 }], o.cookie);
		expect(again.status).toBe(200);
		expect((await again.json<{ orderId: string }>()).orderId).toBe(o.orderId);
		await returnFrom(o.orderId, o.cookie);
		const afterReturn = await postOrder([{ productId: '08', quantity: 2 }], o.cookie);
		expect(afterReturn.status).toBe(200);
		expect((await afterReturn.json<{ orderId: string }>()).orderId).toBe(o.orderId);
		expect(await orderCount()).toBe(before);
		expect(await statusOf(o.orderId)).toBe('pending_payment');
	});

	it('中身を変えて「お支払いへ」：古い注文は expired・在庫は戻り・古いセッションは expire（先に D1）。新しい注文ができる', async () => {
		await setStock('09', 5);
		const o = await startPayment([{ productId: '09', quantity: 2 }]);
		expect(await stockOf('09')).toBe(3);
		const changed = await postOrder([{ productId: '09', quantity: 1 }], o.cookie);
		expect(changed.status).toBe(201);
		const { orderId: newId } = await changed.json<{ orderId: string }>();
		expect(newId).not.toBe(o.orderId);
		expect(await statusOf(o.orderId)).toBe('expired');
		expect(await stockOf('09')).toBe(5);
		expect(await reservations(o.orderId)).toEqual([{ product_id: '09', quantity: 2, status: 'released' }]);
		expect(expires(o.sessionId).map((c) => c.idempotencyKey)).toEqual([`expire:${o.sessionId}`]);
		expect(cookieOf(changed)).not.toBe(o.cookie);
	});

	it('配送先を変えた・PII を消した注文：新しい注文を作る（古い注文は expired）', async () => {
		const o = await startPayment([{ productId: '01', quantity: 1 }]);
		const moved = await postOrder([{ productId: '01', quantity: 1 }], o.cookie, { ...shipping, address: '千代田2' });
		expect(moved.status).toBe(201);
		expect(await statusOf(o.orderId)).toBe('expired');

		const p = await startPayment([{ productId: '01', quantity: 1 }]);
		await env.DB.batch([
			env.DB.prepare('DELETE FROM order_shipping WHERE order_id = ?1').bind(p.orderId),
			env.DB.prepare('UPDATE orders SET pii_deleted_at = ?2 WHERE id = ?1').bind(p.orderId, nowSec()),
		]);
		expect((await postOrder([{ productId: '01', quantity: 1 }], p.cookie)).status).toBe(201);
		expect(await statusOf(p.orderId)).toBe('expired');
	});

	it('古い注文のセッションがもう complete：新しい注文は作らず、409 already_paid と古い注文 ID（完了ページへ案内）', async () => {
		const o = await startPayment([{ productId: '02', quantity: 1 }]);
		stripe.authorize(o.sessionId, o.total);
		const before = await orderCount();
		for (const items of [[{ productId: '02', quantity: 1 }], [{ productId: '03', quantity: 1 }]]) {
			const response = await postOrder(items, o.cookie);
			expect(response.status).toBe(409);
			expect(await response.json()).toEqual({
				error: 'already_paid',
				orderId: o.orderId,
			});
		}
		expect(await orderCount()).toBe(before);
		expect(await statusOf(o.orderId)).toBe('pending_payment');
		expect(expires(o.sessionId)).toHaveLength(0);
	});

	it('Cookie の注文が paid・expired：今までどおり新しい注文を作る（Stripe を呼ばない）', async () => {
		const o = await startPayment([{ productId: '04', quantity: 1 }]);
		await env.DB.prepare("UPDATE orders SET status = 'paid' WHERE id = ?1").bind(o.orderId).run();
		const calls = stripe.calls.length;
		expect((await postOrder([{ productId: '04', quantity: 1 }], o.cookie)).status).toBe(201);
		expect(stripe.calls.length).toBe(calls);
	});

	it('中身を変えたあとに古いセッションで払われた（expire が失敗した）：古い注文は expired なので cancel（order_closed）', async () => {
		const o = await startPayment([{ productId: '05', quantity: 1 }]);
		vi.spyOn(console, 'error').mockImplementation(() => {});
		stripe.failing.expire = { status: 429 };
		expect((await postOrder([{ productId: '05', quantity: 2 }], o.cookie)).status).toBe(201);
		stripe.failing.expire = null;
		const pi = stripe.authorize(o.sessionId, o.total);
		const { eventId } = await sendEvent('checkout.session.completed', o, pi);
		expect(await eventResult(eventId)).toBe('canceled:order_closed');
		expect(stripe.intents.get(pi)?.status).toBe('canceled');
	});
});
