/**
 * Stripe の webhook（POST /api/stripe/webhook）。支払いの確定（paid）・期限切れ（expired）・二重の支払いの返金を行う。
 * - 守りは署名だけ（相手は Stripe なので、Origin の検査と Cookie は使わない）。署名が違えば 400 で、D1 には何も書かない
 * - 本文は生のまま読む（JSON にしてから戻すと署名が合わなくなる）
 * - 同じイベントは 1 回だけ：処理したイベントID を stripe_events に入れる。状態の変更と同じ DB.batch() で入れる
 * - D1・Stripe が失敗したときは 500（Stripe があとでやり直す）
 * - 在庫（worker/inventory.ts）：paid は押さえた分を sold にする。押さえていない（戻したあと・予約がない）ときは押さえ直し、
 *   押さえられなければ二重の支払いと同じ道で返金する。expired・async_payment_failed は押さえた分を戻す。どれも状態の変更と同じ batch
 * - 2 段決済（PR #31）：completed・async_payment_succeeded では、payment_status は見ずに PaymentIntent を Stripe から読み直し、
 *   worker/payment.ts で capture・cancel する。確定済み（succeeded：2 段にする前のセッション）のときだけ、今までの道（paid・返金）を通る。
 *   capture_pending・cancel_pending:* と記録したイベントは、やり直しで続きから進める
 * - ログに出すのは注文ID・イベントID・やったこと・エラーの種類だけ（氏名・住所・電話番号・メールアドレスは出さない）
 */
import Stripe from 'stripe';
import { decideWebhookAction, isOwnEnvironment, summarizeSession, type OrderForWebhook, type WebhookAction } from '../src/lib/webhook-decision';
import { isStockShortageError } from '../src/lib/inventory';
import { errorKind, json, readBodyLimited } from './http';
import { expiredEventOrder, markSoldStatement, paidEventGuard, releaseStatements, reserveStatements } from './inventory';
import { isPendingResult, viewPaymentIntent } from '../src/lib/payment-decision';
import { PaymentNotSettledError, PaymentStateChangedError, settlePayment } from './payment';
import { readEventResult } from './payment-store';
import { createStripe } from './stripe';

/** 本文の上限。Checkout Session のイベントは数 KB〜数十 KB（明細は入らない）。余裕を見て 256KB */
export const WEBHOOK_BODY_MAX_BYTES = 256 * 1024;

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

const log = (event: string, fields: { orderId?: string | null; eventId?: string; result?: string; kind?: string }) =>
	console.log(JSON.stringify({ event, ...fields }));

/** 返金の引数（戻り値を SDK の型にしておき、型にない引数を型の検査で見つける） */
export const duplicateRefundParams = (paymentIntentId: string, orderId: string, sessionId: string): Stripe.RefundCreateParams => ({
	payment_intent: paymentIntentId,
	reason: 'duplicate',
	metadata: { order_id: orderId, checkout_session_id: sessionId },
});

/** 在庫が足りず押さえ直せなかった支払いの返金の引数（reason は付けない：Stripe の reason に「在庫切れ」がないため。理由は metadata に入れる） */
export const outOfStockRefundParams = (paymentIntentId: string, orderId: string, sessionId: string): Stripe.RefundCreateParams => ({
	payment_intent: paymentIntentId,
	metadata: { order_id: orderId, checkout_session_id: sessionId, reason: 'out_of_stock' },
});

/** 返金の Idempotency-Key（1 つの支払いは 1 回だけ返金する） */
export const refundIdempotencyKey = (paymentIntentId: string): string => `refund:${paymentIntentId}`;

/** 注文を読んでから書くまでに、ほかの処理が状態を変えていた */
class StateChangedError extends Error {
	override name = 'StateChangedError';
}

type OrderRow = { status: string; total_amount: number; stripe_checkout_session_id: string | null };

