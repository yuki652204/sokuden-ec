// migrations/0004（stripe_events・refunds を足す）のテスト。今ある 3 つの表は変えない
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

const all = async (sql: string) => (await env.DB.prepare(sql).all()).results;

describe('migrations/0004', () => {
	it('表を 2 つ足すだけ。stripe_events は event_id が主キー、refunds は payment_intent_id が UNIQUE', async () => {
		expect(await all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND name != 'd1_migrations' ORDER BY name")).toEqual([
			{ name: 'order_items' },
			{ name: 'order_shipping' },
			{ name: 'orders' },
			{ name: 'refunds' },
			{ name: 'stripe_events' },
		]);
		const insertEvent = (id: string) => env.DB.prepare("INSERT INTO stripe_events (event_id, type, order_id, result, received_at) VALUES (?1, 't', NULL, 'ignored', 1)").bind(id).run();
		await insertEvent('evt_m4');
		await expect(insertEvent('evt_m4')).rejects.toThrow(/UNIQUE constraint failed/);
		const insertRefund = (id: string) =>
			env.DB.prepare("INSERT INTO refunds (refund_id, order_id, checkout_session_id, payment_intent_id, amount, currency, reason, event_id, created_at) VALUES (?1, 'o', 'cs', 'pi_m4', 1, 'jpy', 'duplicate_payment', 'evt', 1)")
				.bind(id)
				.run();
		await insertRefund('re_m4_1');
		await expect(insertRefund('re_m4_2')).rejects.toThrow(/UNIQUE constraint failed/);
		expect(await all('PRAGMA foreign_key_check')).toEqual([]);
	});
});
