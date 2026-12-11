/**
 * 1 時間ごと（triggers.crons）に、作成から 7 日を過ぎた注文の個人情報を消す。
 * order_shipping の行を消し、同じ batch で orders.pii_deleted_at を入れる。orders と order_items は残す。
 */
import { piiCutoff } from '../src/lib/order-retention';

export const deleteExpiredPii = async (db: D1Database, nowSeconds: number): Promise<void> => {
	const cutoff = piiCutoff(nowSeconds);
	await db.batch([
		db
			.prepare('DELETE FROM order_shipping WHERE order_id IN (SELECT id FROM orders WHERE created_at < ?1 AND pii_deleted_at IS NULL)')
			.bind(cutoff),
		db.prepare('UPDATE orders SET pii_deleted_at = ?2 WHERE created_at < ?1 AND pii_deleted_at IS NULL').bind(cutoff, nowSeconds),
	]);
};
