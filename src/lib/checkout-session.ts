/**
 * Stripe Checkout のセッションに渡す中身を、D1 の注文から組み立てる（Stripe の SDK には触らない純粋な関数）。
 * - 金額は D1 の orders・order_items の値だけを使う（ブラウザから送られた金額・数量は使わない）
 * - 金額はすべて税込の円（整数）。消費税は注文ごとに 1 回切り捨て済みなので、Stripe の自動の税計算は使わない
 * - 氏名・住所・電話番号は渡さない（Stripe に個人情報を残さない。7 日で消す決まりを守るため）
 */

import type Stripe from 'stripe';

/** セッションの期限。Stripe は「作成から 30 分以上」を求めるため、30 分ちょうどにせず 1 分の余裕を持たせる */
export const CHECKOUT_SESSION_MIN_SECONDS = 30 * 60;
const CHECKOUT_SESSION_MARGIN_SECONDS = 60;
/** 期限までこれより短いセッションは使い回さない（支払いの途中で切れないように） */
export const CHECKOUT_SESSION_REUSE_MARGIN_SECONDS = 5 * 60;

export const CHECKOUT_CURRENCY = 'jpy' as const;
export const SHIPPING_DISPLAY_NAME = '送料';

export type CheckoutOrder = { id: string; subtotal: number; shipping: number; total: number };
export type CheckoutItem = { productName: string; unitPrice: number; quantity: number; lineAmount: number };

export type CheckoutLineItem = {
	price_data: { currency: typeof CHECKOUT_CURRENCY; unit_amount: number; product_data: { name: string } };
	quantity: number;
};
export type CheckoutShippingOption = {
	shipping_rate_data: { type: 'fixed_amount'; fixed_amount: { amount: number; currency: typeof CHECKOUT_CURRENCY }; display_name: string };
};

export type CheckoutLines =
	| { ok: true; lineItems: CheckoutLineItem[]; shippingOptions: CheckoutShippingOption[] | undefined; total: number }
	/** 明細と送料の合計が orders の合計と合わない（1 円でも違えばセッションを作らない） */
	| { ok: false };

const isYen = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;

/** line_items と送料を組み立て、合計が orders.total_amount と一致するかを確かめる */
export const buildCheckoutLines = (order: CheckoutOrder, items: readonly CheckoutItem[]): CheckoutLines => {
	if (items.length === 0 || !isYen(order.shipping) || !isYen(order.total)) return { ok: false };
	let sum = 0;
	const lineItems: CheckoutLineItem[] = [];
	for (const item of items) {
		if (!isYen(item.unitPrice) || item.unitPrice === 0 || !Number.isSafeInteger(item.quantity) || item.quantity < 1) return { ok: false };
		if (item.unitPrice * item.quantity !== item.lineAmount) return { ok: false };
		sum += item.lineAmount;
		lineItems.push({
			price_data: { currency: CHECKOUT_CURRENCY, unit_amount: item.unitPrice, product_data: { name: item.productName } },
			quantity: item.quantity,
		});
	}
	if (sum !== order.subtotal || sum + order.shipping !== order.total) return { ok: false };
	const shippingOptions =
		order.shipping > 0
			? [{ shipping_rate_data: { type: 'fixed_amount' as const, fixed_amount: { amount: order.shipping, currency: CHECKOUT_CURRENCY }, display_name: SHIPPING_DISPLAY_NAME } }]
			: undefined;
	return { ok: true, lineItems, shippingOptions, total: sum + order.shipping };
};

/**
 * セッションの期限（UNIX 秒）。今から 31 分を超え 32 分以内の、分の区切り。
 * 分の区切りにそろえるのは、同じ分に 2 回届いた要求を同じ中身にするため
 * （Stripe の Idempotency-Key は、同じキーで中身が違うとエラーになる）
 */
export const checkoutExpiresAt = (nowSeconds: number): number =>
	(Math.floor(nowSeconds / 60) + 1) * 60 + CHECKOUT_SESSION_MIN_SECONDS + CHECKOUT_SESSION_MARGIN_SECONDS;