const insertEvent = (db: D1Database, eventId: string, type: string, orderId: string | null, result: string, now: number) =>
	db.prepare('INSERT INTO stripe_events (event_id, type, order_id, result, received_at) VALUES (?1, ?2, ?3, ?4, ?5)').bind(eventId, type, orderId, result, now);

/** 2 段決済で PaymentIntent を読み直すイベント（お金を受け取ったかもしれない知らせ） */
const PAYMENT_EVENT_TYPES: readonly string[] = ['checkout.session.completed', 'checkout.session.async_payment_succeeded'];

/**
 * 返金して記録する（二重の支払い・在庫が足りず押さえ直せなかった支払い）。1 つの支払いは 1 回だけ（refunds の記録と Idempotency-Key）。
 * 在庫切れのときの記録は refunded:out_of_stock（refunds.reason は out_of_stock）
 */
const refund = async (
	env: Env,
	event: Stripe.Event,
	orderId: string | null,
	sessionId: string,
	paymentIntentId: string,
	reason: 'duplicate_payment' | 'out_of_stock',
	now: number,
): Promise<string> => {
	const db = env.DB;
	const record = (result: string) => insertEvent(db, event.id, event.type, orderId, result, now);
	const already = await db.prepare('SELECT refund_id FROM refunds WHERE payment_intent_id = ?1').bind(paymentIntentId).first('refund_id');
	if (already !== null) {
		await db.batch([record('already_refunded')]);
		return 'already_refunded';
	}
	const stripe = createStripe(env.STRIPE_SECRET_KEY);
	const params = reason === 'duplicate_payment' ? duplicateRefundParams(paymentIntentId, orderId ?? '', sessionId) : outOfStockRefundParams(paymentIntentId, orderId ?? '', sessionId);
	const created = await stripe.refunds.create(params, { idempotencyKey: refundIdempotencyKey(paymentIntentId) });
	const result = reason === 'duplicate_payment' ? 'refunded' : 'refunded:out_of_stock';
	await db.batch([
		record(result),
		db
			.prepare(
				'INSERT INTO refunds (refund_id, order_id, checkout_session_id, payment_intent_id, amount, currency, reason, event_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)',
			)
			.bind(created.id, orderId, sessionId, paymentIntentId, created.amount, created.currency, reason, event.id, now),
	]);
	return result;
};

/** 決めたことを D1 に書く（必要なら Stripe で返金する）。書いたことを返す */
const apply = async (env: Env, event: Stripe.Event, orderId: string | null, sessionId: string, action: WebhookAction, now: number): Promise<string> => {
	const db = env.DB;
	const record = (result: string) => insertEvent(db, event.id, event.type, orderId, result, now);

	switch (action.kind) {
		case 'paid':
		case 'expired': {
			const status = action.kind;
			const id = orderId ?? '';
			// 在庫の文は、この batch でイベントを記録できたときだけ動く（条件を SQL で確かめる）
			const stock =
				status === 'paid'
					? [...reserveStatements(db, id, 'sold', now, paidEventGuard(event.id)), markSoldStatement(db, id, now, paidEventGuard(event.id))]
					: releaseStatements(db, expiredEventOrder(event.id), now);
			// 状態の変更が 1 行だったときだけイベントを記録する（changes() は同じ batch の直前の文の行数）
			let inserted: D1Result;
			try {
				[, inserted] = await db.batch([
					db
						.prepare("UPDATE orders SET status = ?2 WHERE id = ?1 AND status = 'pending_payment' AND stripe_checkout_session_id = ?3")
						.bind(orderId, status, sessionId),
					db
						.prepare('INSERT INTO stripe_events (event_id, type, order_id, result, received_at) SELECT ?1, ?2, ?3, ?4, ?5 WHERE changes() = 1')
						.bind(event.id, event.type, orderId, status, now),
					...stock,
				]);
			} catch (error) {
				// 戻したあと（released）や予約がない注文に paid が届き、在庫が足りず押さえ直せなかった（batch 全体が戻っている：注文は paid にならない）。
				// 二重の支払いと同じ道で返金する
				if (action.kind === 'paid' && isStockShortageError(error)) {
					if (action.paymentIntentId) return refund(env, event, orderId, sessionId, action.paymentIntentId, 'out_of_stock', now);
					// 支払いID がない（ふつうは起きない）。返金できないので記録だけして 200（やり直しても変わらない）
					await db.batch([record('ignored:out_of_stock_no_payment_intent')]);
					return 'ignored:out_of_stock_no_payment_intent';
				}
				throw error;
			}
			// 読んでから書くまでに、ほかの処理が注文を変えていた（条件つきなので何も変わっていない）。
			// 記録せずに 500 を返し、Stripe にやり直してもらう（やり直しでは今の注文の状態で決め直す。もう paid なら返金の道を通る）
			if (inserted.meta.changes !== 1) throw new StateChangedError();
			return status;
		}
		case 'refund':
			return refund(env, event, orderId, sessionId, action.paymentIntentId, 'duplicate_payment', now);
		case 'amount_mismatch':
			await db.batch([record('amount_mismatch')]);
			return 'amount_mismatch';
		case 'ignore':
			await db.batch([record(`ignored:${action.reason}`)]);
			return `ignored:${action.reason}`;
	}
};

