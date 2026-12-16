/**
 * ←で戻ったとき（POST /api/orders/:id/checkout/return。PR #32）。Stripe の支払い画面の「←」は cancel_url（/cart/?canceled=<注文ID>）に戻り、
 * カートの画面がこれを呼ぶ。開いたままのセッションを閉じ、押さえた在庫を戻す（古いタブで払われて、二重に請求されないように）。
 *
 * - Cookie の注文ID と URL の注文ID が同じときだけ。違えば 404 で何もしない
 * - 書く順番：先に D1 を 1 回の batch で書き（注文のセッション ID を消す・閉じたセッションを記録する・在庫を戻す）、そのあとで Stripe の expire。
 *   expire が失敗しても、注文は支払い待ちのまま。古いセッションで払われた分は、webhook が二重の支払いとして取り消す（2 段決済の道。変えていない）
 * - セッションがもう open でない（別のタブで払い終わった・期限切れ）ときは何もしない。払い終わっていれば、完了ページへの案内を返す
 * - Stripe が読めないときは何もしない（払い終わったかが分からないまま閉じると、本物の支払いを取り消してしまうため）。在庫は期限か cron で戻る
 * - 返事は 200 の { state }。画面はどれでもカートを出す（エラーの画面で行き止まりにしない）
 * - ログに出すのは注文ID とエラーの種類だけ
 */
import Stripe from 'stripe';
import { expireIdempotencyKey } from '../src/lib/checkout-session';
import { ORDER_COOKIE_NAME, readCookie, verifyOrderCookieValue } from '../src/lib/order-cookie';
import { clientIp, isSameOrigin, json, notFound } from './http';
import { closeReturnedSessionStatements } from './checkout-return-store';
import { createStripe } from './stripe';

/**
 * - returned：セッションを閉じた（expired：Stripe の expire まで済んだか）
 * - paid：払い終わっている（注文が paid）。processing：払い終わったが、まだ確定していない（webhook を待っている）。どちらも完了ページへ案内する
 * - none：閉じるものがない（もう閉じた・セッションがない・期限切れ・注文が支払い待ちでない）
 * - unavailable：Stripe が読めなかった（何もしていない）
 */
export type ReturnState = 'returned' | 'paid' | 'processing' | 'none' | 'unavailable';

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

type OrderRow = { status: string; stripe_checkout_session_id: string | null };

const readOrder = (db: D1Database, orderId: string) =>
	db.prepare('SELECT status, stripe_checkout_session_id FROM orders WHERE id = ?1').bind(orderId).first<OrderRow>();

const reply = (state: ReturnState, extra: Record<string, unknown> = {}) => json({ state, ...extra });

export const returnFromCheckout = async (request: Request, env: Env, orderId: string): Promise<Response> => {
	// 1. 同じサイトからだけ（POST /api/orders と同じ）
	if (!isSameOrigin(request)) return json({ error: 'forbidden' }, 403);
	const { success } = await env.ORDER_LIMITER.limit({
		key: `return:${clientIp(request)}`,
	});
	if (!success) return json({ error: 'rate_limited' }, 429, { 'Retry-After': '60' });

	// 2. Cookie の注文ID と同じときだけ。それ以外はすべて同じ 404（何もしない）
	const now = nowSeconds();
	const cookieOrderId = await verifyOrderCookieValue(env.ORDER_COOKIE_SECRET, readCookie(request.headers.get('Cookie'), ORDER_COOKIE_NAME), now);
	if (!cookieOrderId || cookieOrderId !== orderId) return notFound();
	const order = await readOrder(env.DB, orderId);
	if (!order) return notFound();

	if (order.status === 'paid') return reply('paid');
	const sessionId = order.stripe_checkout_session_id;
	if (order.status !== 'pending_payment' || sessionId === null) return reply('none');

	// 3. セッションの今の状態を読む（open のときだけ閉じる）
	const stripe = createStripe(env.STRIPE_SECRET_KEY);
	let session: Stripe.Checkout.Session;
	try {
		session = await stripe.checkout.sessions.retrieve(sessionId);
	} catch (error) {
		if (!(error instanceof Stripe.errors.StripeError)) throw error;
		console.error(
			JSON.stringify({
				event: 'checkout_return_unavailable',
				orderId,
				code: error.code ?? error.type,
			}),
		);
		return reply('unavailable');
	}
	if (session.status === 'complete') {
		// 別のタブで払い終わっていた。注文を読み直す（webhook が先に届いていれば paid）
		const latest = await readOrder(env.DB, orderId);
		return reply(latest?.status === 'paid' ? 'paid' : 'processing');
	}
	if (session.status !== 'open') return reply('none'); // 期限切れ（expired の知らせが注文と在庫を戻す）

	// 4. 先に D1（1 回の batch）：注文のセッション ID を消し、閉じたセッションを記録し、押さえた在庫を戻す
	const [cleared] = await env.DB.batch(closeReturnedSessionStatements(env.DB, orderId, sessionId, now));
	if (cleared.meta.changes !== 1) {
		// 読んでから書くまでに、ほかの処理が注文を変えた（もう一度「お支払いへ」を押した・webhook が届いた）。閉じない
		const latest = await readOrder(env.DB, orderId);
		return reply(latest?.status === 'paid' ? 'paid' : 'none');
	}
	console.log(JSON.stringify({ event: 'checkout_returned', orderId }));

	// 5. そのあとで Stripe の expire。失敗しても D1 は戻さない（古いセッションで払われた分は、二重の支払いとして取り消される）
	try {
		await stripe.checkout.sessions.expire(sessionId, {}, { idempotencyKey: expireIdempotencyKey(sessionId) });
		return reply('returned', { expired: true });
	} catch (error) {
		if (!(error instanceof Stripe.errors.StripeError)) throw error;
		console.error(
			JSON.stringify({
				event: 'checkout_return_expire_failed',
				orderId,
				code: error.code ?? error.type,
			}),
		);
		return reply('returned', { expired: false });
	}
};
