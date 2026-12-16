/**
 * 支払い待ちの注文の使い回し（POST /api/orders の中で呼ぶ Service。PR #32）。
 * Cookie の注文が支払い待ちのとき：
 * - そのセッションがもう払い終わっている（complete）→ 新しい注文は作らず、完了ページへ案内する（409 already_paid）
 * - 中身（商品・数）・配送先・合計が同じ → その注文を使う（新しい注文を作らない）
 * - 違う → 古い注文を閉じてから（1 回の batch で expired にして在庫を戻す → そのあとでセッションを expire）、新しい注文を作る
 *   書く順番は ←で戻ったときと同じ（先に D1）。expire が失敗しても、古いセッションで払われた分は、注文が expired なので取り消される
 * Stripe が読めないときは、新しい注文を作らずに 502（払い終わったかが分からないまま閉じないため）
 */
import Stripe from 'stripe';
import { expireIdempotencyKey } from '../src/lib/checkout-session';
import type { ParsedOrder } from '../src/lib/order-request';
import { sameOrderContents } from '../src/lib/order-reuse';
import { closeReplacedOrderStatements } from './checkout-return-store';
import { json } from './http';
import { createStripe } from './stripe';

/** 使い回しの結果。reuse：この注文を使う。respond：この返事を返す。create：新しく作る */
export type ReuseDecision = { kind: 'reuse'; orderId: string } | { kind: 'respond'; response: Response } | { kind: 'create' };

/** Stripe につながらなかったときに画面に出す文（注文を送れなかったときと同じ扱い） */
const UNAVAILABLE = {
	error: 'payment_unavailable',
	message: 'お支払いの状態を確かめられませんでした。時間をおいてもう一度お試しください',
};

type SavedOrder = {
	status: string;
	total_amount: number;
	stripe_checkout_session_id: string | null;
	pii_deleted_at: number | null;
};
type SavedShipping = {
	name: string;
	postal_code: string;
	prefecture: string;
	city: string;
	address_line: string;
	tel: string;
};

export const decideOrderReuse = async (env: Env, cookieOrderId: string | null, parsed: ParsedOrder, now: number): Promise<ReuseDecision> => {
	if (!cookieOrderId) return { kind: 'create' };
	const [orderResult, itemsResult, shippingResult] = await env.DB.batch([
		env.DB.prepare('SELECT status, total_amount, stripe_checkout_session_id, pii_deleted_at FROM orders WHERE id = ?1').bind(cookieOrderId),
		env.DB.prepare('SELECT product_id, quantity FROM order_items WHERE order_id = ?1').bind(cookieOrderId),
		env.DB.prepare('SELECT name, postal_code, prefecture, city, address_line, tel FROM order_shipping WHERE order_id = ?1').bind(cookieOrderId),
	]);
	const order = (orderResult.results as SavedOrder[])[0];
	if (!order || order.status !== 'pending_payment') return { kind: 'create' };

	// 1. セッションがあれば、払い終わっていないかを先に確かめる
	const sessionId = order.stripe_checkout_session_id;
	let sessionStatus: string | null = null;
	const stripe = sessionId ? createStripe(env.STRIPE_SECRET_KEY) : null;
	if (stripe && sessionId) {
		try {
			sessionStatus = (await stripe.checkout.sessions.retrieve(sessionId)).status;
		} catch (error) {
			if (!(error instanceof Stripe.errors.StripeError)) throw error;
			console.error(
				JSON.stringify({
					event: 'order_reuse_unavailable',
					orderId: cookieOrderId,
					code: error.code ?? error.type,
				}),
			);
			return { kind: 'respond', response: json(UNAVAILABLE, 502) };
		}
		if (sessionStatus === 'complete') {
			console.log(
				JSON.stringify({
					event: 'order_reuse_already_paid',
					orderId: cookieOrderId,
				}),
			);
			return {
				kind: 'respond',
				response: json({ error: 'already_paid', orderId: cookieOrderId }, 409),
			};
		}
	}

	// 2. 中身・配送先・合計が同じなら使う
	const shipping = order.pii_deleted_at === null ? (shippingResult.results as SavedShipping[])[0] : undefined;
	const same = sameOrderContents(
		{
			items: (itemsResult.results as { product_id: string; quantity: number }[]).map((i) => ({ productId: i.product_id, quantity: i.quantity })),
			shipping: shipping
				? {
						name: shipping.name,
						postalCode: shipping.postal_code,
						prefecture: shipping.prefecture,
						city: shipping.city,
						address: shipping.address_line,
						tel: shipping.tel,
					}
				: null,
			total: order.total_amount,
		},
		{
			items: parsed.lines,
			shipping: parsed.shipping,
			total: parsed.amounts.total,
		},
	);
	if (same) {
		console.log(JSON.stringify({ event: 'order_reused', orderId: cookieOrderId }));
		return { kind: 'reuse', orderId: cookieOrderId };
	}

	// 3. 違う：先に D1 で古い注文を閉じ（expired・在庫を戻す）、そのあとでセッションを expire する
	await env.DB.batch(closeReplacedOrderStatements(env.DB, cookieOrderId, sessionId, now));
	console.log(JSON.stringify({ event: 'order_replaced', orderId: cookieOrderId }));
	if (stripe && sessionId && sessionStatus === 'open') {
		try {
			await stripe.checkout.sessions.expire(sessionId, {}, { idempotencyKey: expireIdempotencyKey(sessionId) });
		} catch (error) {
			if (!(error instanceof Stripe.errors.StripeError)) throw error;
			// 古い注文はもう expired。古いセッションで払われても、webhook が取り消す（order_closed）
			console.error(
				JSON.stringify({
					event: 'order_replace_expire_failed',
					orderId: cookieOrderId,
					code: error.code ?? error.type,
				}),
			);
		}
	}
	return { kind: 'create' };
};
