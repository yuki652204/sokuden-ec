/**
 * 2 段決済（PR #31）：Stripe から読み直した PaymentIntent で、支払いをどうするかを決める（D1 にも Stripe にも触らない純粋な関数）。
 *
 * - 判断の元は、署名を確かめた知らせ（webhook）か cron が見つけた注文と、Stripe から読み直した PaymentIntent の
 *   status・amount_capturable・currency。Checkout の payment_status には頼らない
 *   （manual capture のセッションの checkout.session.completed は、払ったあとでも payment_status が unpaid。サンドボックスで確かめた）
 * - cancel できるのは requires_capture のときだけ（Checkout の PaymentIntent は、それ以外の状態では直接 cancel できない）
 * - succeeded（2 段にする前に作ったセッション）は、今までの道（paid・在庫切れの返金・二重の支払いの返金）に渡す
 */

/** 読み直した PaymentIntent の、決めるのに要る値だけ */
export type PaymentIntentView = {
	id: string;
	status: string;
	amount: number;
	amountCapturable: number;
	currency: string;
};

/** 支払いの元になったセッションと、その注文 */
export type PaymentContext = {
	sessionId: string;
	/** セッションの amount_total と currency（読めなければ null） */
	sessionAmountTotal: number | null;
	sessionCurrency: string | null;
	order: { status: string; totalAmount: number; sessionId: string | null };
};

/** cancel の理由（stripe_events の result に canceled:<理由> として残す。金額が違うときは amount_mismatch と残す） */
export type CancelReason = 'out_of_stock' | 'amount_mismatch' | 'duplicate_payment' | 'order_closed';

export type PaymentAction =
	/** 在庫を sold にしてから capture し、注文を paid にする */
	| { kind: 'capture' }
	/** cancel する。expireOrder：注文を expired にして、押さえた在庫を戻す */
	| { kind: 'cancel'; reason: CancelReason; expireOrder: boolean }
	/** もう確定している（2 段にする前のセッション、または capture のあとで止まった）。今までの道か、paid にするだけ */
	| { kind: 'succeeded' }
	/** もう取り消されている（cron・7 日の期限・前の回の cancel）。注文を expired にして、押さえた在庫を戻す */
	| { kind: 'canceled' }
	/** まだ決まっていない（processing）。500 を返し、Stripe のやり直しを待つ */
	| { kind: 'retry' }
	/** 何もしない（記録だけ） */
	| { kind: 'ignore'; reason: string };

/** Stripe の PaymentIntent から、決めるのに要る値だけを取り出す */
export const viewPaymentIntent = (pi: { id: string; status: string; amount: number; amount_capturable: number; currency: string }): PaymentIntentView => ({
	id: pi.id,
	status: pi.status,
	amount: pi.amount,
	amountCapturable: pi.amount_capturable,
	currency: pi.currency,
});

/** 押さえた額・通貨・セッションの額が、D1 の注文の合計（税込・送料込み）と同じか */
export const amountMatches = (ctx: PaymentContext, pi: PaymentIntentView): boolean =>
	pi.currency === 'jpy' &&
	pi.amountCapturable === ctx.order.totalAmount &&
	ctx.sessionCurrency === 'jpy' &&
	ctx.sessionAmountTotal === ctx.order.totalAmount;

export const decidePaymentAction = (ctx: PaymentContext, pi: PaymentIntentView): PaymentAction => {
	switch (pi.status) {
		case 'requires_capture': {
			const sameSession = ctx.order.sessionId === ctx.sessionId;
			// すでに paid の注文・記録していないセッションへの支払い：二重の支払い。注文は変えずに取り消す
			if (ctx.order.status === 'paid' || !sameSession) return { kind: 'cancel', reason: 'duplicate_payment', expireOrder: false };
			// 支払い待ちでない（expired など）注文への支払い：注文は変えずに取り消す
			if (ctx.order.status !== 'pending_payment') return { kind: 'cancel', reason: 'order_closed', expireOrder: false };
			// 額か通貨が違う：お金を取る前なので、取り消すのが安全な側。注文は expired にする
			if (!amountMatches(ctx, pi)) return { kind: 'cancel', reason: 'amount_mismatch', expireOrder: true };
			return { kind: 'capture' };
		}
		case 'succeeded':
			return { kind: 'succeeded' };
		case 'canceled':
			return { kind: 'canceled' };
		case 'processing':
			return { kind: 'retry' };
		default:
			// requires_payment_method・requires_action など。カードの completed のあとには来ないはず（cron で見直す）
			return { kind: 'ignore', reason: 'unexpected_pi_status' };
	}
};

/** cancel の Stripe の理由（cancellation_reason）。二重の支払いは duplicate、ほかは abandoned（在庫切れ・額の違いに合う値がないため） */
export const cancellationReasonFor = (reason: CancelReason): 'duplicate' | 'abandoned' => (reason === 'duplicate_payment' ? 'duplicate' : 'abandoned');

/** cancel の記録（stripe_events.result） */
export const canceledResult = (reason: CancelReason): string => (reason === 'amount_mismatch' ? 'amount_mismatch' : `canceled:${reason}`);

/** capture・cancel の Idempotency-Key（1 つの支払いは 1 回だけ） */
export const captureIdempotencyKey = (paymentIntentId: string): string => `capture:${paymentIntentId}`;
export const cancelIdempotencyKey = (paymentIntentId: string): string => `cancel:${paymentIntentId}`;

/** 続きから進める記録（webhook のやり直し・cron が、ここから再開する） */
export const CAPTURE_PENDING = 'capture_pending';
export const CANCEL_PENDING_PREFIX = 'cancel_pending:';
export const isPendingResult = (result: string | null): boolean => result === CAPTURE_PENDING || (result?.startsWith(CANCEL_PENDING_PREFIX) ?? false);
/** cancel_pending:<理由> の理由（なければ null） */
export const pendingCancelReason = (result: string | null): CancelReason | null => {
	if (!result?.startsWith(CANCEL_PENDING_PREFIX)) return null;
	const reason = result.slice(CANCEL_PENDING_PREFIX.length);
	return reason === 'out_of_stock' || reason === 'amount_mismatch' || reason === 'duplicate_payment' || reason === 'order_closed' ? reason : null;
};

/**
 * cron が見直す記録：続きから進める記録と、2 段にしたあとで前のコード（ロールバック中）や想定外の状態が残した記録。
 * これらは、上書きして進めてよい
 */
export const RESUMABLE_RESULTS = [CAPTURE_PENDING, 'ignored:unpaid', 'ignored:unexpected_pi_status'] as const;
export const isResumableResult = (result: string | null): boolean => isPendingResult(result) || (RESUMABLE_RESULTS as readonly string[]).includes(result ?? '');

/** 取り残しの掃除：requires_capture のままこれだけたったら、cron が capture か cancel する */
export const STALE_AUTHORIZATION_SECONDS = 60 * 60;
/** 1 回の cron で見る注文の数と、Stripe を呼ぶ回数の上限 */
export const SETTLE_MAX_ORDERS = 20;
export const SETTLE_MAX_STRIPE_CALLS = 40;
