/**
 * 在庫（DAO）。inventory と inventory_reservations を変える SQL をここにまとめる。
 *
 * 排他制御：D1 には BEGIN／COMMIT や SELECT ... FOR UPDATE がない。そのため
 * - 在庫を変える書き込みは、必ず 1 回の DB.batch() にまとめる（batch 全体が 1 つのトランザクション。途中の文が失敗すると全部戻る）
 * - 数は SQL の中で決める（order_items と予約の行から計算する）。読んだ数を JavaScript で判断してから書く形にはしない
 * - 在庫は条件を付けずに引く。足りなければ CHECK (stock >= 0) 違反のエラーで batch 全体が戻る
 *
 * この関数は文（D1PreparedStatement）を返すだけで、batch に入れるのは呼ぶ側（checkout.ts・webhook.ts・index.ts の cron）。
 * 状態を変えてよいかの条件（guard）は、同じ batch の中で SQL として確かめる。
 */
import type { StockShortage } from '../src/lib/inventory';

/**
 * 同じ batch の中で確かめる条件。sql の中の ?G に value が入る（値は 1 つ）。sql はこのファイルとその呼び出し元の定数だけ（入力を入れない）
 */
export type Guard = { sql: string; value: string | number };

const withGuard = (db: D1Database, sql: string, binds: unknown[], guard: Guard): D1PreparedStatement =>
	db.prepare(sql.replaceAll('{guard}', guard.sql.replaceAll('?G', `?${binds.length + 1}`))).bind(...binds, guard.value);

/** 注文がまだ支払い待ちのときだけ（「お支払いへ」で押さえるとき） */
export const orderPendingGuard = (orderId: string): Guard => ({ sql: "EXISTS (SELECT 1 FROM orders WHERE id = ?G AND status = 'pending_payment')", value: orderId });

/** 同じ batch で、このイベントを paid として記録できたときだけ（webhook の paid） */
export const paidEventGuard = (eventId: string): Guard => ({ sql: "EXISTS (SELECT 1 FROM stripe_events WHERE event_id = ?G AND result = 'paid')", value: eventId });

/**
 * 注文の明細の分だけ在庫を押さえる文（2 つ）。
 * - まだ押さえていない商品（予約の行がない・released）だけを引く。reserved・sold の商品は引かない（同じ注文の 2 回目は何もしない）
 * - status：「お支払いへ」は reserved、webhook の paid で押さえ直すときは sold
 */
export const reserveStatements = (db: D1Database, orderId: string, status: 'reserved' | 'sold', now: number, guard: Guard): D1PreparedStatement[] => [
	withGuard(
		db,
		`UPDATE inventory
			SET stock = stock - (SELECT SUM(i.quantity) FROM order_items i WHERE i.order_id = ?1 AND i.product_id = inventory.product_id),
				updated_at = ?2
			WHERE product_id IN (SELECT i.product_id FROM order_items i WHERE i.order_id = ?1)
				AND NOT EXISTS (SELECT 1 FROM inventory_reservations r WHERE r.order_id = ?1 AND r.product_id = inventory.product_id AND r.status IN ('reserved', 'sold'))
				AND {guard}`,
		[orderId, now],
		guard,
	),
	// 予約の行。released の行は押さえ直す（reserved・sold の行は変えない）。在庫の行がない商品は外部キーで失敗する
	withGuard(
		db,
		`INSERT INTO inventory_reservations (order_id, product_id, quantity, status, created_at, updated_at)
			SELECT ?1, i.product_id, SUM(i.quantity), ?3, ?2, ?2 FROM order_items i WHERE i.order_id = ?1 AND {guard} GROUP BY i.product_id
			ON CONFLICT (order_id, product_id) DO UPDATE SET status = excluded.status, quantity = excluded.quantity, updated_at = excluded.updated_at
				WHERE inventory_reservations.status = 'released'`,
		[orderId, now, status],
		guard,
	),
];

/** webhook の paid：押さえている（reserved）分を売れた（sold）にする。在庫の数は変えない */
export const markSoldStatement = (db: D1Database, orderId: string, now: number, guard: Guard): D1PreparedStatement =>
	withGuard(db, "UPDATE inventory_reservations SET status = 'sold', updated_at = ?2 WHERE order_id = ?1 AND status = 'reserved' AND {guard}", [orderId, now], guard);

/**
 * 戻す文（2 つ）。対象の注文の status = 'reserved' の行の分だけ在庫を足し戻し、行を released にする。
 * reserved の行がなければ何も変わらない（2 回目は何もしない）。
 * target.sql は、対象の注文ID を返す SELECT（?G に target.value が入る）。
 * includeSold：sold の行も戻す（2 段決済で、sold にしたあと capture できずに取り消した注文。注文は paid ではない）
 */
