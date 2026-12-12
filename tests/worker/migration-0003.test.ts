// migrations/0003（orders の作り直し）のテスト。
// 0001・0002 だけを当てた D1 に 3 つの表の行を入れ、0003 を当てた前後で、行・列・索引・外部キーが同じかを確かめる
import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { deleteExpiredPii } from '../../worker/retention';

const db = env.MIGRATION_TEST_DB;
const migrations = env.TEST_MIGRATIONS;
const TABLES = ['orders', 'order_items', 'order_shipping'] as const;
const DAY = 86_400;
const NOW = 1_800_000_000;

const all = async (sql: string) => (await db.prepare(sql).all()).results;

/** 3 つの表の行と、スキーマ（table_info・index_list・foreign_key_list・索引の SQL・トリガー） */
const snapshot = async () => {
	const out: Record<string, unknown> = {};
	for (const t of TABLES) {
		out[`rows ${t}`] = await all(`SELECT * FROM ${t} ORDER BY 1, 2`);
		out[`table_info ${t}`] = await all(`PRAGMA table_info(${t})`);
		out[`index_list ${t}`] = await all(`PRAGMA index_list(${t})`);
		out[`foreign_key_list ${t}`] = await all(`PRAGMA foreign_key_list(${t})`);
	}
	out.indexes = await all("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('orders', 'order_items', 'order_shipping') ORDER BY name");
	out.triggers = await all("SELECT name FROM sqlite_master WHERE type = 'trigger'");
	return out;
};

const order = (id: string, createdAt: number, extra: { pii?: number | null; sid?: string | null; exp?: number | null } = {}) =>
	db
		.prepare(
			"INSERT INTO orders (id, status, subtotal_amount, shipping_fee, total_amount, tax_amount, idempotency_key, request_hash, created_at, pii_deleted_at, stripe_checkout_session_id, stripe_checkout_expires_at) VALUES (?1, 'pending_payment', 8940, 800, 9740, 885, ?2, ?3, ?4, ?5, ?6, ?7)",
		)
		.bind(id, `key-${id}`, `hash-${id}`, createdAt, extra.pii ?? null, extra.sid ?? null, extra.exp ?? null);
const item = (id: string, lineNo: number, quantity: number) =>
	db
		.prepare('INSERT INTO order_items (order_id, line_no, product_id, product_name, unit_price, quantity, line_amount) VALUES (?1, ?2, ?3, ?4, 2980, ?5, ?6)')
		.bind(id, lineNo, '01', 'チェーンソー SD466', quantity, 2980 * quantity);
const shipping = (id: string) =>
	db
		.prepare("INSERT INTO order_shipping (order_id, name, postal_code, prefecture, city, address_line, tel) VALUES (?1, '山田 太郎', '100-0001', '東京都', '千代田区', '千代田1', '090-0000-0000')")
		.bind(id);

