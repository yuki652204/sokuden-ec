// src/lib/cart.ts の単体テスト（npm run test:unit。Node の node:test で動かす）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	CART_STORAGE_KEY,
	QUANTITY_MAX,
	addToCart,
	countItems,
	createCatalog,
	includedTax,
	loadCart,
	parseCart,
	parseQuantity,
	priceCart,
	removeFromCart,
	sanitizeCart,
	saveCart,
	serializeCart,
	setQuantity,
	type CartStorage,
} from '../../src/lib/cart.ts';

const catalog = createCatalog([
	{ id: '01', price_yen: 2980 },
	{ id: '02', price_yen: 2980 },
	{ id: '03', price_yen: 1500 },
]);

/** localStorage の代わり */
const memoryStorage = (initial: Record<string, string> = {}): CartStorage & { data: Record<string, string> } => {
	const data = { ...initial };
	return { data, getItem: (k) => (k in data ? data[k] : null), setItem: (k, v) => void (data[k] = v) };
};

test('同じ商品を足すと数量を合算する', () => {
	let r = addToCart([], '01', 2, catalog);
	assert.deepEqual(r.lines, [{ id: '01', quantity: 2 }]);
	assert.equal(r.added, 2);
	r = addToCart(r.lines, '02', 1, catalog);
	r = addToCart(r.lines, '01', 3, catalog);
	assert.deepEqual(r.lines, [{ id: '01', quantity: 5 }, { id: '02', quantity: 1 }]);
	assert.equal(r.added, 3);
	assert.equal(r.rejected, 0);
	assert.equal(r.quantity, 5);
	assert.equal(countItems(r.lines), 6);
});

test('1 商品 10 まで。超える分は足さず、足さなかった数を返す', () => {
	let r = addToCart([{ id: '01', quantity: 8 }], '01', 5, catalog);
	assert.deepEqual(r.lines, [{ id: '01', quantity: QUANTITY_MAX }]);
	assert.equal(r.added, 2);
	assert.equal(r.rejected, 3);
	r = addToCart(r.lines, '01', 1, catalog);
	assert.deepEqual(r.lines, [{ id: '01', quantity: 10 }]);
	assert.equal(r.added, 0);
	assert.equal(r.rejected, 1);
	// ちょうど 10 は入る
	assert.deepEqual(addToCart([], '02', 10, catalog).lines, [{ id: '02', quantity: 10 }]);
});

test('0・負の数・小数・11 以上・数でない値は、足さない・変えない', () => {
	for (const q of [0, -1, 1.5, 11, Number.NaN, Infinity]) {
		const r = addToCart([{ id: '01', quantity: 1 }], '01', q, catalog);
		assert.deepEqual(r.lines, [{ id: '01', quantity: 1 }], `add ${q}`);
		assert.equal(r.added, 0);
		assert.deepEqual(setQuantity([{ id: '01', quantity: 1 }], '01', q), [{ id: '01', quantity: 1 }], `set ${q}`);
	}
	assert.deepEqual(setQuantity([{ id: '01', quantity: 1 }], '01', 10), [{ id: '01', quantity: 10 }]);
});

test('入力欄の文字：1〜10 の半角の整数だけを数にする', () => {
	assert.equal(parseQuantity('1'), 1);
	assert.equal(parseQuantity(' 10 '), 10);
	for (const t of ['0', '-1', '1.5', '11', '', 'abc', '1e1', '２', '+3']) assert.equal(parseQuantity(t), null, t);
});

test('ない id は足さず、保存されていても捨てる', () => {
	assert.deepEqual(addToCart([], '99', 1, catalog).lines, []);
	assert.deepEqual(sanitizeCart([{ id: '99', quantity: 1 }, { id: '01', quantity: 1 }], catalog), [{ id: '01', quantity: 1 }]);
});

