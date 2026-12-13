/**
 * 2 段決済（PR #31）の処理（Service）。webhook（worker/webhook.ts）と cron（worker/index.ts の scheduled）から呼ぶ。
 *
 * 流れ（requires_capture のとき）：
 *   1. 1 回の batch で「capture_pending と記録 ＋ 予約を sold にする（戻していたら押さえ直す）」
 *      - 在庫が足りなければ CHECK 違反で batch 全体が戻る → 取り消し（cancel）へ
 *   2. capture（Idempotency-Key：capture:<pi>）
 *   3. 1 回の batch で「注文を paid ＋ 記録を paid に」
 * 取り消し：cancel_pending:<理由> と記録 → cancel（cancel:<pi>）→ 1 回の batch で「注文を expired ＋ 記録を canceled:<理由> ＋ 在庫を戻す」
 *
 * - 判断の元は、呼ぶ側が Stripe から読み直した PaymentIntent（src/lib/payment-decision.ts）。payment_status は見ない
 * - capture・cancel が一時的に失敗したら例外を投げる（webhook は 500 を返し、Stripe のやり直しで続きから進める）
 * - Stripe は同じ Idempotency-Key に 1 回目の答えを 24 時間返し続ける（500 も）。二重の請求は「先に読み直して、succeeded なら capture しない」で防ぐ
 * - ログに出すのは注文ID・イベントID・やったこと・エラーの種類だけ
 */
import Stripe from 'stripe';
import { isStockShortageError } from '../src/lib/inventory';
import {
	CAPTURE_PENDING,
	CANCEL_PENDING_PREFIX,
	cancelIdempotencyKey,
	canceledResult,
	cancellationReasonFor,
	captureIdempotencyKey,
	decidePaymentAction,
	pendingCancelReason,
	type CancelReason,
	type PaymentContext,
	type PaymentIntentView,
	SETTLE_MAX_STRIPE_CALLS,
	viewPaymentIntent,
} from '../src/lib/payment-decision';
import { canceledEventOrder, capturePendingGuard, markSoldStatement, releaseStatements, reserveStatements } from './inventory';
import {
	cancelPendingStatement,
	capturePendingStatement,
	finishEventStatement,
	markOrderExpiredStatement,
	markOrderPaidStatement,
	recordAfterOrderChangeStatement,
	recordStatement,
	findStaleAuthorizations,
	type EventKey,
	type StaleAuthorization,
} from './payment-store';
import { errorKind } from './http';

/** 注文を読んでから書くまでに、ほかの処理が状態を変えていた（何も変えていない。やり直しで決め直す） */
export class PaymentStateChangedError extends Error {
	override name = 'PaymentStateChangedError';
}

/** まだ決まっていない支払い（processing）。やり直しを待つ */
export class PaymentNotSettledError extends Error {
	override name = 'PaymentNotSettledError';
}

export type SettleInput = EventKey &
	PaymentContext & {
		/** 読み直した PaymentIntent */
		pi: PaymentIntentView;
		/** この記録の今の result（まだなければ null） */
		existing: string | null;
	};

/** 'legacy'：もう確定している（2 段にする前のセッション）。呼ぶ側が今までの道（paid・返金）で扱う */
export type SettleResult = string | 'legacy';

/** capture の引数（戻り値を SDK の型にしておき、型にない引数を型の検査で見つける。全額を capture するので何も渡さない） */
export const captureParams = (): Stripe.PaymentIntentCaptureParams => ({});

/** cancel の引数 */
export const cancelParams = (reason: CancelReason): Stripe.PaymentIntentCancelParams => ({ cancellation_reason: cancellationReasonFor(reason) });

const finishPaid = async (db: D1Database, input: SettleInput): Promise<string> => {
	const [, finished] = await db.batch([markOrderPaidStatement(db, input.orderId, input.sessionId), finishEventStatement(db, input.eventId, CAPTURE_PENDING, 'paid', true)]);
	if (finished.meta.changes === 1) return 'paid';
	// お金は確定したが、注文が支払い待ちでなかった（ふつうは起きない）。人が見る
	await db.batch([finishEventStatement(db, input.eventId, CAPTURE_PENDING, 'captured:order_not_pending', false)]);
	console.error(JSON.stringify({ event: 'payment_captured_order_not_pending', orderId: input.orderId, eventId: input.eventId }));
	return 'captured:order_not_pending';
};

