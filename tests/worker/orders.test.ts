// Worker のテスト（npm run test:worker）。Workers のランタイムの中で、ローカルの D1 に migrations/ を当てて動かす
import { createScheduledController } from 'cloudflare:test';
import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import worker from '../../worker/index';
import { createOrderCookieValue } from '../../src/lib/order-cookie';

const ORIGIN = 'https://shop.example';
const SECRET = 'test-order-cookie-secret'; // vitest.config.ts と同じテスト用の値
const DAY = 86400;

const shipping = { name: '速伝 太郎', postalCode: '１００－０００１', prefecture: '東京都', city: '千代田区', address: '1-2-3 速伝ビル 101', tel: '090-1234-5678' };
const validBody = { items: [{ productId: '01', quantity: 3 }], shipping };

type PostOptions = { key?: string | null; origin?: string | null; ip?: string; contentType?: string; headers?: Record<string, string>; raw?: string };

/** テストごとに別の IP にして、回数制限が他のテストとまざらないようにする */
const newIp = () => `203.0.113.${Math.floor(Math.random() * 250) + 1}-${crypto.randomUUID()}`;

const post = (body: unknown, options: PostOptions = {}) => {
	const headers = new Headers({ 'Content-Type': options.contentType ?? 'application/json', 'CF-Connecting-IP': options.ip ?? newIp(), ...options.headers });
	if (options.origin !== null) headers.set('Origin', options.origin ?? ORIGIN);
	if (options.key !== null) headers.set('Idempotency-Key', options.key ?? crypto.randomUUID());
	return exports.default.fetch(new Request(`${ORIGIN}/api/orders`, { method: 'POST', headers, body: options.raw ?? JSON.stringify(body) }));
};

const get = (id: string, cookie?: string, method = 'GET') =>
	exports.default.fetch(new Request(`${ORIGIN}/api/orders/${id}`, { method, headers: cookie ? { Cookie: cookie } : {} }));

/** Set-Cookie から「名前=値」だけを取り出す */
const cookieOf = (response: Response) => (response.headers.get('Set-Cookie') ?? '').split(';')[0];

const counts = async () => {
	const [orders, items, ship] = await env.DB.batch([
		env.DB.prepare('SELECT COUNT(*) AS n FROM orders'),
		env.DB.prepare('SELECT COUNT(*) AS n FROM order_items'),
		env.DB.prepare('SELECT COUNT(*) AS n FROM order_shipping'),
	]);
	return [orders, items, ship].map((r) => (r.results[0] as { n: number }).n);
};

const expectApiHeaders = (response: Response) => {
	expect(response.headers.get('Content-Type')).toBe('application/json');
	expect(response.headers.get('Cache-Control')).toBe('no-store');
};

