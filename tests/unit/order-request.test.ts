// src/lib/order-request.ts の単体テスト（POST /api/orders の本文の検査と金額の計算し直し）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOrderCatalog } from '../../src/lib/order-catalog.ts';
import { ORDER_ITEM_ERRORS, parseOrderRequest } from '../../src/lib/order-request.ts';

const catalog = createOrderCatalog([
	{ id: '01', model: 'SD466', price_yen: 2980, is_on_sale: true },
	{ id: '06', model: 'SD150', price_yen: 9999, is_on_sale: true },
	{ id: '10', model: 'SG2530', price_yen: 5000, is_on_sale: false },
]);
const shipping = { name: '速伝 太郎', postalCode: '１００ー０００１', prefecture: '東京都', city: '千代田区', address: '1-2-3', tel: '090-1234-5678' };

test('正しい本文：金額はサーバーの価格で計算し、配送先は正規化した値', () => {
	const r = parseOrderRequest({ items: [{ productId: '01', quantity: 3 }], shipping }, catalog);
	assert.equal(r.ok, true);
	if (!r.ok) return;
	assert.deepEqual(r.order.lines, [{ lineNo: 1, productId: '01', productName: 'チェーンソー SD466', unitPrice: 2980, quantity: 3, lineAmount: 8940 }]);
	assert.deepEqual(r.order.amounts, { subtotal: 8940, shipping: 800, total: 9740, tax: 885 });
	assert.equal(r.order.shipping.postalCode, '100-0001');
	assert.equal(r.order.shipping.tel, '09012345678');
});

test('金額のフィールドは読まない（total・unitPrice・amounts を送っても同じ）', () => {
	const r = parseOrderRequest({ items: [{ productId: '06', quantity: 1, unitPrice: 1, lineAmount: 1 }], shipping, total: 1, amounts: { total: 1 } }, catalog);
	assert.equal(r.ok && r.order.amounts.total, 10799);
	assert.equal(r.ok && r.order.lines[0].unitPrice, 9999);
});

test('数量：0・-1・1.5・100・文字はエラー、1 と 99 は通る', () => {
	for (const quantity of [0, -1, 1.5, 100, '1', null, Number.NaN]) {
		const r = parseOrderRequest({ items: [{ productId: '01', quantity }], shipping }, catalog);
		assert.deepEqual(r, { ok: false, fields: { items: ORDER_ITEM_ERRORS.quantity } }, String(quantity));
	}
	for (const quantity of [1, 99]) assert.equal(parseOrderRequest({ items: [{ productId: '01', quantity }], shipping }, catalog).ok, true);
});

test('行の数：0 行・21 行・配列でないはエラー、20 行は通る形', () => {
	assert.deepEqual(parseOrderRequest({ items: [], shipping }, catalog), { ok: false, fields: { items: ORDER_ITEM_ERRORS.count } });
	assert.deepEqual(parseOrderRequest({ items: {}, shipping }, catalog), { ok: false, fields: { items: ORDER_ITEM_ERRORS.count } });
	const many = Array.from({ length: 21 }, (_, i) => ({ productId: String(i), quantity: 1 }));
	assert.deepEqual(parseOrderRequest({ items: many, shipping }, catalog), { ok: false, fields: { items: ORDER_ITEM_ERRORS.count } });
	// 20 行は行の数では落ちない（この表に 20 商品はないので、商品の理由で落ちる）
	assert.deepEqual(parseOrderRequest({ items: many.slice(0, 20), shipping }, catalog), { ok: false, fields: { items: ORDER_ITEM_ERRORS.unavailable } });
});

test('同じ商品の行が 2 つ・存在しない商品・販売中でない商品はエラー', () => {
	const dup = parseOrderRequest({ items: [{ productId: '01', quantity: 1 }, { productId: '01', quantity: 2 }], shipping }, catalog);
	assert.deepEqual(dup, { ok: false, fields: { items: ORDER_ITEM_ERRORS.duplicate } });
	assert.deepEqual(parseOrderRequest({ items: [{ productId: '99', quantity: 1 }], shipping }, catalog), { ok: false, fields: { items: ORDER_ITEM_ERRORS.unavailable } });
	assert.deepEqual(parseOrderRequest({ items: [{ productId: '10', quantity: 1 }], shipping }, catalog), { ok: false, fields: { items: ORDER_ITEM_ERRORS.unavailable } });
});

test('配送先のエラーは欄の名前と理由だけ（入力した値は入れない）', () => {
	const r = parseOrderRequest({ items: [{ productId: '01', quantity: 1 }], shipping: { ...shipping, tel: '12345', name: '' } }, catalog);
	assert.equal(r.ok, false);
	if (r.ok) return;
	assert.deepEqual(Object.keys(r.fields).sort(), ['name', 'tel']);
	assert.ok(!JSON.stringify(r.fields).includes('12345'));
	// 本文がオブジェクトでない・shipping がないときも落ちない
	const empty = parseOrderRequest(null, catalog);
	assert.equal(empty.ok, false);
	if (!empty.ok) assert.deepEqual(Object.keys(empty.fields).sort(), ['address', 'city', 'items', 'name', 'postalCode', 'prefecture', 'tel']);
});

test('氏名の <img src=x onerror=alert(1)> は文字のまま通る（表示の側で文字として出す）', () => {
	const name = '<img src=x onerror=alert(1)>';
	const r = parseOrderRequest({ items: [{ productId: '01', quantity: 1 }], shipping: { ...shipping, name } }, catalog);
	assert.equal(r.ok && r.order.shipping.name, name);
});
