// src/lib/pricing.ts の単体テスト（画面とサーバーの両方が使う金額の決まり）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FREE_SHIPPING_THRESHOLD, SHIPPING_FEE, TAX_RATE, formatShippingFee, formatYen, includedTax, priceOrder, shippingFee } from '../../src/lib/pricing.ts';

test('決まった値：送料 800 円、10,000 円以上で無料、税率 10%', () => {
	assert.equal(SHIPPING_FEE, 800);
	assert.equal(FREE_SHIPPING_THRESHOLD, 10000);
	assert.equal(TAX_RATE, 10);
});

test('境目：商品 9,999 円 → 送料 800、合計 10,799、うち消費税 981', () => {
	assert.deepEqual(priceOrder([{ unitPrice: 9999, quantity: 1 }]), { subtotal: 9999, shipping: 800, total: 10799, tax: 981 });
});

test('境目：商品 10,000 円 → 送料 0、合計 10,000、うち消費税 909', () => {
	assert.deepEqual(priceOrder([{ unitPrice: 10000, quantity: 1 }]), { subtotal: 10000, shipping: 0, total: 10000, tax: 909 });
	assert.deepEqual(priceOrder([{ unitPrice: 2500, quantity: 4 }]), { subtotal: 10000, shipping: 0, total: 10000, tax: 909 });
});

test('送料：商品がない（0 円）ときは 0、1 円以上 10,000 円未満は 800', () => {
	assert.equal(shippingFee(0), 0);
	assert.equal(shippingFee(1), 800);
	assert.equal(shippingFee(9999), 800);
	assert.equal(shippingFee(10000), 0);
	assert.equal(shippingFee(123456), 0);
});

test('消費税は注文ごとに 1 回（明細ごとに切り捨てて足さない）', () => {
	// 明細ごとだと floor(2980×10/110)=270 ×3 = 810。合計から 1 回だと floor((8940+800)×10/110)=885
	const amounts = priceOrder([{ unitPrice: 2980, quantity: 3 }]);
	assert.deepEqual(amounts, { subtotal: 8940, shipping: 800, total: 9740, tax: 885 });
	assert.equal(includedTax(1100), 100);
	assert.equal(includedTax(0), 0);
});

test('表示用：3 桁ごとにカンマと「円」、送料 0 円は「無料」', () => {
	assert.equal(formatYen(10799), '10,799円');
	assert.equal(formatYen(981), '981円');
	assert.equal(formatShippingFee(0), '無料');
	assert.equal(formatShippingFee(800), '800円');
});