/**
 * お金を受け取ったかもしれない知らせ（completed・async_payment_succeeded）。PaymentIntent を Stripe から読み直して決める。
 * 確定済み（succeeded）は今までの道（apply）へ。payment_status は見ない（succeeded なら払われている）
 */
const settleFromEvent = async (
	env: Env,
	event: Stripe.Event,
	summary: ReturnType<typeof summarizeSession>,
	orderId: string,
	order: OrderForWebhook,
	existing: string | null,
): Promise<string> => {
	const now = nowSeconds();
	if (summary.paymentIntentId === null) {
		await env.DB.batch([insertEvent(env.DB, event.id, event.type, orderId, 'ignored:no_payment_intent', now)]);
		return 'ignored:no_payment_intent';
	}
	const stripe = createStripe(env.STRIPE_SECRET_KEY);
	const pi = viewPaymentIntent(await stripe.paymentIntents.retrieve(summary.paymentIntentId));
	const result = await settlePayment(
		env.DB,
		stripe,
		{
			eventId: event.id,
			type: event.type,
			orderId,
			sessionId: summary.sessionId,
			sessionAmountTotal: summary.amountTotal,
			sessionCurrency: summary.currency,
			order: { status: order.status, totalAmount: order.totalAmount, sessionId: order.sessionId },
			pi,
			existing,
		},
		now,
	);
	if (result !== 'legacy') return result;
	return apply(env, event, orderId, summary.sessionId, decideWebhookAction({ ...summary, paymentStatus: 'paid', paymentIntentId: pi.id }, order), now);
};

