// scripts/inventory/*.sql（PR #30 を戻したあと、もう一度出す前に在庫を合わせ直す SQL）のテスト。
// ファイルの SQL をそのまま、1 回の batch で動かす（本番では npx wrangler d1 execute --file で動かす）
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import findUnsynced from '../../scripts/inventory/find-unsynced.sql?raw';
import fixUnsynced from '../../scripts/inventory/fix-unsynced.sql?raw';
import findReservations from '../../scripts/inventory/find-reservations.sql?raw';

const db = env.DB;
/** SQL ファイルを文に分ける（コメントだけの行は落とす） */
const statements = (sql: string) =>
	sql
		.split(/;\s*(?:\n|$)/)
		.map((s) => s.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n').trim())
		.filter((s) => s.length > 0);

const now = () => Math.floor(Date.now() / 1000);
const stock = (id: string) => db.prepare('SELECT stock FROM inventory WHERE product_id = ?1').bind(id).first<number>('stock');
const reservation = (orderId: string) => db.prepare('SELECT status FROM inventory_reservations WHERE order_id = ?1').bind(orderId).first<string>('status');

let n = 0;
/** 注文（1 商品）を直接入れる。reservation：予約の行の状態（null は行なし）。paidAt：paid のイベントを受け取った時刻 */
const order = async (productId: string, quantity: number, status: string, reservationStatus: string | null, paidAt?: number) => {
	n += 1;
	const id = `reconcile-${n}-${crypto.randomUUID()}`;
	const s = [
		db.prepare("INSERT INTO orders (id, status, subtotal_amount, shipping_fee, total_amount, tax_amount, idempotency_key, request_hash, created_at) VALUES (?1, ?2, 2980, 800, 3780, 343, ?1, 'h', 1)").bind(id, status),
		db.prepare("INSERT INTO order_items (order_id, line_no, product_id, product_name, unit_price, quantity, line_amount) VALUES (?1, 1, ?2, 'x', 2980, ?3, 2980 * ?3)").bind(id, productId, quantity),
	];
	if (reservationStatus) s.push(db.prepare('INSERT INTO inventory_reservations (order_id, product_id, quantity, status, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, 1, 1)').bind(id, productId, quantity, reservationStatus));
	if (paidAt !== undefined) s.push(db.prepare("INSERT INTO stripe_events (event_id, type, order_id, result, received_at) VALUES (?1, 'checkout.session.completed', ?2, 'paid', ?3)").bind(`evt_${id}`, id, paidAt));
	await db.batch(s);
	return id;
};

describe('scripts/inventory：戻したあとに在庫を合わせ直す', () => {
	it('見つける → 直す（1 回の batch）→ もう見つからない。もう一度直しても変わらない。支払い待ちと、在庫の管理を始める前の注文は触らない', async () => {
		const applied = await db.prepare("SELECT CAST(strftime('%s', applied_at) AS INTEGER) AS t FROM d1_migrations WHERE name = '0005_inventory.sql'").first<number>('t');
		expect(applied).toBeGreaterThan(0);
		await db.prepare("UPDATE inventory SET stock = 10 WHERE product_id IN ('01', '02')").run();

		const paidNoRow = await order('01', 2, 'paid', null, now()); // 戻している間に注文・支払い（予約の行なし）
		const paidReleased = await order('01', 1, 'paid', 'released', now()); // 戻す前に戻した予約が、戻している間に払われた
		const paidReserved = await order('02', 3, 'paid', 'reserved', now()); // 押さえたあと、戻している間に払われた（在庫は引いてある）
		const expiredReserved = await order('02', 2, 'expired', 'reserved'); // 押さえたあと、戻している間に期限切れ
		const pending = await order('02', 1, 'pending_payment', 'reserved'); // 支払い待ち（触らない）
		const before = await order('01', 4, 'paid', null, (applied ?? 0) - 1); // 在庫の管理を始める前に払われた（触らない）

		const found = (await db.prepare(findUnsynced).all<{ kind: string; order_id: string; product_id: string; quantity: number }>()).results;
		expect(found.map((r) => [r.kind, r.order_id, r.quantity]).sort()).toEqual(
			[
				['closed_still_reserved', expiredReserved, 2],
				['paid_not_deducted', paidNoRow, 2],
				['paid_not_deducted', paidReleased, 1],
				['paid_still_reserved', paidReserved, 3],
			].sort(),
		);

		await db.batch(statements(fixUnsynced).map((s) => db.prepare(s)));
		expect(await stock('01')).toBe(10 - 2 - 1);
		expect(await stock('02')).toBe(10 + 2);
		expect([await reservation(paidNoRow), await reservation(paidReleased), await reservation(paidReserved), await reservation(expiredReserved), await reservation(pending), await reservation(before)]).toEqual([
			'sold',
			'sold',
			'sold',
			'released',
			'reserved',
			null,
		]);
		expect((await db.prepare(findUnsynced).all()).results).toEqual([]);

		await db.batch(statements(fixUnsynced).map((s) => db.prepare(s)));
		expect(await stock('01')).toBe(7);
		expect(await stock('02')).toBe(12);

		const summary = (await db.prepare(findReservations).all<{ product_id: string; stock: number; reserved: number; sold: number; released: number }>()).results;
		expect(summary.find((r) => r.product_id === '02')).toMatchObject({ stock: 12, reserved: 1, sold: 3, released: 2 });
	});

	it('戻している間に売りすぎた（在庫が足りない）：CHECK 違反で batch 全体が失敗し、何も変わらない', async () => {
		await db.prepare("UPDATE inventory SET stock = 1 WHERE product_id = '03'").run();
		const oversold = await order('03', 2, 'paid', null, now());
		const expired = await order('04', 1, 'expired', 'reserved');
		const stock04 = await stock('04');
		await expect(db.batch(statements(fixUnsynced).map((s) => db.prepare(s)))).rejects.toThrow(/CHECK constraint failed: inventory_stock_nonnegative/);
		expect(await stock('03')).toBe(1);
		expect(await stock('04')).toBe(stock04);
		expect(await reservation(oversold)).toBeNull();
		expect(await reservation(expired)).toBe('reserved');
	});
});
