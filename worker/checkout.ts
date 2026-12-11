/**
 * 支払いの開始（POST /api/orders/:id/checkout）。Stripe Checkout（Stripe がホストする支払い画面）のセッションを作り、その URL を返す。
 * - 金額は D1 の orders・order_items だけから組み立てる（src/lib/checkout-session.ts）
 * - 氏名・住所・電話番号は Stripe に送らない
 * - 注文の状態は変えない（支払いの確定は webhook で、次の PR で作る）
 * - ログに出すのは注文ID と、Stripe のエラーの code だけ
 */
import Stripe from 'stripe';
import { ORDER_COOKIE_NAME, readCookie, verifyOrderCookieValue } from '../src/lib/order-cookie';
import { buildCheckoutLines, checkoutIdempotencyKey, checkoutSessionParams, isReusableSession } from '../src/lib/checkout-session';
import { clientIp, isSameOrigin, json, notFound } from './http';

/** Stripe の API の版（stripe パッケージ 23.3.0 の版。パッケージを上げるときに一緒に見直す） */
export const STRIPE_API_VERSION = '2026-11-18.endive';

/** Stripe につながらなかったとき・断られたときに画面に出す文 */
export const CHECKOUT_UNAVAILABLE_MESSAGE = 'お支払いの画面を開けませんでした。時間をおいてもう一度お試しください';

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

/** Workers では fetch で Stripe につなぐ。fetch は呼ぶたびに探す（テストで差し替えられるように） */
const createStripe = (secretKey: string): Stripe =>
	new Stripe(secretKey, {
		apiVersion: STRIPE_API_VERSION,
		httpClient: Stripe.createFetchHttpClient((input, init) => fetch(input, init)),
	});

type CheckoutOrderRow = {
	status: string;
	subtotal_amount: number;
	shipping_fee: number;
	total_amount: number;
	stripe_checkout_session_id: string | null;
	stripe_checkout_expires_at: number | null;
};
type CheckoutItemRow = { product_name: string; unit_price: number; quantity: number; line_amount: number };

const conflict = (): Response => json({ error: 'not_pending_payment' }, 409);

export const createCheckout = async (request: Request, env: Env, orderId: string): Promise<Response> => {
	// 1. 同じサイトからだけ受け付ける（POST /api/orders と同じ）
	if (!isSameOrigin(request)) return json({ error: 'forbidden' }, 403);

	// 2. 回数制限（注文の保存と同じバインディング。キーを分けて数える）
	const { success } = await env.ORDER_LIMITER.limit({ key: `checkout:${clientIp(request)}` });
	if (!success) return json({ error: 'rate_limited' }, 429, { 'Retry-After': '60' });

	// 3. Cookie の注文ID と同じときだけ。それ以外はすべて同じ 404
	const now = nowSeconds();
	const cookieOrderId = await verifyOrderCookieValue(env.ORDER_COOKIE_SECRET, readCookie(request.headers.get('Cookie'), ORDER_COOKIE_NAME), now);
	if (!cookieOrderId || cookieOrderId !== orderId) return notFound();

	const [orderResult, itemsResult] = await env.DB.batch([
		env.DB.prepare(
			'SELECT status, subtotal_amount, shipping_fee, total_amount, stripe_checkout_session_id, stripe_checkout_expires_at FROM orders WHERE id = ?1',
		).bind(orderId),
		env.DB.prepare('SELECT product_name, unit_price, quantity, line_amount FROM order_items WHERE order_id = ?1 ORDER BY line_no').bind(orderId),
	]);
	const order = (orderResult.results as CheckoutOrderRow[])[0];
	if (!order) return notFound();

	// 4. 支払い待ちの注文だけ
	if (order.status !== 'pending_payment') return conflict();

	// 5. 金額を D1 の注文から組み立てる。合計が 1 円でも違えば作らない
	const checkoutOrder = { id: orderId, subtotal: order.subtotal_amount, shipping: order.shipping_fee, total: order.total_amount };
	const lines = buildCheckoutLines(
		checkoutOrder,
		(itemsResult.results as CheckoutItemRow[]).map((item) => ({
			productName: item.product_name,
			unitPrice: item.unit_price,
			quantity: item.quantity,
			lineAmount: item.line_amount,
		})),
	);
	if (!lines.ok) {
		console.error(JSON.stringify({ event: 'checkout_total_mismatch', orderId }));
		return json({ error: 'internal' }, 500);
	}

	if (!env.STRIPE_SECRET_KEY) {
		console.error(JSON.stringify({ event: 'checkout_failed', orderId, code: 'stripe_secret_key_missing' }));
		return json({ error: 'payment_unavailable', message: CHECKOUT_UNAVAILABLE_MESSAGE }, 502);
	}
	const stripe = createStripe(env.STRIPE_SECRET_KEY);

	try {
		const previousId = order.stripe_checkout_session_id;
		if (previousId) {
			const previous = await stripe.checkout.sessions.retrieve(previousId);
			// 支払いが済んでいる（webhook がまだ届いていない）ときは、新しく作らない
			if (previous.status === 'complete') return conflict();
			// 6. 期限まで 5 分以上ある開いたセッションは、そのまま返す（二度押し・戻ったとき）
			if (previous.status === 'open' && previous.url && isReusableSession(previousId, order.stripe_checkout_expires_at, now)) {
				return json({ url: previous.url });
			}
			// 期限が近いセッションは閉じてから作り直す（古い画面と新しい画面の両方で払えないように）
			if (previous.status === 'open') await stripe.checkout.sessions.expire(previousId);
		}

		// 7. 新しく作る（同時に 2 回届いても、Idempotency-Key で 1 つにまとまる）
		const params = checkoutSessionParams(checkoutOrder, lines, new URL(request.url).origin, now);
		const session = await stripe.checkout.sessions.create(params, { idempotencyKey: checkoutIdempotencyKey(orderId, previousId) });
		if (!session.url) throw new Error('checkout_session_without_url');

		await env.DB.prepare(
			"UPDATE orders SET stripe_checkout_session_id = ?2, stripe_checkout_expires_at = ?3 WHERE id = ?1 AND status = 'pending_payment'",
		)
			.bind(orderId, session.id, session.expires_at)
			.run();
		console.log(JSON.stringify({ event: 'checkout_session_created', orderId }));
		return json({ url: session.url });
	} catch (error) {
		if (error instanceof Stripe.errors.StripeError) {
			console.error(JSON.stringify({ event: 'stripe_error', orderId, code: error.code ?? error.type }));
			return json({ error: 'payment_unavailable', message: CHECKOUT_UNAVAILABLE_MESSAGE }, 502);
		}
		throw error;
	}
};
