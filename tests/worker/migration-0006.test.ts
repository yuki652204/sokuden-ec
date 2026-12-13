// migrations/0006（在庫の見本の値を販売中の商品に移す）のテスト。0001〜0006 だけを当てた D1 で確かめる
import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import products from '../../src/data/products.json';

const db = env.MIGRATION_0006_DB;
const schema = async () =>
	(await db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND name != 'd1_migrations' ORDER BY type, name").all()).results;
let before: unknown[];

beforeAll(async () => {
	expect(env.TEST_MIGRATIONS.slice(0, 6).map((m) => m.name)).toEqual([
		'0001_create_orders.sql',
		'0002_add_checkout_session.sql',
		'0003_orders_status_values.sql',
		'0004_stripe_events_and_refunds.sql',
		'0005_inventory.sql',
		'0006_demo_stock.sql',
	]);
	await applyD1Migrations(db, env.TEST_MIGRATIONS.slice(0, 5));
	before = await schema();
	await applyD1Migrations(db, env.TEST_MIGRATIONS.slice(0, 6));
});

describe('migrations/0006', () => {
	it('在庫：SD0516（09）は 1、446SD（08）は 0、550SD（10）と SG2540（11）は 5 に戻し、ほかは 5 のまま', async () => {
		const rows = (await db.prepare('SELECT product_id, stock FROM inventory ORDER BY product_id').all<{ product_id: string; stock: number }>()).results;
		expect(Object.fromEntries(rows.map((r) => [r.product_id, r.stock]))).toEqual({
			'01': 5, '02': 5, '03': 5, '04': 5, '05': 5, '06': 5, '07': 5, '08': 0, '09': 1, '10': 5, '11': 5,
		});
	});

	it('在庫 1 と 0 の商品は販売中（注文できる）。型番は SD0516 と 446SD', () => {
		const byId = new Map(products.map((p) => [p.id, p]));
		expect([byId.get('09')?.model, byId.get('09')?.is_on_sale]).toEqual(['SD0516', true]);
		expect([byId.get('08')?.model, byId.get('08')?.is_on_sale]).toEqual(['446SD', true]);
	});

	it('表・索引の定義は変えない（行の値だけ）', async () => {
		expect(await schema()).toEqual(before);
	});
});
