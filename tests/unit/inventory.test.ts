// src/lib/inventory.ts の単体テスト（在庫の表示・409 の読み方・CHECK 違反の見分け方）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	LOW_STOCK_MAX,
	isStockShortageError,
	parseInventory,
	parseShortages,
	quantityLimit,
	shortageMessage,
	stockLabel,
	stockLevel,
} from '../../src/lib/inventory.ts';

test('在庫 0 は「売り切れ」、1〜2 は「残りわずか」、3 以上は表示しない', () => {
	assert.equal(LOW_STOCK_MAX, 2);
	assert.deepEqual([0, 1, 2, 3, 5].map(stockLevel), ['sold_out', 'low', 'low', 'in_stock', 'in_stock']);
	assert.deepEqual([0, 1, 2, 3].map(stockLabel), ['売り切れ', '残りわずか', '残りわずか', null]);
});

test('CHECK (stock >= 0) 違反だけを「在庫が足りない」とみなす。ほかの D1 のエラーは違う', () => {
	assert.equal(isStockShortageError(new Error('D1_ERROR: CHECK constraint failed: inventory_stock_nonnegative: SQLITE_CONSTRAINT')), true);
	assert.equal(isStockShortageError(new Error('D1_ERROR: CHECK constraint failed: inventory_reservations_quantity_positive')), false);
	assert.equal(isStockShortageError(new Error('D1_ERROR: FOREIGN KEY constraint failed: SQLITE_CONSTRAINT')), false);
	assert.equal(isStockShortageError(new Error('D1_ERROR: Network connection lost.')), false);
	assert.equal(isStockShortageError('CHECK constraint failed: inventory_stock_nonnegative'), false);
});

test('GET /api/inventory の本文を読む。形が違えば null', () => {
	assert.deepEqual(parseInventory({ items: [{ product_id: '01', stock: 5 }, { product_id: '11', stock: 0 }] }), new Map([['01', 5], ['11', 0]]));
	assert.equal(parseInventory({ items: [{ product_id: '01', stock: -1 }] }), null);
	assert.equal(parseInventory({ items: [{ product_id: '01', stock: 1.5 }] }), null);
	assert.equal(parseInventory({ items: 'x' }), null);
	assert.equal(parseInventory(null), null);
});

test('409 の本文から足りない商品を読み、カートに出す文を作る', () => {
	const shortages = parseShortages({ error: 'out_of_stock', message: '在庫が足りない商品があります', items: [{ product_id: '09', available: 1 }, { product_id: '08', available: 0 }] });
	assert.deepEqual(shortages, [{ product_id: '09', available: 1 }, { product_id: '08', available: 0 }]);
	assert.equal(parseShortages({ error: 'not_pending_payment' }), null);
	assert.equal(parseShortages({ error: 'out_of_stock', items: [{ product_id: '09', available: -1 }] }), null);
	const models = new Map([['09', 'SD0516'], ['08', '446SD']]);
	assert.equal(
		shortageMessage(shortages ?? [], (id) => models.get(id)),
		'在庫が足りない商品があります：SD0516（残り 1 点）、446SD（売り切れ）。数量を減らすか、削除してください',
	);
	assert.equal(shortageMessage([{ product_id: 'zz', available: 0 }], () => undefined), '在庫が足りない商品があります。数量を減らすか、削除してください');
});

test('カートで選べる数：在庫と 1 商品の上限の小さい方。在庫が分からなければ 1 商品の上限', () => {
	assert.equal(quantityLimit(5, 10), 5);
	assert.equal(quantityLimit(20, 10), 10);
	assert.equal(quantityLimit(0, 10), 0);
	assert.equal(quantityLimit(undefined, 10), 10);
});