test('壊れたデータは捨てる（エラーにしない）', () => {
	assert.deepEqual(parseCart('{壊れた', catalog), []);
	assert.deepEqual(parseCart('null', catalog), []);
	assert.deepEqual(parseCart('{"id":"01","quantity":1}', catalog), []);
	assert.deepEqual(parseCart(null, catalog), []);
	assert.deepEqual(
		parseCart(
			JSON.stringify([
				null,
				'01',
				{ id: 1, quantity: 1 },
				{ id: '01' },
				{ id: '01', quantity: '2' },
				{ id: '01', quantity: 0 },
				{ id: '01', quantity: 11 },
				{ id: '01', quantity: 2.5 },
				{ id: '02', quantity: 3, price_yen: 1 },
				{ id: '02', quantity: 5 },
			]),
			catalog,
		),
		// 使えるのは 02 の最初の行だけ。余分な項目（price_yen）は読まない
		[{ id: '02', quantity: 3 }],
	);
});

test('保存するのは id と数量だけ', () => {
	assert.equal(serializeCart([{ id: '01', quantity: 2 }]), '[{"id":"01","quantity":2}]');
	const storage = memoryStorage();
	assert.equal(saveCart(storage, [{ id: '01', quantity: 2 }]), true);
	assert.equal(storage.data[CART_STORAGE_KEY], '[{"id":"01","quantity":2}]');
	assert.deepEqual(loadCart(storage, catalog), [{ id: '01', quantity: 2 }]);
});

test('保存先が使えないときは、読むと空・書くと false（エラーにしない）', () => {
	const broken: CartStorage = {
		getItem: () => {
			throw new Error('SecurityError');
		},
		setItem: () => {
			throw new Error('QuotaExceededError');
		},
	};
	assert.deepEqual(loadCart(broken, catalog), []);
	assert.equal(saveCart(broken, [{ id: '01', quantity: 1 }]), false);
	assert.deepEqual(loadCart(null, catalog), []);
	assert.equal(saveCart(null, []), false);
});

test('削除', () => {
	assert.deepEqual(removeFromCart([{ id: '01', quantity: 1 }, { id: '02', quantity: 2 }], '01'), [{ id: '02', quantity: 2 }]);
});

test('金額：単価 × 数量の合計。価格は商品データから取る', () => {
	const t = priceCart([{ id: '01', quantity: 3 }, { id: '03', quantity: 2 }], catalog);
	assert.deepEqual(t.lines.map((l) => l.amount), [8940, 3000]);
	assert.equal(t.subtotal, 11940);
	assert.equal(t.total, 11940); // 消費税は内訳なので足さない
});

test('消費税：（小計 ＋ 送料）× 10 ÷ 110 の 1 円未満切り捨て（1 個で 343、3 個で 885）', () => {
	assert.equal(priceCart([{ id: '01', quantity: 1 }], catalog).tax, 343); // (2980 + 800) × 10 ÷ 110 = 343.6…
	assert.equal(priceCart([{ id: '01', quantity: 3 }], catalog).tax, 885); // (8940 + 800) × 10 ÷ 110 = 885.4…
	assert.equal(includedTax(1100), 100); // ちょうど割り切れる
	assert.equal(includedTax(0), 0);
	assert.deepEqual(priceCart([], catalog), { lines: [], subtotal: 0, shipping: 0, tax: 0, total: 0 });
});

test('送料は pricing.ts の決まり（10,000 円未満は 800 円、以上は無料）。合計 ＝ 小計 ＋ 送料', () => {
	const t = priceCart([{ id: '01', quantity: 3 }], catalog);
	assert.equal(t.shipping, 800);
	assert.equal(t.total, t.subtotal + t.shipping);
	assert.equal(t.tax, 885);
	const free = priceCart([{ id: '01', quantity: 4 }], catalog); // 11,920 円
	assert.deepEqual({ shipping: free.shipping, total: free.total }, { shipping: 0, total: 11920 });
});