/** 在庫を sold にしてから capture し、注文を paid にする */
const capture = async (db: D1Database, stripe: Stripe, input: SettleInput, now: number): Promise<string> => {
	if (input.existing !== CAPTURE_PENDING) {
		const guard = capturePendingGuard(input.eventId);
		let recorded: D1Result;
		try {
			[recorded] = await db.batch([
				capturePendingStatement(db, input, input.sessionId, now),
				...reserveStatements(db, input.orderId, 'sold', now, guard),
				markSoldStatement(db, input.orderId, now, guard),
			]);
		} catch (error) {
			// 在庫を確定できない（batch 全体が戻っている）。お金を取る前なので取り消す
			if (isStockShortageError(error)) return cancel(db, stripe, { ...input }, 'out_of_stock', true, now);
			throw error;
		}
		if (recorded.meta.changes !== 1) throw new PaymentStateChangedError();
	}
	await stripe.paymentIntents.capture(input.pi.id, captureParams(), { idempotencyKey: captureIdempotencyKey(input.pi.id) });
	return finishPaid(db, input);
};

/** 取り消す。expireOrder なら注文を expired にして、押さえた在庫（sold も）を戻す */
const cancel = async (db: D1Database, stripe: Stripe, input: SettleInput, reason: CancelReason, expireOrder: boolean, now: number): Promise<string> => {
	const pending = `${CANCEL_PENDING_PREFIX}${reason}`;
	if (input.existing !== pending) {
		const [recorded] = await db.batch([cancelPendingStatement(db, input, reason, input.sessionId, expireOrder, now)]);
		if (recorded.meta.changes !== 1) throw new PaymentStateChangedError();
	}
	// cancel できるのは requires_capture のときだけ。もう取り消されていれば呼ばない
	if (input.pi.status === 'requires_capture') {
		await stripe.paymentIntents.cancel(input.pi.id, cancelParams(reason), { idempotencyKey: cancelIdempotencyKey(input.pi.id) });
	}
	const result = canceledResult(reason);
	if (!expireOrder) {
		await db.batch([finishEventStatement(db, input.eventId, pending, result, false)]);
		return result;
	}
	const [, finished] = await db.batch([
		markOrderExpiredStatement(db, input.orderId, input.sessionId),
		finishEventStatement(db, input.eventId, pending, result, true),
		...releaseStatements(db, canceledEventOrder(input.eventId), now, true),
	]);
	if (finished.meta.changes !== 1) throw new PaymentStateChangedError();
	return result;
};

/** もう取り消されている支払い（cron・7 日の期限）。注文が支払い待ちで同じセッションなら expired にして在庫を戻す */
const alreadyCanceled = async (db: D1Database, input: SettleInput, now: number): Promise<string> => {
	const pendingOrder = input.order.status === 'pending_payment' && input.order.sessionId === input.sessionId;
	if (!pendingOrder) {
		await db.batch([recordStatement(db, input, 'ignored:payment_intent_canceled', now)]);
		return 'ignored:payment_intent_canceled';
	}
	const [, recorded] = await db.batch([
		markOrderExpiredStatement(db, input.orderId, input.sessionId),
		recordAfterOrderChangeStatement(db, input, 'canceled:payment_intent', now),
		...releaseStatements(db, canceledEventOrder(input.eventId), now, true),
	]);
	if (recorded.meta.changes !== 1) throw new PaymentStateChangedError();
	return 'canceled:payment_intent';
};

/**
 * 支払いを進める。書いたこと（stripe_events.result）を返す。
 * 'legacy' のときは何も書いていない（呼ぶ側が今までの道で扱う）
 */
export const settlePayment = async (db: D1Database, stripe: Stripe, input: SettleInput, now: number): Promise<SettleResult> => {
	// 続きから：取り消すと決めていた
	const pendingReason = pendingCancelReason(input.existing);
	if (pendingReason !== null) {
		if (input.pi.status === 'requires_capture' || input.pi.status === 'canceled') {
			return cancel(db, stripe, input, pendingReason, pendingReason === 'out_of_stock' || pendingReason === 'amount_mismatch', now);
		}
		// 取り消すと決めたのに確定している（ふつうは起きない）。人が見る
		console.error(JSON.stringify({ event: 'payment_cancel_pending_unexpected', orderId: input.orderId, eventId: input.eventId, status: input.pi.status }));
		throw new PaymentNotSettledError();
	}
	// 続きから：在庫は sold にしてある
	if (input.existing === CAPTURE_PENDING) {
		if (input.pi.status === 'requires_capture') return capture(db, stripe, input, now);
		if (input.pi.status === 'succeeded') return finishPaid(db, input); // capture のあとで止まっていた。もう一度 capture しない
		if (input.pi.status === 'canceled') return alreadyCanceledAfterSold(db, input, now);
	}

	const action = decidePaymentAction(input, input.pi);
	switch (action.kind) {
		case 'capture':
			return capture(db, stripe, input, now);
		case 'cancel':
			return cancel(db, stripe, input, action.reason, action.expireOrder, now);
		case 'succeeded':
			return 'legacy';
		case 'canceled':
			return alreadyCanceled(db, input, now);
		case 'retry':
			throw new PaymentNotSettledError();
		case 'ignore':
			await db.batch([recordStatement(db, input, `ignored:${action.reason}`, now)]);
			return `ignored:${action.reason}`;
	}
};

