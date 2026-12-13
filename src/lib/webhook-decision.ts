/**
 * Stripe の webhook のイベントで、注文をどうするかを決める（D1 にも Stripe にも触らない純粋な関数）。
 * - paid にできるのは、署名を確かめた webhook だけ（この関数は worker/webhook.ts からだけ呼ぶ）
 * - 注文ID（metadata.order_id と client_reference_id が同じ値）と、注文に記録したセッションID の両方が合うときだけ状態を変える
 * - 状態を変えるのは pending_payment のときだけ（paid のあとの expired などは無視する）
 * - 金額（amount_total）と通貨が D1 の注文の合計（税込・送料込み）と同じときだけ paid にする
 */

export const HANDLED_EVENT_TYPES = [
	'checkout.session.completed',
	'checkout.session.async_payment_succeeded',
	'checkout.session.async_payment_failed',
	'checkout.session.expired',
] as const;

/** イベントから読む値（セッションの一部） */
export type SessionEventSummary = {
	type: string;
	sessionId: string;
	/** metadata.order_id と client_reference_id が同じ値のときだけ入る。違う・ないときは null */
	orderId: string | null;
	/** metadata.environment（セッションを作った環境）。ないときは null */
	environment: string | null;
	paymentStatus: string | null;
	amountTotal: number | null;
	currency: string | null;
	paymentIntentId: string | null;
};

export type OrderForWebhook = { status: string; totalAmount: number; sessionId: string | null };

export type WebhookAction =
	/** paymentIntentId：在庫が足りず押さえ直せなかったときの返金に使う */
	| { kind: 'paid'; paymentIntentId: string | null }
	| { kind: 'expired' }
	/** 記録したセッションではない支払い（すでに paid の注文への二重の支払いなど）。返金する */
	| { kind: 'refund'; paymentIntentId: string }
	/** 金額か通貨が注文と違う。paid にしない */
	| { kind: 'amount_mismatch' }
	| { kind: 'ignore'; reason: string };

/** Stripe の Checkout Session から、決めるのに要る値だけを取り出す（メールアドレスなどは読まない） */
export const summarizeSession = (
	type: string,
	session: {
		id: string;
		metadata?: Record<string, string> | null;
		client_reference_id?: string | null;
		payment_status?: string | null;
		amount_total?: number | null;
		currency?: string | null;
		payment_intent?: string | { id: string } | null;
	},
): SessionEventSummary => {
	const fromMetadata = session.metadata?.order_id ?? null;
	const fromReference = session.client_reference_id ?? null;
	const pi = session.payment_intent;
	return {
		type,
		sessionId: session.id,
		orderId: fromMetadata !== null && fromMetadata === fromReference ? fromMetadata : null,
		environment: session.metadata?.environment ?? null,
		paymentStatus: session.payment_status ?? null,
		amountTotal: session.amount_total ?? null,
		currency: session.currency ?? null,
		paymentIntentId: typeof pi === 'string' ? pi : (pi?.id ?? null),
	};
};

/**
 * 自分の環境のイベントか。プレビューと本番は同じ Stripe のサンドボックスを使うので、プレビューで払った知らせが本番にも届く。
 * metadata.environment が自分の ENVIRONMENT と違う（ない場合も含む）イベントは、注文を探す前に無視する
 */
export const isOwnEnvironment = (event: Pick<SessionEventSummary, 'environment'>, ownEnvironment: string): boolean =>
	event.environment !== null && event.environment === ownEnvironment;

const isPaidEvent = (e: SessionEventSummary): boolean =>
	(e.type === 'checkout.session.completed' && e.paymentStatus === 'paid') || e.type === 'checkout.session.async_payment_succeeded';

const isFailedEvent = (e: SessionEventSummary): boolean =>
	e.type === 'checkout.session.async_payment_failed' || e.type === 'checkout.session.expired';

export const decideWebhookAction = (event: SessionEventSummary, order: OrderForWebhook | null): WebhookAction => {
	if (!(HANDLED_EVENT_TYPES as readonly string[]).includes(event.type)) return { kind: 'ignore', reason: 'unhandled_type' };
	if (event.orderId === null) return { kind: 'ignore', reason: 'no_order_id' };
	// 知らない注文は返金しない（記録して 200）。ほかの環境の注文や、消えた注文を、まちがって返金しないため
	if (order === null) return { kind: 'ignore', reason: 'order_not_found' };
	const sameSession = order.sessionId === event.sessionId;

	if (isPaidEvent(event)) {
		if (!sameSession) {
			// 記録していないセッションでお金を受け取った（二重の支払い・古い画面での支払い）。注文の状態は変えずに返金する
			return event.paymentIntentId ? { kind: 'refund', paymentIntentId: event.paymentIntentId } : { kind: 'ignore', reason: 'no_payment_intent' };
		}
		if (order.status !== 'pending_payment') return { kind: 'ignore', reason: `already_${order.status}` };
		if (event.amountTotal !== order.totalAmount || event.currency !== 'jpy') return { kind: 'amount_mismatch' };
		return { kind: 'paid', paymentIntentId: event.paymentIntentId };
	}
	if (event.type === 'checkout.session.completed') return { kind: 'ignore', reason: 'unpaid' };

	if (isFailedEvent(event)) {
		if (!sameSession) return { kind: 'ignore', reason: 'old_session' };
		if (order.status !== 'pending_payment') return { kind: 'ignore', reason: `already_${order.status}` };
		return { kind: 'expired' };
	}
	return { kind: 'ignore', reason: 'unhandled_type' };
};
