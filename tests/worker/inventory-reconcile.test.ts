// scripts/inventory/*.sql（PR #30 を戻したあと、もう一度出す前に在庫を合わせ直す SQL）のテスト。
// ファイルの SQL をそのまま、1 文ずつ動かす（本番では npx wrangler d1 execute --file。全部が 1 つのトランザクションで動くことに頼らない）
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

/** 文を 1 つずつ動かす（batch にしない。途中で失敗したら、そこで止まる） */
const runEach = async (list: string[]) => {
	for (const sql of list) await db.prepare(sql).run();
};
const fix = statements(fixUnsynced);
const found = async () => (await db.prepare(findUnsynced).all<{ kind: string; order_id: string; product_id: string; quantity: number }>()).results;

/** このファイルで作った注文を消し、在庫を 10 に戻す */
const reset = async () => {
	await db.batch([
		db.prepare("DELETE FROM inventory_reservations WHERE order_id LIKE 'reconcile-%'"),
		db.prepare("DELETE FROM stripe_events WHERE order_id LIKE 'reconcile-%'"),
		db.prepare("DELETE FROM order_items WHERE order_id LIKE 'reconcile-%'"),
		db.prepare("DELETE FROM orders WHERE id LIKE 'reconcile-%'"),
		db.prepare("UPDATE inventory SET stock = 10, updated_at = 0 WHERE product_id IN ('01', '02', '03', '04')"),
	]);
};

/** 戻している間にできる、在庫と合わない注文（と、触らない注文） */
const scenario = async () => {
	await reset();
	const applied = (await db.prepare("SELECT CAST(strftime('%s', applied_at) AS INTEGER) AS t FROM d1_migrations WHERE name = '0005_inventory.sql'").first<number>('t')) ?? 0;
	return {
		paidNoRow: await order('01', 2, 'paid', null, now()), // 戻している間に注文・支払い（予約の行なし）
		paidReleased: await order('01', 1, 'paid', 'released', now()), // 戻す前に戻した予約が、戻している間に払われた
		paidReserved: await order('02', 3, 'paid', 'reserved', now()), // 押さえたあと、戻している間に払われた（在庫は引いてある）
		expiredReserved: await order('02', 2, 'expired', 'reserved'), // 押さえたあと、戻している間に期限切れ
		pending: await order('02', 1, 'pending_payment', 'reserved'), // 支払い待ち（触らない）
		before: await order('01', 4, 'paid', null, applied - 1), // 在庫の管理を始める前に払われた（触らない）
	};
};

/** 直したあとの正しい状態：01 は 10 − 2 − 1、02 は 10 ＋ 2。予約の行は sold・sold・sold・released・reserved・なし。印は残らない */
const expectFixed = async (ids: Awaited<ReturnType<typeof scenario>>) => {
	expect([await stock('01'), await stock('02')]).toEqual([7, 12]);
	expect([
		await reservation(ids.paidNoRow),
		await reservation(ids.paidReleased),
		await reservation(ids.paidReserved),
		await reservation(ids.expiredReserved),
		await reservation(ids.pending),
		await reservation(ids.before),
	]).toEqual(['sold', 'sold', 'sold', 'released', 'reserved', null]);
	expect(await found()).toEqual([]);
	expect(await db.prepare('SELECT COUNT(*) AS n FROM inventory WHERE updated_at < 0').first<number>('n')).toBe(0);
	expect(await db.prepare('SELECT COUNT(*) AS n FROM inventory_reservations WHERE updated_at < 0').first<number>('n')).toBe(0);
};

describe('scripts/inventory：戻したあとに在庫を合わせ直す（1 文ずつ動いても壊れない）', () => {
	it('見つける → 直す → もう見つからない。ファイルを 2 回流しても結果は同じ。支払い待ちと、在庫の管理を始める前の注文は触らない', async () => {
		const ids = await scenario();
		expect(fix).toHaveLength(6);
		expect((await found()).map((r) => [r.kind, r.order_id, r.quantity]).sort()).toEqual(
			[
				['closed_still_reserved', ids.expiredReserved, 2],
				['paid_not_deducted', ids.paidNoRow, 2],
				['paid_not_deducted', ids.paidReleased, 1],
				['paid_still_reserved', ids.paidReserved, 3],
			].sort(),
		);
		await runEach(fix);
		await expectFixed(ids);
		await runEach(fix);
		await expectFixed(ids);

		const summary = (await db.prepare(findReservations).all<{ product_id: string; stock: number; reserved: number; sold: number; released: number }>()).results;
		expect(summary.find((r) => r.product_id === '02')).toMatchObject({ stock: 12, reserved: 1, sold: 3, released: 2 });
	});

	it('途中で止まった（最初の k 文だけ動いた）：もう一度全部流せば直る。止まっている間、在庫は「前」か「直したあと」のどちらか', async () => {
		for (let k = 1; k < fix.length; k += 1) {
			const ids = await scenario();
			await runEach(fix.slice(0, k));
			const s01 = await stock('01');
			const s02 = await stock('02');
			expect([10, 7], `k=${k}`).toContain(s01);
			expect([10, 12], `k=${k}`).toContain(s02);
			await runEach(fix);
			await expectFixed(ids);
		}
	});

	it('途中の文だけを流す（どの文でも、2 回でも）：在庫は二重に変わらず、そのあと全部流せば直る', async () => {
		for (let i = 0; i < fix.length; i += 1) {
			const ids = await scenario();
			await runEach([fix[i], fix[i]]);
			expect([10, 7], `i=${i}`).toContain(await stock('01'));
			expect([10, 12], `i=${i}`).toContain(await stock('02'));
			await runEach(fix);
			await expectFixed(ids);
		}
	});

	it('手順の途中から順に流す（印が残った状態で、前の文をもう一度流す）：二重に入れない', async () => {
		const ids = await scenario();
		await runEach(fix.slice(0, 4)); // 在庫に入れたが、印を消す前に止まった
		expect([await stock('01'), await stock('02')]).toEqual([7, 12]);
		expect((await found()).map((r) => r.kind)).toContain('pending_stock');
		await runEach(fix.slice(0, 4)); // もう一度 1〜4 だけ
		expect([await stock('01'), await stock('02')]).toEqual([7, 12]);
		await runEach(fix);
		await expectFixed(ids);
	});

	it('戻している間に売りすぎた（在庫が足りない）：4 つ目の文が CHECK 違反で止まり、在庫は変わらない。在庫を足して流し直せば直る', async () => {
		await reset();
		await db.prepare("UPDATE inventory SET stock = 1 WHERE product_id = '03'").run();
		const oversold = await order('03', 2, 'paid', null, now());
		const expired = await order('04', 1, 'expired', 'reserved');
		await expect(runEach(fix)).rejects.toThrow(/CHECK constraint failed: inventory_stock_nonnegative/);
		expect(await stock('03')).toBe(1);
		expect(await stock('04')).toBe(10);
		expect((await found()).map((r) => r.kind).sort()).toEqual(['pending_rows', 'pending_rows']);
		// 在庫を足すと決めた（例：入荷した）
		await db.prepare("UPDATE inventory SET stock = 5 WHERE product_id = '03'").run();
		await runEach(fix);
		expect(await stock('03')).toBe(3);
		expect(await stock('04')).toBe(11);
		expect([await reservation(oversold), await reservation(expired)]).toEqual(['sold', 'released']);
		expect(await found()).toEqual([]);
	});
});