export const releaseStatements = (db: D1Database, target: Guard, now: number, includeSold = false): D1PreparedStatement[] => {
	const orders = target.sql.replaceAll('?G', '?2');
	const statuses = includeSold ? "('reserved', 'sold')" : "('reserved')";
	return [
		db
			.prepare(
				`UPDATE inventory
					SET stock = stock + (SELECT SUM(r.quantity) FROM inventory_reservations r WHERE r.product_id = inventory.product_id AND r.status IN ${statuses} AND r.order_id IN (${orders})),
						updated_at = ?1
					WHERE product_id IN (SELECT r.product_id FROM inventory_reservations r WHERE r.status IN ${statuses} AND r.order_id IN (${orders}))`,
			)
			.bind(now, target.value),
		db
			.prepare(`UPDATE inventory_reservations SET status = 'released', updated_at = ?1 WHERE status IN ${statuses} AND order_id IN (${orders})`)
			.bind(now, target.value),
	];
};

/** 1 つの注文（セッションを作れなかったとき） */
export const singleOrder = (orderId: string): Guard => ({ sql: 'SELECT ?G', value: orderId });

/** このイベントを expired として記録できた注文（webhook の expired・async_payment_failed。同じ batch で記録する） */
export const expiredEventOrder = (eventId: string): Guard => ({
	sql: "SELECT e.order_id FROM stripe_events e WHERE e.event_id = ?G AND e.result = 'expired'",
	value: eventId,
});

/** 2 段決済：同じ batch で、このイベントを capture_pending として記録できたときだけ（在庫を sold にする） */
export const capturePendingGuard = (eventId: string): Guard => ({
	sql: "EXISTS (SELECT 1 FROM stripe_events WHERE event_id = ?G AND result = 'capture_pending')",
	value: eventId,
});

/**
 * 2 段決済：このイベントで支払いを取り消し、注文を expired にできた注文（同じ batch で記録する）。
 * 記録は、注文を expired にできたときだけ書く（changes() = 1）ので、paid の注文の在庫は戻らない
 */
export const canceledEventOrder = (eventId: string): Guard => ({
	sql: "SELECT e.order_id FROM stripe_events e WHERE e.event_id = ?G AND e.result IN ('canceled:out_of_stock', 'amount_mismatch', 'canceled:payment_intent')",
	value: eventId,
});

/** 掃除：セッションの期限を過ぎてからこれだけたった予約を戻す */
export const STALE_RESERVATION_GRACE_SECONDS = 10 * 60;
/** セッションを保存していない予約（作れなかった・保存の前に止まった）は、押さえた時刻からこれだけを期限とみなす（セッションの期限の最大と同じ 32 分） */
export const UNSAVED_SESSION_SECONDS = 32 * 60;

/**
 * 掃除の対象：reserved のまま、セッションの expires_at を過ぎて 10 分以上たち、checkout.session.completed を受け取っていない注文。
 * completed（未払いを含む。コンビニ払いなどは期限のあとに払われる）を受け取った注文は戻さない
 */
export const staleReservationOrders = (now: number): Guard => ({
	sql: `SELECT o.id FROM orders o
		WHERE EXISTS (SELECT 1 FROM inventory_reservations r WHERE r.order_id = o.id AND r.status = 'reserved')
			AND COALESCE(o.stripe_checkout_expires_at, (SELECT MAX(r.updated_at) FROM inventory_reservations r WHERE r.order_id = o.id AND r.status = 'reserved') + ${UNSAVED_SESSION_SECONDS}) <= ?G
			AND NOT EXISTS (SELECT 1 FROM stripe_events e WHERE e.order_id = o.id AND e.type = 'checkout.session.completed')`,
	value: now - STALE_RESERVATION_GRACE_SECONDS,
});

/**
 * 足りない商品を読み直す（409 の本文に出すだけ。この数で在庫を決めない）。
 * まだ押さえていない商品のうち、今の在庫が注文の数より少ないもの
 */
export const findShortages = async (db: D1Database, orderId: string): Promise<StockShortage[]> => {
	const { results } = await db
		.prepare(
			`SELECT i.product_id AS product_id, inv.stock AS available
				FROM order_items i JOIN inventory inv ON inv.product_id = i.product_id
				WHERE i.order_id = ?1
					AND NOT EXISTS (SELECT 1 FROM inventory_reservations r WHERE r.order_id = ?1 AND r.product_id = i.product_id AND r.status IN ('reserved', 'sold'))
				GROUP BY i.product_id HAVING inv.stock < SUM(i.quantity)
				ORDER BY MIN(i.line_no)`,
		)
		.bind(orderId)
		.all<StockShortage>();
	return results;
};

/** 掃除（cron）：期限を過ぎた予約を戻す。戻した予約の行の数を返す */
export const releaseStaleReservations = async (db: D1Database, now: number): Promise<number> => {
	const [, released] = await db.batch(releaseStatements(db, staleReservationOrders(now), now));
	return released.meta.changes;
};

/** GET /api/inventory の中身（商品ごとの在庫。画面の目安） */
export const listInventory = async (db: D1Database): Promise<{ product_id: string; stock: number }[]> =>
	(await db.prepare('SELECT product_id, stock FROM inventory ORDER BY product_id').all<{ product_id: string; stock: number }>()).results;