describe('POST /api/orders', () => {
	it('正しい注文：201、3 つの表に保存、Cookie が付く', async () => {
		const response = await post(validBody);
		expect(response.status).toBe(201);
		expectApiHeaders(response);
		const { orderId } = await response.json<{ orderId: string }>();
		expect(orderId).toMatch(/^[0-9a-f-]{36}$/);
		expect(response.headers.get('Set-Cookie')).toMatch(
			new RegExp(`^__Host-order=${orderId}\\.\\d+\\.[A-Za-z0-9_-]{43}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800$`),
		);
		const order = await env.DB.prepare('SELECT * FROM orders WHERE id = ?1').bind(orderId).first();
		expect(order).toMatchObject({ status: 'pending_payment', subtotal_amount: 8940, shipping_fee: 800, total_amount: 9740, tax_amount: 885, pii_deleted_at: null });
		const items = await env.DB.prepare('SELECT * FROM order_items WHERE order_id = ?1').bind(orderId).all();
		expect(items.results).toEqual([{ order_id: orderId, line_no: 1, product_id: '01', product_name: 'チェーンソー SD466', unit_price: 2980, quantity: 3, line_amount: 8940 }]);
		const ship = await env.DB.prepare('SELECT * FROM order_shipping WHERE order_id = ?1').bind(orderId).first();
		// 正規化したあとの値だけを保存する
		expect(ship).toEqual({ order_id: orderId, name: '速伝 太郎', postal_code: '100-0001', prefecture: '東京都', city: '千代田区', address_line: '1-2-3 速伝ビル 101', tel: '09012345678' });
	});

	it('金額の改ざん（total: 1、unitPrice: 1）：保存された金額はサーバーで計算した値', async () => {
		const body = { items: [{ productId: '01', quantity: 3, unitPrice: 1, lineAmount: 1 }], shipping, total: 1, subtotal: 1, amounts: { total: 1 } };
		const response = await post(body);
		expect(response.status).toBe(201);
		const { orderId } = await response.json<{ orderId: string }>();
		const order = await env.DB.prepare('SELECT subtotal_amount, shipping_fee, total_amount, tax_amount FROM orders WHERE id = ?1').bind(orderId).first();
		expect(order).toEqual({ subtotal_amount: 8940, shipping_fee: 800, total_amount: 9740, tax_amount: 885 });
		const item = await env.DB.prepare('SELECT unit_price, line_amount FROM order_items WHERE order_id = ?1').bind(orderId).first();
		expect(item).toEqual({ unit_price: 2980, line_amount: 8940 });
	});

	it('数量 0・-1・1.5・100、存在しない商品、販売中でない商品、同じ商品の行が 2 つ：400、何も保存されない', async () => {
		const before = await counts();
		const cases = [
			[{ productId: '01', quantity: 0 }],
			[{ productId: '01', quantity: -1 }],
			[{ productId: '01', quantity: 1.5 }],
			[{ productId: '01', quantity: 100 }],
			[{ productId: '99', quantity: 1 }],
			[{ productId: '10', quantity: 1 }], // products.json で is_on_sale: false
			[{ productId: '01', quantity: 1 }, { productId: '01', quantity: 2 }],
		];
		for (const items of cases) {
			const response = await post({ items, shipping });
			expect(response.status, JSON.stringify(items)).toBe(400);
			expectApiHeaders(response);
			const body = await response.json<{ error: string; fields: Record<string, string> }>();
			expect(body.error).toBe('validation');
			expect(Object.keys(body.fields)).toEqual(['items']);
		}
		expect(await counts()).toEqual(before);
	});

	it('配送先のエラー：400 で欄の名前と理由だけ（入力した値は返さない）', async () => {
		const response = await post({ ...validBody, shipping: { ...shipping, tel: '12345', name: '' } });
		expect(response.status).toBe(400);
		const text = await response.text();
		expect(JSON.parse(text)).toEqual({ error: 'validation', fields: { name: '氏名を入力してください', tel: expect.stringContaining('電話番号は') } });
		expect(text).not.toContain('12345');
	});

	it('同じ Idempotency-Key・同じ本文：200 で前の注文、注文は 1 件', async () => {
		const key = crypto.randomUUID();
		const first = await post(validBody, { key });
		expect(first.status).toBe(201);
		const { orderId } = await first.json<{ orderId: string }>();
		const again = await post(validBody, { key });
		expect(again.status).toBe(200);
		expect(await again.json()).toEqual({ orderId });
		expect(cookieOf(again)).toMatch(new RegExp(`^__Host-order=${orderId}\\.`));
		const rows = await env.DB.prepare('SELECT COUNT(*) AS n FROM orders WHERE idempotency_key = ?1').bind(key).first<{ n: number }>();
		expect(rows?.n).toBe(1);
	});

	it('同じ Idempotency-Key・違う本文：422', async () => {
		const key = crypto.randomUUID();
		expect((await post(validBody, { key })).status).toBe(201);
		const changed = await post({ ...validBody, items: [{ productId: '01', quantity: 4 }] }, { key });
		expect(changed.status).toBe(422);
		expectApiHeaders(changed);
	});

	it('Origin が違う・ない：403、何も保存されない', async () => {
		const before = await counts();
		for (const origin of ['https://evil.example', 'http://shop.example', null]) {
			const response = await post(validBody, { origin });
			expect(response.status, String(origin)).toBe(403);
			expectApiHeaders(response);
		}
		expect(await counts()).toEqual(before);
	});

	it('Content-Type が JSON でない：415、本文が 16KB を超える：413、Idempotency-Key がない・UUID でない：400', async () => {
		const before = await counts();
		expect((await post(validBody, { contentType: 'text/plain' })).status).toBe(415);
		expect((await post(validBody, { contentType: 'application/x-www-form-urlencoded' })).status).toBe(415);
		const big = JSON.stringify({ ...validBody, padding: 'x'.repeat(16 * 1024) });
		const tooLarge = await post(null, { raw: big });
		expect(tooLarge.status).toBe(413);
		expectApiHeaders(tooLarge);
		expect((await post(validBody, { key: null })).status).toBe(400);
		expect((await post(validBody, { key: 'not-a-uuid' })).status).toBe(400);
		expect((await post(null, { raw: '{壊れた' })).status).toBe(400);
		expect(await counts()).toEqual(before);
	});

	it('回数制限は CF-Connecting-IP で数える：X-Forwarded-For だけを変えて 11 回送ると、11 回目は 429', async () => {
		const ip = newIp();
		const statuses: number[] = [];
		for (let i = 0; i < 11; i++) {
			// 検査で落ちる本文にして、DB には書かない（回数は検査の前に数える）
			const response = await post({ items: [] }, { ip, headers: { 'X-Forwarded-For': `198.51.100.${i + 1}` } });
			statuses.push(response.status);
		}
		expect(statuses.slice(0, 10).every((s) => s === 400)).toBe(true);
		expect(statuses[10]).toBe(429);
		// 別の CF-Connecting-IP は数えられていない
		expect((await post({ items: [] }, { ip: newIp(), headers: { 'X-Forwarded-For': '198.51.100.1' } })).status).toBe(400);
	});

	it('氏名 <img src=x onerror=alert(1)>：そのままの文字で保存され、GET でもそのまま返る', async () => {
		const name = '<img src=x onerror=alert(1)>';
		const response = await post({ ...validBody, shipping: { ...shipping, name } });
		expect(response.status).toBe(201);
		const { orderId } = await response.json<{ orderId: string }>();
		const row = await env.DB.prepare('SELECT name FROM order_shipping WHERE order_id = ?1').bind(orderId).first<{ name: string }>();
		expect(row?.name).toBe(name);
		const got = await get(orderId, cookieOf(response));
		expect(got.status).toBe(200);
		expect((await got.json<{ shipping: { name: string } }>()).shipping.name).toBe(name);
	});
});

