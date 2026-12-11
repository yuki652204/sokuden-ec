// src/lib/order-submit.ts の単体テスト（配送先のページから注文を送るときの決まり）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ORDER_KEY_STORAGE_KEY, clearIdempotencyKey, ensureIdempotencyKey, interpretOrderResponse, orderRequestBody } from '../../src/lib/order-submit.ts';

const K1 = '11111111-1111-4111-8111-111111111111';
const K2 = '22222222-2222-4222-8222-222222222222';
const memory = () => {
	const data = new Map<string, string>();
	return { data, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k) };
};
const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('full'); }, removeItem: () => { throw new Error('denied'); } };

test('Idempotency-Key：最初に 1 回だけ作って保存し、次からは同じキー。消したら新しいキー', () => {
	const storage = memory();
	const fallback = { key: null as string | null };
	const keys = [K1, K2];
	const create = () => keys.shift()!;
	assert.equal(ensureIdempotencyKey(storage, fallback, create), K1);
	assert.equal(storage.data.get(ORDER_KEY_STORAGE_KEY), K1);
	assert.equal(ensureIdempotencyKey(storage, fallback, create), K1);
	clearIdempotencyKey(storage, fallback);
	assert.equal(storage.data.has(ORDER_KEY_STORAGE_KEY), false);
	assert.equal(ensureIdempotencyKey(storage, fallback, create), K2);
});

test('Idempotency-Key：保存された値が UUID でなければ使わない', () => {
	const storage = memory();
	storage.data.set(ORDER_KEY_STORAGE_KEY, 'abc');
	assert.equal(ensureIdempotencyKey(storage, { key: null }, () => K1), K1);
	assert.equal(storage.data.get(ORDER_KEY_STORAGE_KEY), K1);
});

test('Idempotency-Key：sessionStorage が使えない（例外・null）ときは、その画面の間だけ同じキーを持つ', () => {
	for (const storage of [broken, null]) {
		const fallback = { key: null as string | null };
		const keys = [K1, K2];
		assert.equal(ensureIdempotencyKey(storage, fallback, () => keys.shift()!), K1);
		assert.equal(ensureIdempotencyKey(storage, fallback, () => keys.shift()!), K1);
		assert.doesNotThrow(() => clearIdempotencyKey(storage, fallback));
		assert.equal(ensureIdempotencyKey(storage, fallback, () => keys.shift()!), K2);
	}
});

test('送る本文：商品の id と数量、配送先だけ（金額は送らない）', () => {
	const shipping = { name: 'a', postalCode: '100-0001', prefecture: '東京都', city: 'b', address: 'c', tel: '0312345678' };
	assert.deepEqual(orderRequestBody([{ id: '01', quantity: 2, price: 1 } as { id: string; quantity: number }], shipping), { items: [{ productId: '01', quantity: 2 }], shipping });
});

test('返事の分け方：201・200 は成功、400 の配送先の欄はエラー、それ以外は「送信できませんでした」。422 だけキーを作り直す', () => {
	assert.deepEqual(interpretOrderResponse(201, { orderId: K1 }), { kind: 'created', orderId: K1 });
	assert.deepEqual(interpretOrderResponse(200, { orderId: K1 }), { kind: 'created', orderId: K1 });
	assert.deepEqual(interpretOrderResponse(201, { orderId: '../x' }), { kind: 'error', resetKey: false });
	assert.deepEqual(interpretOrderResponse(400, { error: 'validation', fields: { tel: 'x', items: 'y', other: 'z' } }), { kind: 'fields', fields: { tel: 'x' } });
	assert.deepEqual(interpretOrderResponse(400, { error: 'validation', fields: { items: 'y' } }), { kind: 'error', resetKey: false });
	assert.deepEqual(interpretOrderResponse(400, { error: 'invalid_json' }), { kind: 'error', resetKey: false });
	assert.deepEqual(interpretOrderResponse(422, { error: 'idempotency_key_reused' }), { kind: 'error', resetKey: true });
	for (const status of [403, 404, 413, 415, 429, 500]) assert.deepEqual(interpretOrderResponse(status, null), { kind: 'error', resetKey: false });
});