describe('migrations/0003（orders の作り直し）', () => {
	it('行・列・索引・外部キーが前後で同じ。CHECK だけが変わり、CASCADE と 7 日で消す処理も前と同じように動く', async () => {
		// 0001・0002 だけを当て、3 つの表に行を入れる
		expect(migrations.slice(0, 3).map((m) => m.name)).toEqual(['0001_create_orders.sql', '0002_add_checkout_session.sql', '0003_orders_status_values.sql']);
		await applyD1Migrations(db, migrations.slice(0, 2));
		await db.batch([
			order('o-recent', NOW - 1 * DAY, { sid: 'cs_test_x', exp: NOW + 1920 }),
			order('o-old', NOW - 8 * DAY),
			order('o-deleted', NOW - 9 * DAY, { pii: NOW - 2 * DAY }),
			item('o-recent', 1, 3),
			item('o-recent', 2, 1),
			item('o-old', 1, 4),
			item('o-deleted', 1, 1),
			shipping('o-recent'),
			shipping('o-old'),
		]);
		// 前は pending_payment 以外を入れられない
		await expect(db.prepare("UPDATE orders SET status = 'paid' WHERE id = 'o-recent'").run()).rejects.toThrow(/CHECK constraint failed/);
		const before = await snapshot();
		const tableSqlBefore = await all("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('orders', 'order_items', 'order_shipping') ORDER BY name");

		await applyD1Migrations(db, migrations.slice(0, 3));
		const after = await snapshot();

		// 件数と全部の列の値、table_info・index_list・foreign_key_list・索引・トリガーが同じ
		expect(after).toEqual(before);
		expect((after['rows orders'] as unknown[]).length).toBe(3);
		expect((after['rows order_items'] as unknown[]).length).toBe(4);
		expect((after['rows order_shipping'] as unknown[]).length).toBe(2);
		expect(await all('PRAGMA foreign_key_check')).toEqual([]);
		// 作り直しの途中の表が残っていない
		expect(await all("SELECT name FROM sqlite_master WHERE name LIKE '%\\_new' ESCAPE '\\'")).toEqual([]);

		// CREATE 文の違いは CHECK（と、RENAME で付いた引用符）だけ
		const tableSqlAfter = await all("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('orders', 'order_items', 'order_shipping') ORDER BY name");
		const normalize = (rows: unknown[]) =>
			(rows as { name: string; sql: string }[]).map(({ name, sql }) => ({
				name,
				sql: sql
					.replaceAll('"', '')
					.replace(/CHECK \(status IN \([^)]*\)\)/, 'CHECK (status ...)')
					.replace(/\s*--[^\n]*/g, '')
					.replace(/,?\s*stripe_checkout_session_id TEXT,\s*stripe_checkout_expires_at INTEGER/, '')
					.replace(/\s+/g, ' '),
			}));
		expect(normalize(tableSqlAfter)).toEqual(normalize(tableSqlBefore));

		// 4 つの値は入り、それ以外は CHECK で弾かれる
		for (const status of ['paid', 'expired', 'refunded', 'pending_payment']) {
			await db.prepare("UPDATE orders SET status = ?1 WHERE id = 'o-recent'").bind(status).run();
			expect(await db.prepare("SELECT status FROM orders WHERE id = 'o-recent'").first('status')).toBe(status);
		}
		await expect(db.prepare("UPDATE orders SET status = 'unknown' WHERE id = 'o-recent'").run()).rejects.toThrow(/CHECK constraint failed/);
		await expect(db.prepare("UPDATE orders SET status = NULL WHERE id = 'o-recent'").run()).rejects.toThrow(/NOT NULL constraint failed/);

		// 7 日で個人情報を消す処理：8 日前の注文の order_shipping だけが消え、pii_deleted_at が入る
		await deleteExpiredPii(db, NOW);
		expect(await all('SELECT id, pii_deleted_at FROM orders ORDER BY id')).toEqual([
			{ id: 'o-deleted', pii_deleted_at: NOW - 2 * DAY },
			{ id: 'o-old', pii_deleted_at: NOW },
			{ id: 'o-recent', pii_deleted_at: null },
		]);
		expect(await all('SELECT order_id FROM order_shipping')).toEqual([{ order_id: 'o-recent' }]);
		expect(await all('SELECT COUNT(*) AS n FROM order_items')).toEqual([{ n: 4 }]);

		// 外部キー：orders を消すと子の行も消える（CASCADE）。親のない子は入れられない
		await db.prepare("DELETE FROM orders WHERE id = 'o-recent'").run();
		expect(await all("SELECT COUNT(*) AS n FROM order_items WHERE order_id = 'o-recent'")).toEqual([{ n: 0 }]);
		expect(await all("SELECT COUNT(*) AS n FROM order_shipping WHERE order_id = 'o-recent'")).toEqual([{ n: 0 }]);
		expect(await all('SELECT COUNT(*) AS n FROM order_items')).toEqual([{ n: 2 }]);
		await expect(item('no-such-order', 1, 1).run()).rejects.toThrow(/FOREIGN KEY constraint failed/);
		expect(await all('PRAGMA foreign_key_check')).toEqual([]);
	});
});