describe('GET /api/orders/:id', () => {
	const create = async (body: unknown = validBody) => {
		const response = await post(body);
		const { orderId } = await response.json<{ orderId: string }>();
		return { orderId, cookie: cookieOf(response) };
	};

	it('Cookie の注文：200 で明細・金額・配送先（HEAD は本文なし）', async () => {
		const { orderId, cookie } = await create();
		const response = await get(orderId, cookie);
		expect(response.status).toBe(200);
		expectApiHeaders(response);
		expect(await response.json()).toMatchObject({
			orderId,
			status: 'pending_payment',
			items: [{ lineNo: 1, productId: '01', productName: 'チェーンソー SD466', unitPrice: 2980, quantity: 3, lineAmount: 8940 }],
			amounts: { subtotal: 8940, shipping: 800, total: 9740, tax: 885 },
			shipping: { name: '速伝 太郎', postalCode: '100-0001', prefecture: '東京都', city: '千代田区', address: '1-2-3 速伝ビル 101', tel: '09012345678' },
		});
		const head = await get(orderId, cookie, 'HEAD');
		expect(head.status).toBe(200);
		expect(await head.text()).toBe('');
	});

	it('別の注文の Cookie で GET（IDOR）：404', async () => {
		const a = await create();
		const b = await create();
		const response = await get(b.orderId, a.cookie);
		expect(response.status).toBe(404);
		expectApiHeaders(response);
		expect(await response.json()).toEqual({ error: 'not_found' });
	});

	it('Cookie なし・署名を 1 文字変更・期限切れ・注文がない：すべて同じ 404', async () => {
		const { orderId, cookie } = await create();
		const value = cookie.slice('__Host-order='.length);
		const tampered = `__Host-order=${value.slice(0, -2)}${value.at(-2) === 'A' ? 'B' : 'A'}${value.at(-1)}`;
		const now = Math.floor(Date.now() / 1000);
		const expired = `__Host-order=${await createOrderCookieValue(SECRET, orderId, now - 8 * DAY)}`;
		const missingId = crypto.randomUUID();
		const missing = `__Host-order=${await createOrderCookieValue(SECRET, missingId, now)}`;
		const responses = [await get(orderId), await get(orderId, tampered), await get(orderId, expired), await get(missingId, missing)];
		for (const response of responses) {
			expect(response.status).toBe(404);
			expect(await response.text()).toBe('{"error":"not_found"}');
		}
		// 比べのため：正しい Cookie なら 200
		expect((await get(orderId, cookie)).status).toBe(200);
	});

	it('個人情報を消した注文：配送先は null', async () => {
		const { orderId, cookie } = await create();
		await env.DB.batch([
			env.DB.prepare('DELETE FROM order_shipping WHERE order_id = ?1').bind(orderId),
			env.DB.prepare('UPDATE orders SET pii_deleted_at = ?2 WHERE id = ?1').bind(orderId, Math.floor(Date.now() / 1000)),
		]);
		const response = await get(orderId, cookie);
		expect(response.status).toBe(200);
		const body = await response.json<{ shipping: unknown; items: unknown[] }>();
		expect(body.shipping).toBeNull();
		expect(body.items).toHaveLength(1);
	});
});