/** 保存してあるセッションを使い回せるか（期限まで 5 分以上あるか） */
export const isReusableSession = (sessionId: string | null, expiresAt: number | null, nowSeconds: number): sessionId is string =>
	sessionId !== null && expiresAt !== null && expiresAt - nowSeconds >= CHECKOUT_SESSION_REUSE_MARGIN_SECONDS;

/**
 * Stripe の Idempotency-Key。Stripe はキーを 24 時間覚えていて、同じキーで中身が違うと idempotency_error になる。
 * そのため、中身で変わる値（期限 expires_at。分の区切り）をキーに入れ、中身が変われば別のキーにする。
 * - 初めて作るとき：checkout:v2:<注文ID>:<expires_at>
 * - 作り直すとき：checkout:v2:<注文ID>:<前のセッションID>:<expires_at>
 * 同じ分のうちの二度押しは、中身もキーも同じなので、Stripe が同じセッションを返す。
 * v2：2 段決済（PR #31）で送る引数（payment_intent_data）が増えたので、前の版のキー（checkout:<注文ID>:…）と分ける。
 * v3：戻り先（cancel_url）をカート（/cart/?canceled=<注文ID>）に変えた（PR #32）。
 * 送る引数を変えるときは、この印を上げる。
 * 前のセッション ID は、注文に記録したもの。←で戻って消したあとは、閉じたセッション（checkout_session_closures）の最後のもの
 */
export const CHECKOUT_IDEMPOTENCY_VERSION = 'v3';

export const checkoutIdempotencyKey = (orderId: string, previousSessionId: string | null, expiresAt: number): string =>
	previousSessionId === null
		? `checkout:${CHECKOUT_IDEMPOTENCY_VERSION}:${orderId}:${expiresAt}`
		: `checkout:${CHECKOUT_IDEMPOTENCY_VERSION}:${orderId}:${previousSessionId}:${expiresAt}`;

/**
 * Stripe に渡すセッションの中身（mode・言語・明細・送料・戻り先・期限・2 段決済）。
 * 戻り値の型を Stripe の型にしておく（オブジェクトをそのまま返すので、Stripe の型にない引数は型の検査で見つかる）
 */
export const checkoutSessionParams = (
	order: CheckoutOrder,
	lines: Extract<CheckoutLines, { ok: true }>,
	origin: string,
	/** checkoutExpiresAt で作った期限（Idempotency-Key と同じ値を使う） */
	expiresAt: number,
	/**
	 * どの環境（env.ENVIRONMENT：production・preview）の注文か。プレビューと本番は同じ Stripe のサンドボックスを使うので、
	 * webhook はこの値で自分の環境のイベントだけを扱う。Worker ごとに決まった値なので、Idempotency-Key の単位（送る引数がすべて同じ）は変わらない
	 */
	environment: string,
): Stripe.Checkout.SessionCreateParams => ({
	mode: 'payment' as const,
	allowed_payment_method_types: ['card'],
	locale: 'ja' as const,
	line_items: lines.lineItems,
	...(lines.shippingOptions ? { shipping_options: lines.shippingOptions } : {}),
	client_reference_id: order.id,
	metadata: { order_id: order.id, environment },
	expires_at: expiresAt,
	// 2 段決済（PR #31）：カードは押さえる（オーソリ）だけにし、在庫を sold にできてから webhook が capture する。
	// PaymentIntent にも注文ID と環境を付ける（戻すときに、Stripe の検索で requires_capture の支払いを環境ごとに出すため）
	payment_intent_data: { capture_method: 'manual', metadata: { order_id: order.id, environment } },
	// 戻り先には注文ID を付ける（ページは GET /api/orders/:id で状態を見る。Cookie の注文でなければ 404）
	success_url: `${origin}/checkout/complete/?id=${encodeURIComponent(order.id)}&session_id={CHECKOUT_SESSION_ID}`,
	// ←で戻ったら、カートがセッションを閉じる（POST /api/orders/:id/checkout/return。worker/checkout-return.ts）
	cancel_url: `${origin}/cart/?canceled=${encodeURIComponent(order.id)}`,
});

/** セッションを閉じる（expire）の Idempotency-Key（1 つのセッションは 1 回だけ閉じる） */
export const expireIdempotencyKey = (sessionId: string): string => `expire:${sessionId}`;
