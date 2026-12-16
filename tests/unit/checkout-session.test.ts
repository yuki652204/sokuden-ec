// src/lib/checkout-session.ts の単体テスト（D1 の注文から Stripe Checkout の中身を組み立てる）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { priceOrder } from '../../src/lib/pricing.ts';
import {
	buildCheckoutLines,
	checkoutExpiresAt,
	checkoutIdempotencyKey,
	checkoutSessionParams,
	isReusableSession,
	type CheckoutItem,
} from '../../src/lib/checkout-session.ts';

const ID = '0b7e6c2a-1f3d-4c5e-9a8b-7d6c5b4a3f21';
const item = (unitPrice: number, quantity: number, productName = 'チェーンソー SD466'): CheckoutItem => ({ productName, unitPrice, quantity, lineAmount: unitPrice * quantity });
/** サーバーが注文を保存するときと同じ計算（src/lib/pricing.ts）で orders の金額を作る */
const orderOf = (items: CheckoutItem[]) => {
	const a = priceOrder(items.map((i) => ({ unitPrice: i.unitPrice, quantity: i.quantity })));
	return { id: ID, subtotal: a.subtotal, shipping: a.shipping, total: a.total };
};
const sum = (lines: Extract<ReturnType<typeof buildCheckoutLines>, { ok: true }>) =>
	lines.lineItems.reduce((s, l) => s + l.price_data.unit_amount * l.quantity, 0) + (lines.shippingOptions?.[0].shipping_rate_data.fixed_amount.amount ?? 0);

test('10,000 円未満：送料 800 円を shipping_options で渡し、明細＋送料が orders の合計と一致する', () => {
	const items = [item(2980, 3)];
	const order = orderOf(items); // 8,940 ＋ 800 ＝ 9,740
	const lines = buildCheckoutLines(order, items);
	assert.ok(lines.ok);
	assert.deepEqual(lines.lineItems, [{ price_data: { currency: 'jpy', unit_amount: 2980, product_data: { name: 'チェーンソー SD466' } }, quantity: 3 }]);
	assert.deepEqual(lines.shippingOptions, [{ shipping_rate_data: { type: 'fixed_amount', fixed_amount: { amount: 800, currency: 'jpy' }, display_name: '送料' } }]);
	assert.equal(sum(lines), 9740);
	assert.equal(lines.total, order.total);
});

test('10,000 円以上：送料なし（shipping_options を付けない）。明細の合計が orders の合計と一致する', () => {
	const items = [item(2980, 3), item(2980, 1, 'チェーンソー SD150')];
	const order = orderOf(items); // 11,920、送料 0
	assert.equal(order.shipping, 0);
	const lines = buildCheckoutLines(order, items);
	assert.ok(lines.ok);
	assert.equal(lines.shippingOptions, undefined);
	assert.equal(lines.lineItems.length, 2);
	assert.equal(sum(lines), 11920);
	assert.equal('shipping_options' in checkoutSessionParams(order, lines, 'https://shop.example', checkoutExpiresAt(1_800_000_000), 'production'), false);
});

test('unit_amount はすべて整数（円に小数はない）。小数・0・負の単価、数量 0 は作らない', () => {
	const items = [item(2980, 99), item(1, 1), item(9999, 2)];
	const lines = buildCheckoutLines(orderOf(items), items);
	assert.ok(lines.ok);
	for (const l of lines.lineItems) assert.ok(Number.isInteger(l.price_data.unit_amount) && l.price_data.unit_amount > 0);
	for (const bad of [item(2980.5, 1), item(0, 1), item(-1, 1), { ...item(2980, 1), quantity: 0, lineAmount: 0 }]) {
		assert.deepEqual(buildCheckoutLines({ id: ID, subtotal: bad.lineAmount, shipping: 800, total: bad.lineAmount + 800 }, [bad]), { ok: false });
	}
});

test('合計が 1 円でも違えば作らない（orders の合計・送料・小計・明細の金額のどれが違っても）', () => {
	const items = [item(2980, 3)];
	const order = orderOf(items);
	assert.deepEqual(buildCheckoutLines({ ...order, total: order.total + 1 }, items), { ok: false });
	assert.deepEqual(buildCheckoutLines({ ...order, total: order.total - 1 }, items), { ok: false });
	assert.deepEqual(buildCheckoutLines({ ...order, shipping: 0 }, items), { ok: false });
	assert.deepEqual(buildCheckoutLines({ ...order, subtotal: order.subtotal + 1, total: order.total + 1 }, items), { ok: false });
	assert.deepEqual(buildCheckoutLines(order, [{ ...items[0], lineAmount: 8941 }]), { ok: false });
	assert.deepEqual(buildCheckoutLines(order, []), { ok: false });
});

