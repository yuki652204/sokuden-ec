/**
 * 2 段決済（PR #31）の記録（DAO）。stripe_events と orders を変える SQL をここにまとめる（在庫の SQL は worker/inventory.ts）。
 *
 * 記録（stripe_events.result）で、どこまで進んだかを残す。webhook のやり直しと cron は、ここから続きを進める
 * - capture_pending：在庫を sold にした。capture はまだ（終わったら paid）
 * - cancel_pending:<理由>：取り消すと決めた。cancel はまだ（終わったら canceled:<理由>。金額の違いは amount_mismatch）
 * 文を返すだけで、batch に入れるのは呼ぶ側（worker/payment.ts）。状態を変えてよいかの条件は、同じ batch の中で SQL として確かめる
 */
import { CANCEL_PENDING_PREFIX, RESUMABLE_RESULTS, STALE_AUTHORIZATION_SECONDS, SETTLE_MAX_ORDERS } from '../src/lib/payment-decision';

/** 上書きして進めてよい記録（SQL の条件）。定数だけでできている（入力は入らない） */
const RESUMABLE_SQL = `(stripe_events.result IN (${RESUMABLE_RESULTS.map((r) => `'${r}'`).join(', ')}) OR stripe_events.result LIKE '${CANCEL_PENDING_PREFIX}%')`;

/**
 * 記録を書く。まだなければ足し、上書きしてよい記録（RESUMABLE_SQL）なら書き換える。それ以外（paid など）は変えない。
 * when：足す・書き換える条件（SQL。?6 に whenValue、?7 に whenValue2 が入る）。なければ常に
 */
const upsertEvent = (
	db: D1Database,
	e: { eventId: string; type: string; orderId: string },
	result: string,
	now: number,
	when: { sql: string; values: unknown[] } = { sql: '1 = 1', values: [] },
): D1PreparedStatement =>
	db
		.prepare(
			`INSERT INTO stripe_events (event_id, type, order_id, result, received_at)
				SELECT ?1, ?2, ?3, ?4, ?5 WHERE ${when.sql}
				ON CONFLICT (event_id) DO UPDATE SET result = excluded.result WHERE ${RESUMABLE_SQL}`,
		)
		.bind(e.eventId, e.type, e.orderId, result, now, ...when.values);

/** 注文が支払い待ちで、記録したセッションが同じとき（?3 が注文ID、?6 がセッションID） */
const ORDER_PENDING_SAME_SESSION = "EXISTS (SELECT 1 FROM orders WHERE id = ?3 AND status = 'pending_payment' AND stripe_checkout_session_id = ?6)";

export type EventKey = { eventId: string; type: string; orderId: string };

/** capture の前：capture_pending と記録する（注文が支払い待ちで、同じセッションのときだけ）。在庫の文と同じ batch に入れる */
export const capturePendingStatement = (db: D1Database, e: EventKey, sessionId: string, now: number): D1PreparedStatement =>
	upsertEvent(db, e, 'capture_pending', now, { sql: ORDER_PENDING_SAME_SESSION, values: [sessionId] });

/** cancel の前：cancel_pending:<理由> と記録する。注文を expired にする取り消しは、注文が支払い待ちで同じセッションのときだけ */
export const cancelPendingStatement = (db: D1Database, e: EventKey, reason: string, sessionId: string, needsPendingOrder: boolean, now: number): D1PreparedStatement =>
	upsertEvent(db, e, `${CANCEL_PENDING_PREFIX}${reason}`, now, needsPendingOrder ? { sql: ORDER_PENDING_SAME_SESSION, values: [sessionId] } : undefined);

/** 何もしないときの記録（ignored:<理由> など） */
export const recordStatement = (db: D1Database, e: EventKey, result: string, now: number): D1PreparedStatement => upsertEvent(db, e, result, now);

/** capture のあと：注文を paid にする（支払い待ちで同じセッションのときだけ）。次の文と同じ batch に入れる */
export const markOrderPaidStatement = (db: D1Database, orderId: string, sessionId: string): D1PreparedStatement =>
	db.prepare("UPDATE orders SET status = 'paid' WHERE id = ?1 AND status = 'pending_payment' AND stripe_checkout_session_id = ?2").bind(orderId, sessionId);

/** 注文を expired にする（支払い待ちで同じセッションのときだけ）。次の文と同じ batch に入れる */
export const markOrderExpiredStatement = (db: D1Database, orderId: string, sessionId: string): D1PreparedStatement =>
	db.prepare("UPDATE orders SET status = 'expired' WHERE id = ?1 AND status = 'pending_payment' AND stripe_checkout_session_id = ?2").bind(orderId, sessionId);

/**
 * 続きの記録を、終わった記録に書き換える（from → to）。
 * afterOrderChange：直前の文（注文の UPDATE）が 1 行を変えたときだけ（changes() は同じ batch の直前の文の行数）
 */
export const finishEventStatement = (db: D1Database, eventId: string, from: string, to: string, afterOrderChange: boolean): D1PreparedStatement =>
	db
		.prepare(`UPDATE stripe_events SET result = ?3 WHERE event_id = ?1 AND result = ?2${afterOrderChange ? ' AND changes() = 1' : ''}`)
		.bind(eventId, from, to);

/** 注文を expired にできたときだけ記録を足す・書き換える（PaymentIntent がもう取り消されていたとき）。注文の UPDATE の直後に入れる */
export const recordAfterOrderChangeStatement = (db: D1Database, e: EventKey, result: string, now: number): D1PreparedStatement =>
	upsertEvent(db, e, result, now, { sql: 'changes() = 1', values: [] });

/** この記録の今の result（なければ null） */
export const readEventResult = async (db: D1Database, eventId: string): Promise<string | null> =>
	(await db.prepare('SELECT result FROM stripe_events WHERE event_id = ?1').bind(eventId).first<string>('result')) ?? null;

/** 掃除（cron）が見直す支払い */
export type StaleAuthorization = { event_id: string; type: string; result: string; order_id: string; session_id: string };

/**
 * 掃除（cron）の対象：checkout.session.completed を受け取ってから 1 時間以上たち、注文がまだ支払い待ちで、
 * 記録が続きの途中（capture_pending・cancel_pending:*）か、前のコード・想定外の状態が残したもの（ignored:unpaid など）。古い順に 20 件まで
 */
export const findStaleAuthorizations = async (db: D1Database, now: number): Promise<StaleAuthorization[]> =>
	(
		await db
			.prepare(
				`SELECT e.event_id AS event_id, e.type AS type, e.result AS result, o.id AS order_id, o.stripe_checkout_session_id AS session_id
					FROM stripe_events e JOIN orders o ON o.id = e.order_id
					WHERE e.type = 'checkout.session.completed'
						AND o.status = 'pending_payment'
						AND o.stripe_checkout_session_id IS NOT NULL
						AND ${RESUMABLE_SQL.replaceAll('stripe_events.', 'e.')}
						AND e.received_at <= ?1
					ORDER BY e.received_at, e.event_id
					LIMIT ?2`,
			)
			.bind(now - STALE_AUTHORIZATION_SECONDS, SETTLE_MAX_ORDERS)
			.all<StaleAuthorization>()
	).results;
