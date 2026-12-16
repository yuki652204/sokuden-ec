/**
 * 支払いの開始（POST /api/orders/:id/checkout）。Stripe Checkout（Stripe がホストする支払い画面）のセッションを作り、その URL を返す。
 * - 金額は D1 の orders・order_items だけから組み立てる（src/lib/checkout-session.ts）
 * - 氏名・住所・電話番号は Stripe に送らない
 * - 注文の状態は変えない（支払いの確定は webhook：worker/webhook.ts）
 * - Stripe のセッションを作る前に、在庫を押さえる（1 回の DB.batch。足りなければ CHECK 違反で全部戻り、409）。
 *   セッションを作れなかったら、押さえた在庫を戻す（worker/inventory.ts）
 * - ログに出すのは注文ID と、Stripe のエラーの code だけ
 */
import Stripe from 'stripe';
import { ORDER_COOKIE_NAME, readCookie, verifyOrderCookieValue } from '../src/lib/order-cookie';
import { buildCheckoutLines, checkoutExpiresAt, checkoutIdempotencyKey, checkoutSessionParams, expireIdempotencyKey, isReusableSession } from '../src/lib/checkout-session';
import { OUT_OF_STOCK_MESSAGE, isStockShortageError } from '../src/lib/inventory';
import { clientIp, errorKind, isSameOrigin, json, notFound } from './http';
import { findShortages, orderPendingGuard, releaseStatements, reserveStatements, singleOrder } from './inventory';
import { lastClosedSessionId } from './checkout-return-store';
import { createStripe } from './stripe';

/** Stripe につながらなかったとき・断られたときに画面に出す文 */
export const CHECKOUT_UNAVAILABLE_MESSAGE = 'お支払いの画面を開けませんでした。時間をおいてもう一度お試しください';

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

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

/**
 * 保存しようとしたら、ほかの要求が先にセッションを保存していたとき（分の境目をまたいだ二度押しなど）。
 * いま作ったセッションは閉じ、保存されている方の URL を返す（古い画面と新しい画面の両方で払えないように）。
 * 同じ分の二度押しで Stripe が同じセッションを返したときは、閉じずにそのまま返す
 */
const useSavedSession = async (env: Env, stripe: Stripe, orderId: string, created: Stripe.Checkout.Session): Promise<Response> => {
	const row = await env.DB.prepare('SELECT status, stripe_checkout_session_id FROM orders WHERE id = ?1')
		.bind(orderId)
		.first<{ status: string; stripe_checkout_session_id: string | null }>();
	const savedId = row?.stripe_checkout_session_id ?? null;
	if (savedId === created.id && created.url) return json({ url: created.url });

	await stripe.checkout.sessions.expire(created.id, {}, { idempotencyKey: expireIdempotencyKey(created.id) });
	console.log(JSON.stringify({ event: 'checkout_session_duplicate_expired', orderId }));
	if (!row || row.status !== 'pending_payment') return conflict();
	if (savedId) {
		const saved = await stripe.checkout.sessions.retrieve(savedId);
		if (saved.status === 'complete') return conflict();
		if (saved.status === 'open' && saved.url) return json({ url: saved.url });
	}
	// 保存されている方も使えない（切れている）。押し直してもらう
	return json({ error: 'payment_unavailable', message: CHECKOUT_UNAVAILABLE_MESSAGE }, 502);
};

/**
 * 在庫を押さえる（1 回の batch）。押さえられたら null、在庫が足りなければ 409 の返事。
 * CHECK 違反ではない D1 のエラーは投げる（409 にしない。index.ts が 500 にする）
 */
const reserveStock = async (env: Env, orderId: string, now: number): Promise<Response | null> => {
	try {
		await env.DB.batch(reserveStatements(env.DB, orderId, 'reserved', now, orderPendingGuard(orderId)));
		return null;
	} catch (error) {
		if (!isStockShortageError(error)) throw error;
		// batch 全体が戻っている。どの商品が足りないかは、読み直して返す（この数で在庫は決めない）
		const items = await findShortages(env.DB, orderId);
		console.log(JSON.stringify({ event: 'checkout_out_of_stock', orderId }));
		return json({ error: 'out_of_stock', message: OUT_OF_STOCK_MESSAGE, items }, 409);
	}
};