test('セッションの中身：mode・カード・日本語・注文ID・戻り先。個人情報と自動の税計算は入れない', () => {
	const items = [item(2980, 3)];
	const order = orderOf(items);
	const lines = buildCheckoutLines(order, items);
	assert.ok(lines.ok);
	const params = checkoutSessionParams(order, lines, 'https://shop.example', checkoutExpiresAt(1_800_000_000), 'production');
	assert.equal(params.mode, 'payment');
	assert.deepEqual(params.allowed_payment_method_types, ['card']);
	assert.equal('payment_method_types' in params, false);
	assert.equal(params.locale, 'ja');
	assert.equal(params.client_reference_id, ID);
	assert.deepEqual(params.metadata, { order_id: ID, environment: 'production' });
	assert.equal(params.success_url, `https://shop.example/checkout/complete/?id=${ID}&session_id={CHECKOUT_SESSION_ID}`);
	assert.equal(params.cancel_url, `https://shop.example/cart/?canceled=${ID}`); // ←で戻ったら、カートがセッションを閉じる（PR #32）
	for (const key of ['automatic_tax', 'shipping_address_collection', 'customer_email', 'phone_number_collection', 'customer_details']) assert.equal(key in params, false, key);
});

test('期限：作成から 30 分以上（Stripe の決まり）になるよう、今から 31 分を超え 32 分以内。同じ分なら同じ値', () => {
	for (const s of [0, 1, 30, 59]) {
		const now = 1_800_000_000 - (1_800_000_000 % 60) + s;
		const ahead = checkoutExpiresAt(now) - now;
		assert.ok(ahead > 31 * 60 && ahead <= 32 * 60, String(ahead));
		assert.equal(checkoutExpiresAt(now) % 60, 0);
	}
	const minute = 1_800_000_000 - (1_800_000_000 % 60);
	assert.equal(checkoutExpiresAt(minute), checkoutExpiresAt(minute + 59));
});

test('使い回し：期限まで 5 分以上あれば使う。5 分未満・保存がなければ使わない', () => {
	const now = 1_800_000_000;
	assert.equal(isReusableSession('cs_1', now + 300, now), true);
	assert.equal(isReusableSession('cs_1', now + 299, now), false);
	assert.equal(isReusableSession(null, now + 3000, now), false);
	assert.equal(isReusableSession('cs_1', null, now), false);
});

test('Idempotency-Key：版の印 v3・注文ID・期限を入れる。作り直すときは前のセッションID も入れる', () => {
	const exp = checkoutExpiresAt(1_800_000_000);
	assert.equal(checkoutIdempotencyKey(ID, null, exp), `checkout:v3:${ID}:${exp}`);
	assert.equal(checkoutIdempotencyKey(ID, 'cs_test_1', exp), `checkout:v3:${ID}:cs_test_1:${exp}`);
	// 2 段決済の前の版のキー（checkout:<注文ID>:<期限>）とは重ならない（引数が違うので、同じキーだと idempotency_error になる）
	assert.notEqual(checkoutIdempotencyKey(ID, null, exp), `checkout:${ID}:${exp}`);
	assert.notEqual(checkoutIdempotencyKey(ID, null, exp), `checkout:v2:${ID}:${exp}`); // 戻り先を変えた前の版（PR #31）とも重ならない
	assert.notEqual(checkoutIdempotencyKey(ID, null, exp), checkoutIdempotencyKey(ID, 'cs_test_1', exp));
});

test('Idempotency-Key：同じ分のうちは同じキー。1 分以上あとは別のキー（期限が変わり、送る中身も変わるため）', () => {
	const minute = 1_800_000_000 - (1_800_000_000 % 60);
	const key = (now: number) => checkoutIdempotencyKey(ID, null, checkoutExpiresAt(now));
	assert.equal(key(minute), key(minute + 59));
	assert.notEqual(key(minute), key(minute + 60));
	assert.notEqual(key(minute + 59), key(minute + 61));
});