describe('scheduled（7 日で削除）', () => {
	it('8 日前の注文だけ order_shipping が消え、pii_deleted_at が入る。orders と order_items は残る', async () => {
		const now = Math.floor(Date.now() / 1000);
		const insert = (id: string, createdAt: number) => [
			env.DB.prepare(
				"INSERT INTO orders (id, status, subtotal_amount, shipping_fee, total_amount, tax_amount, idempotency_key, request_hash, created_at) VALUES (?1, 'pending_payment', 2980, 800, 3780, 343, ?2, 'h', ?3)",
			).bind(id, crypto.randomUUID(), createdAt),
			env.DB.prepare("INSERT INTO order_items (order_id, line_no, product_id, product_name, unit_price, quantity, line_amount) VALUES (?1, 1, '01', 'チェーンソー SD466', 2980, 1, 2980)").bind(id),
			env.DB.prepare("INSERT INTO order_shipping (order_id, name, postal_code, prefecture, city, address_line, tel) VALUES (?1, '速伝 太郎', '100-0001', '東京都', '千代田区', '1-2-3', '09012345678')").bind(id),
		];
		const old = crypto.randomUUID();
		const recent = crypto.randomUUID();
		await env.DB.batch([...insert(old, now - 8 * DAY), ...insert(recent, now - 6 * DAY)]);

		await worker.scheduled(createScheduledController({ scheduledTime: now * 1000, cron: '0 * * * *' }), env);

		const row = (id: string) =>
			env.DB.batch([
				env.DB.prepare('SELECT pii_deleted_at FROM orders WHERE id = ?1').bind(id),
				env.DB.prepare('SELECT COUNT(*) AS n FROM order_items WHERE order_id = ?1').bind(id),
				env.DB.prepare('SELECT COUNT(*) AS n FROM order_shipping WHERE order_id = ?1').bind(id),
			]);
		const [oldOrder, oldItems, oldShip] = await row(old);
		expect(oldOrder.results).toEqual([{ pii_deleted_at: now }]);
		expect(oldItems.results).toEqual([{ n: 1 }]);
		expect(oldShip.results).toEqual([{ n: 0 }]);
		const [newOrder, newItems, newShip] = await row(recent);
		expect(newOrder.results).toEqual([{ pii_deleted_at: null }]);
		expect(newItems.results).toEqual([{ n: 1 }]);
		expect(newShip.results).toEqual([{ n: 1 }]);
	});
});

describe('/api/health・そのほか', () => {
	it('GET・HEAD は 200（Allow: GET, HEAD）、POST は 405', async () => {
		const fetchHealth = (method: string) => exports.default.fetch(new Request(`${ORIGIN}/api/health`, { method }));
		const getRes = await fetchHealth('GET');
		expect(getRes.status).toBe(200);
		expectApiHeaders(getRes);
		expect(await getRes.json()).toEqual({ ok: true, env: 'production' });
		const head = await fetchHealth('HEAD');
		expect(head.status).toBe(200);
		expectApiHeaders(head);
		const postRes = await fetchHealth('POST');
		expect(postRes.status).toBe(405);
		expect(postRes.headers.get('Allow')).toBe('GET, HEAD');
		expectApiHeaders(postRes);
	});

	it('/api/ のそれ以外は 404 JSON', async () => {
		const response = await exports.default.fetch(new Request(`${ORIGIN}/api/xxx`));
		expect(response.status).toBe(404);
		expectApiHeaders(response);
		expect(await response.json()).toEqual({ error: 'not_found' });
	});
});
