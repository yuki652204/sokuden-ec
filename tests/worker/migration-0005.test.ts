// migrations/0005（在庫：inventory・inventory_reservations を足す）のテスト。
// 0001〜0005 だけを当てた D1 で確かめる。今ある表・列は変えない（足すだけ）ことも、0004 までの D1 と比べて確かめる
import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import products from '../../src/data/products.json';

const db = env.MIGRATION_0005_DB;
const all = async <T = Record<string, unknown>>(sql: string) => (await db.prepare(sql).all<T>()).results;
const schema = () =>
	all<{ type: string; name: string; sql: string | null }>(
		"SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND name != 'd1_migrations' ORDER BY type, name",
	);
const OLD_TABLES = ['orders', 'order_items', 'order_shipping', 'stripe_events', 'refunds'] as const;
const counts = async () => Object.fromEntries(await Promise.all(OLD_TABLES.map(async (t) => [t, (await all<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`))[0].n])));

let before: Awaited<ReturnType<typeof schema>>;
let countsBefore: Record<string, number>;

beforeAll(async () => {
	expect(env.TEST_MIGRATIONS.slice(0, 5).map((m) => m.name)).toEqual([
		'0001_create_orders.sql',
		'0002_add_checkout_session.sql',
		'0003_orders_status_values.sql',
		'0004_stripe_events_and_refunds.sql',
		'0005_inventory.sql',
	]);
	// 0004 までを当て、今ある表に行を入れてから 0005 を当てる
	await applyD1Migrations(db, env.TEST_MIGRATIONS.slice(0, 4));
	await db.batch([
		db.prepare(
			"INSERT INTO orders (id, status, subtotal_amount, shipping_fee, total_amount, tax_amount, idempotency_key, request_hash, created_at) VALUES ('o5', 'pending_payment', 2980, 800, 3780, 343, 'k5', 'h5', 1)",
		),
		db.prepare("INSERT INTO order_items (order_id, line_no, product_id, product_name, unit_price, quantity, line_amount) VALUES ('o5', 1, '01', 'SD466', 2980, 1, 2980)"),
		db.prepare("INSERT INTO order_shipping (order_id, name, postal_code, prefecture, city, address_line, tel) VALUES ('o5', '山田 太郎', '1000001', '東京都', '千代田区', '千代田1', '09000000000')"),
		db.prepare("INSERT INTO stripe_events (event_id, type, order_id, result, received_at) VALUES ('evt_m5', 't', 'o5', 'paid', 1)"),
		db.prepare("INSERT INTO refunds (refund_id, order_id, checkout_session_id, payment_intent_id, amount, currency, reason, event_id, created_at) VALUES ('re_m5', 'o5', 'cs', 'pi_m5', 1, 'jpy', 'duplicate_payment', 'evt_m5', 1)"),
	]);
	before = await schema();
	countsBefore = await counts();
	await applyD1Migrations(db, env.TEST_MIGRATIONS.slice(0, 5));
});

describe('migrations/0005', () => {
	it('表を 2 つ足すだけ：7 つの表になり、今ある表・索引の定義と行の数は変わらない', async () => {
		expect((await all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND name != 'd1_migrations' ORDER BY name")).map((r) => r.name)).toEqual([
			'inventory',
			'inventory_reservations',
			'order_items',
			'order_shipping',
			'orders',
			'refunds',
			'stripe_events',
		]);
		const after = await schema();
		expect(after.filter((e) => before.some((b) => b.type === e.type && b.name === e.name))).toEqual(before);
		expect(after.filter((e) => !before.some((b) => b.name === e.name)).map((e) => e.name)).toEqual([
			'inventory_reservations_status',
			'inventory',
			'inventory_reservations',
		]);
		expect(await counts()).toEqual(countsBefore);
		expect(await all('PRAGMA foreign_key_check')).toEqual([]);
	});

	it('sqlite_master に CHECK (stock >= 0) が入っている。マイナスにする UPDATE は CHECK 違反で失敗する', async () => {
		const [{ sql }] = await all<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'inventory'");
		expect(sql).toContain('CONSTRAINT inventory_stock_nonnegative CHECK (stock >= 0)');
		expect(sql).toMatch(/stock INTEGER NOT NULL/);
		await expect(db.prepare("UPDATE inventory SET stock = stock - 1 WHERE product_id = '11'").run()).rejects.toThrow(/CHECK constraint failed: inventory_stock_nonnegative/);
		expect((await all<{ stock: number }>("SELECT stock FROM inventory WHERE product_id = '11'"))[0].stock).toBe(0);
	});

	it('inventory_reservations：quantity > 0 と status の CHECK、(order_id, product_id) の一意、orders と inventory への外部キー', async () => {
		const [{ sql }] = await all<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'inventory_reservations'");
		expect(sql).toContain('CHECK (quantity > 0)');
		expect(sql).toContain("CHECK (status IN ('reserved', 'sold', 'released'))");
		expect(sql).toContain('PRIMARY KEY (order_id, product_id)');
		expect(await all('PRAGMA foreign_key_list(inventory_reservations)')).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ table: 'orders', from: 'order_id', to: 'id' }),
				expect.objectContaining({ table: 'inventory', from: 'product_id', to: 'product_id' }),
			]),
		);
		const insert = (product: string, quantity: number, status: string) =>
			db.prepare("INSERT INTO inventory_reservations (order_id, product_id, quantity, status, created_at, updated_at) VALUES ('o5', ?1, ?2, ?3, 1, 1)").bind(product, quantity, status).run();
		await expect(insert('01', 0, 'reserved')).rejects.toThrow(/CHECK constraint failed/);
		await expect(insert('01', 1, 'holding')).rejects.toThrow(/CHECK constraint failed/);
		await insert('01', 1, 'reserved');
		await expect(insert('01', 2, 'reserved')).rejects.toThrow(/UNIQUE constraint failed/);
		await expect(insert('99', 1, 'reserved')).rejects.toThrow(/FOREIGN KEY constraint failed/);
		await expect(
			db.prepare("INSERT INTO inventory_reservations (order_id, product_id, quantity, status, created_at, updated_at) VALUES ('no-order', '02', 1, 'reserved', 1, 1)").run(),
		).rejects.toThrow(/FOREIGN KEY constraint failed/);
	});

	it('最初の在庫：550SD（10）は 1、SG2540（11）は 0、ほかは 5', async () => {
		const rows = await all<{ product_id: string; stock: number }>('SELECT product_id, stock FROM inventory ORDER BY product_id');
		expect(Object.fromEntries(rows.map((r) => [r.product_id, r.stock]))).toEqual({
			'01': 5, '02': 5, '03': 5, '04': 5, '05': 5, '06': 5, '07': 5, '08': 5, '09': 5, '10': 1, '11': 0,
		});
		expect(products.find((p) => p.id === '10')?.model).toBe('550SD');
		expect(products.find((p) => p.id === '11')?.model).toBe('SG2540');
	});

	it('products.json のすべての商品に inventory の行がある（商品を足したら、在庫の行も migration で足す）。知らない商品の行もない', async () => {
		const ids = (await all<{ product_id: string }>('SELECT product_id FROM inventory ORDER BY product_id')).map((r) => r.product_id);
		expect(ids).toEqual(products.map((p) => p.id).sort());
	});
});
