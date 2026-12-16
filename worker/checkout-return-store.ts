/**
 * ←で戻ったとき・注文を作り直すときに、セッションと注文を閉じる SQL（DAO。PR #32）。
 * 文を返すだけで、batch に入れるのは呼ぶ側（worker/checkout-return.ts・worker/order-reuse.ts）。
 * 在庫を戻す文は worker/inventory.ts の releaseStatements（条件は同じ batch の中で SQL として確かめる）
 */
import { releaseStatements, type Guard } from './inventory';

/** この注文で最後に閉じたセッション（なければ null）。次のセッションの Idempotency-Key に使う */
export const lastClosedSessionId = async (db: D1Database, orderId: string): Promise<string | null> =>
	(await db
		.prepare('SELECT session_id FROM checkout_session_closures WHERE order_id = ?1 ORDER BY closed_at DESC, rowid DESC LIMIT 1')
		.bind(orderId)
		.first<string>('session_id')) ?? null;

/** 同じ batch で、このセッションを閉じたと記録できた注文 */
const closedSessionOrder = (sessionId: string): Guard => ({
	sql: 'SELECT c.order_id FROM checkout_session_closures c WHERE c.session_id = ?G',
	value: sessionId,
});

/**
 * ←で戻ったとき（1 回の batch）：注文は支払い待ちのまま、記録したセッション ID と期限を消す → 閉じたセッションを記録する → 押さえた在庫を戻す。
 * 注文が支払い待ちで、そのセッションを記録しているときだけ（2 つ目の文は 1 つ目が 1 行を変えたときだけ。在庫は記録できたときだけ戻す）。
 * セッション ID を消すので、あとから届く expired の知らせは「古いセッション」として無視され、
 * 古いセッションで払われた分は二重の支払いとして取り消される（worker/webhook.ts・src/lib/payment-decision.ts。どちらも変えていない）
 */
export const closeReturnedSessionStatements = (db: D1Database, orderId: string, sessionId: string, now: number): D1PreparedStatement[] => [
	db
		.prepare(
			"UPDATE orders SET stripe_checkout_session_id = NULL, stripe_checkout_expires_at = NULL WHERE id = ?1 AND status = 'pending_payment' AND stripe_checkout_session_id = ?2",
		)
		.bind(orderId, sessionId),
	db.prepare('INSERT INTO checkout_session_closures (session_id, order_id, closed_at) SELECT ?1, ?2, ?3 WHERE changes() = 1').bind(sessionId, orderId, now),
	...releaseStatements(db, closedSessionOrder(sessionId), now),
];

/** 同じ batch で expired にできた注文 */
const expiredOrder = (orderId: string): Guard => ({
	sql: "SELECT o.id FROM orders o WHERE o.id = ?G AND o.status = 'expired'",
	value: orderId,
});

/**
 * 中身か配送先が違う注文を作るとき（1 回の batch）：古い注文を expired にして、押さえた在庫を戻す。
 * 古い注文が支払い待ちで、読んだときと同じセッションを記録しているときだけ（IS は NULL どうしも同じとみなす）
 */
export const closeReplacedOrderStatements = (db: D1Database, orderId: string, sessionId: string | null, now: number): D1PreparedStatement[] => [
	db.prepare("UPDATE orders SET status = 'expired' WHERE id = ?1 AND status = 'pending_payment' AND stripe_checkout_session_id IS ?2").bind(orderId, sessionId),
	...releaseStatements(db, expiredOrder(orderId), now),
];