/** sold にしたあと capture できないまま取り消された（7 日の期限など）。注文を expired にして sold も戻す */
const alreadyCanceledAfterSold = async (db: D1Database, input: SettleInput, now: number): Promise<string> => {
	const [, finished] = await db.batch([
		markOrderExpiredStatement(db, input.orderId, input.sessionId),
		finishEventStatement(db, input.eventId, CAPTURE_PENDING, 'canceled:payment_intent', true),
		...releaseStatements(db, canceledEventOrder(input.eventId), now, true),
	]);
	if (finished.meta.changes !== 1) throw new PaymentStateChangedError();
	return 'canceled:payment_intent';
};

/** 掃除（cron）の結果（ログに件数だけ出す） */
export type SettleSummary = { checked: number; settled: number; skipped: number; failed: number; stripeCalls: number };

/**
 * 取り残しの掃除（cron）：completed を受け取ってから 1 時間以上たち、注文が支払い待ちのままの支払いを進める。
 * - 対象は D1 から探す（Stripe の一覧の API は使わない）。1 回で 20 件まで、Stripe を呼ぶのは 40 回まで
 * - 1 件につき、セッションを PaymentIntent ごと読み直す（1 回）＋ capture か cancel（1 回）
 * - requires_capture：在庫を sold にできれば capture、できなければ cancel。canceled（7 日の期限など）：注文を expired にする
 * - それ以外（確定済みなのに注文が支払い待ち・processing など）は飛ばしてログに出す（人が見る）
 * - 1 件が失敗しても、ほかは続ける
 */
export const settleStaleAuthorizations = async (
	db: D1Database,
	stripe: Stripe,
	now: number,
	maxStripeCalls: number = SETTLE_MAX_STRIPE_CALLS,
): Promise<SettleSummary> => {
	const summary: SettleSummary = { checked: 0, settled: 0, skipped: 0, failed: 0, stripeCalls: 0 };
	const order = (row: StaleAuthorization) => db.prepare('SELECT status, total_amount FROM orders WHERE id = ?1').bind(row.order_id).first<{ status: string; total_amount: number }>();
	for (const row of await findStaleAuthorizations(db, now)) {
		// 1 件に最大 2 回呼ぶ。残りが足りなければ次の cron にまわす
		if (summary.stripeCalls + 2 > maxStripeCalls) break;
		summary.checked += 1;
		try {
			summary.stripeCalls += 1;
			const session = await stripe.checkout.sessions.retrieve(row.session_id, { expand: ['payment_intent'] });
			const raw = session.payment_intent;
			const current = await order(row);
			if (raw === null || typeof raw === 'string' || current === null) {
				summary.skipped += 1;
				console.error(JSON.stringify({ event: 'payment_settle_skipped', orderId: row.order_id, eventId: row.event_id, kind: 'no_payment_intent' }));
				continue;
			}
			const pi = viewPaymentIntent(raw);
			// 進めるのは、押さえたまま（requires_capture）・取り消し済み（canceled）・capture のあとで止まったもの（capture_pending で succeeded）
			const actionable = pi.status === 'requires_capture' || pi.status === 'canceled' || (pi.status === 'succeeded' && row.result === CAPTURE_PENDING);
			if (actionable) {
				if (pi.status === 'requires_capture') summary.stripeCalls += 1;
				const result = await settlePayment(
					db,
					stripe,
					{
						eventId: row.event_id,
						type: row.type,
						orderId: row.order_id,
						sessionId: row.session_id,
						sessionAmountTotal: session.amount_total,
						sessionCurrency: session.currency,
						order: { status: current.status, totalAmount: current.total_amount, sessionId: row.session_id },
						pi,
						existing: row.result,
					},
					now,
				);
				if (result === 'legacy') {
					summary.skipped += 1;
					console.error(JSON.stringify({ event: 'payment_settle_skipped', orderId: row.order_id, eventId: row.event_id, kind: `pi_${pi.status}` }));
				} else {
					summary.settled += 1;
					console.log(JSON.stringify({ event: 'payment_settled', orderId: row.order_id, eventId: row.event_id, result }));
				}
			} else {
				summary.skipped += 1;
				console.error(JSON.stringify({ event: 'payment_settle_skipped', orderId: row.order_id, eventId: row.event_id, kind: `pi_${pi.status}` }));
			}
		} catch (error) {
			summary.failed += 1;
			const kind = error instanceof Stripe.errors.StripeError ? (error.code ?? error.type) : errorKind(error);
			console.error(JSON.stringify({ event: 'payment_settle_failed', orderId: row.order_id, eventId: row.event_id, kind }));
		}
	}
	return summary;
};
