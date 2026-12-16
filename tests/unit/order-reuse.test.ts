// src/lib/order-reuse.ts の単体テスト（支払い待ちの注文を使い回すか。PR #32）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sameOrderContents, type OrderContents } from '../../src/lib/order-reuse.ts';

const shipping = { name: '山田 太郎', postalCode: '100-0001', prefecture: '東京都', city: '千代田区', address: '千代田1', tel: '090-0000-0000' };
const base: OrderContents = {
	items: [
		{ productId: '01', quantity: 2 },
		{ productId: '02', quantity: 1 },
	],
	shipping,
	total: 5000,
};

test('同じ中身・配送先・合計なら同じ（商品の並び順は見ない）', () => {
	assert.equal(sameOrderContents(base, { ...base, items: [...base.items].reverse() }), true);
});

test('数・商品・配送先・合計のどれかが違えば違う', () => {
	assert.equal(
		sameOrderContents(base, {
			...base,
			items: [
				{ productId: '01', quantity: 1 },
				{ productId: '02', quantity: 1 },
			],
		}),
		false,
	);
	assert.equal(sameOrderContents(base, { ...base, items: [{ productId: '01', quantity: 2 }] }), false);
	assert.equal(sameOrderContents(base, { ...base, shipping: { ...shipping, tel: '090-0000-0001' } }), false);
	assert.equal(sameOrderContents(base, { ...base, total: 5001 }), false);
});

test('個人情報を消した注文（配送先が null）は同じとみなさない', () => {
	assert.equal(sameOrderContents({ ...base, shipping: null }, base), false);
});