/** 押さえた在庫を戻す（セッションを作れなかったとき）。戻せなくても、元の返事は変えない（取り残しは cron が戻す） */
const releaseStock = async (env: Env, orderId: string): Promise<void> => {
	try {
		await env.DB.batch(releaseStatements(env.DB, singleOrder(orderId), nowSeconds()));
		console.log(JSON.stringify({ event: 'checkout_stock_released', orderId }));
	} catch (error) {
		console.error(JSON.stringify({ event: 'checkout_stock_release_failed', orderId, kind: errorKind(error) }));
	}
};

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

	// 8. 在庫を押さえる（同じ注文の 2 回目は何もしない）。足りなければ 409
	const shortage = await reserveStock(env, orderId, now);
	if (shortage) return shortage;

	try {
		const response = await openSession(request, env, stripe, orderId, order, checkoutOrder, lines, now);
		// セッションを開けなかった（Stripe の失敗）。押さえた在庫を戻す。409（もう払われている・注文が支払い待ちでない）は戻さない（webhook が決める）
		if (response.status === 502) await releaseStock(env, orderId);
		return response;
	} catch (error) {
		await releaseStock(env, orderId);
		throw error;
	}
};

/** Stripe のセッションを開く（今あるセッションを使うか、作る）。在庫は変えない */
const openSession = async (
	request: Request,
	env: Env,
	stripe: Stripe,
	orderId: string,
	order: CheckoutOrderRow,
	checkoutOrder: { id: string; subtotal: number; shipping: number; total: number },
	lines: Extract<ReturnType<typeof buildCheckoutLines>, { ok: true }>,
	now: number,
): Promise<Response> => {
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
			if (previous.status === 'open') await stripe.checkout.sessions.expire(previousId, {}, { idempotencyKey: expireIdempotencyKey(previousId) });
		}

		// 7. 新しく作る。同じ分のうちの二度押しは、中身も Idempotency-Key も同じなので Stripe が同じセッションを返す。
		// ←で戻ってセッション ID を消した注文は、閉じたセッションの最後のものを鍵に入れる（同じ分に押し直しても、閉じたセッションと同じ鍵にしない）
		const keyPreviousId = previousId ?? (await lastClosedSessionId(env.DB, orderId));
		const expiresAt = checkoutExpiresAt(now);
		const params = checkoutSessionParams(checkoutOrder, lines, new URL(request.url).origin, expiresAt, env.ENVIRONMENT);
		const session = await stripe.checkout.sessions.create(params, { idempotencyKey: checkoutIdempotencyKey(orderId, keyPreviousId, expiresAt) });
		if (!session.url) throw new Error('checkout_session_without_url');

		// 9. 保存は、保存してあるセッションID が、この要求が読んだ値と同じとき（初めてなら NULL のとき）だけ（IS は NULL どうしも同じとみなす）
		const saved = await env.DB.prepare(
			"UPDATE orders SET stripe_checkout_session_id = ?2, stripe_checkout_expires_at = ?3 WHERE id = ?1 AND status = 'pending_payment' AND stripe_checkout_session_id IS ?4",
		)
			.bind(orderId, session.id, session.expires_at, previousId)
			.run();
		if (saved.meta.changes === 0) return useSavedSession(env, stripe, orderId, session);
		console.log(JSON.stringify({ event: 'checkout_session_created', orderId }));
		return json({ url: session.url });
	} catch (error) {
		// 同じキーで中身が違う（ふつうは起きない。キーの作り方がまちがっているときに出る）
		if (error instanceof Stripe.errors.StripeIdempotencyError) {
			console.error(JSON.stringify({ event: 'checkout_idempotency_error', orderId }));
			return json({ error: 'payment_unavailable', message: CHECKOUT_UNAVAILABLE_MESSAGE }, 502);
		}
		if (error instanceof Stripe.errors.StripeError) {
			console.error(JSON.stringify({ event: 'stripe_error', orderId, code: error.code ?? error.type }));
			return json({ error: 'payment_unavailable', message: CHECKOUT_UNAVAILABLE_MESSAGE }, 502);
		}
		throw error;
	}
};