export const handleStripeWebhook = async (request: Request, env: Env): Promise<Response> => {
	const signature = request.headers.get('Stripe-Signature');
	if (!signature) return json({ error: 'invalid_signature' }, 400);
	if (!env.STRIPE_WEBHOOK_SECRET) {
		// 秘密の値がない（設定のまちがい）。署名を確かめられないので 500 にし、Stripe にやり直してもらう
		// （200 にすると本物の支払いの知らせが消える。500 なら、秘密の値を入れたあとのやり直しで追いつく）。値・長さ・頭の文字はログに出さない
		console.error(JSON.stringify({ event: 'webhook_secret_missing', message: 'STRIPE_WEBHOOK_SECRET が設定されていない' }));
		return json({ error: 'internal' }, 500);
	}

	const declared = Number(request.headers.get('Content-Length') ?? '0');
	if (declared > WEBHOOK_BODY_MAX_BYTES) return json({ error: 'payload_too_large' }, 413);
	const bytes = await readBodyLimited(request, WEBHOOK_BODY_MAX_BYTES);
	if (!bytes) return json({ error: 'payload_too_large' }, 413);
	// request.text() と同じ読み方（UTF-8）。上限を守るために、先にバイトで読む
	const payload = new TextDecoder().decode(bytes);

	let event: Stripe.Event;
	try {
		event = await Stripe.webhooks.constructEventAsync(payload, signature, env.STRIPE_WEBHOOK_SECRET, undefined, Stripe.createSubtleCryptoProvider());
	} catch (error) {
		log('webhook_signature_invalid', { kind: errorKind(error) });
		return json({ error: 'invalid_signature' }, 400);
	}

	// 同じイベントの 2 回目は何もしない。ただし 2 段決済の途中（capture_pending・cancel_pending:*）なら続きから進める
	const existing = await readEventResult(env.DB, event.id);
	if (existing !== null && !isPendingResult(existing)) {
		log('webhook_duplicate_event', { eventId: event.id });
		return json({ received: true });
	}

	// checkout.session.* 以外（登録していないイベント）は、記録だけして 200
	const object = event.data.object as { object?: string };
	if (object.object !== 'checkout.session') {
		await env.DB.batch([insertEvent(env.DB, event.id, event.type, null, 'ignored:unhandled_type', nowSeconds())]);
		return json({ received: true });
	}
	const summary = summarizeSession(event.type, event.data.object as Stripe.Checkout.Session);

	// ほかの環境（プレビュー・本番）で作ったセッションのイベントは、注文を探す前に無視する（返金も状態の変更もしない）
	if (!isOwnEnvironment(summary, env.ENVIRONMENT)) {
		await env.DB.batch([insertEvent(env.DB, event.id, event.type, summary.orderId, 'ignored:other_env', nowSeconds())]);
		log('webhook_processed', { orderId: summary.orderId, eventId: event.id, result: 'ignored:other_env' });
		return json({ received: true });
	}

	const row = summary.orderId
		? await env.DB.prepare('SELECT status, total_amount, stripe_checkout_session_id FROM orders WHERE id = ?1').bind(summary.orderId).first<OrderRow>()
		: null;
	const order: OrderForWebhook | null = row ? { status: row.status, totalAmount: row.total_amount, sessionId: row.stripe_checkout_session_id } : null;

	try {
		let result: string;
		if (summary.orderId !== null && order !== null && PAYMENT_EVENT_TYPES.includes(event.type)) {
			result = await settleFromEvent(env, event, summary, summary.orderId, order, existing);
		} else {
			result = await apply(env, event, summary.orderId, summary.sessionId, decideWebhookAction(summary, order), nowSeconds());
		}
		if (result === 'amount_mismatch') console.error(JSON.stringify({ event: 'webhook_amount_mismatch', orderId: summary.orderId, eventId: event.id }));
		else log('webhook_processed', { orderId: summary.orderId, eventId: event.id, result });
		return json({ received: true });
	} catch (error) {
		if (error instanceof StateChangedError || error instanceof PaymentStateChangedError) {
			console.error(JSON.stringify({ event: 'webhook_state_changed', orderId: summary.orderId, eventId: event.id }));
			return json({ error: 'state_changed' }, 500);
		}
		if (error instanceof PaymentNotSettledError) {
			console.error(JSON.stringify({ event: 'webhook_payment_not_settled', orderId: summary.orderId, eventId: event.id }));
			return json({ error: 'payment_not_settled' }, 500);
		}
		// 同じイベントがほぼ同時に 2 回届き、もう片方が先に記録した（PRIMARY KEY で失敗する）。
		// 2 段決済の途中の記録（capture_pending・cancel_pending:*）は、終わっていないので 500 にして、やり直しで続きを進める
		const after = await readEventResult(env.DB, event.id);
		if (after !== null && !isPendingResult(after)) return json({ received: true });
		if (error instanceof Stripe.errors.StripeError) {
			console.error(JSON.stringify({ event: 'webhook_stripe_error', orderId: summary.orderId, eventId: event.id, code: error.code ?? error.type }));
			return json({ error: 'stripe_error' }, 500);
		}
		throw error;
	}
};
