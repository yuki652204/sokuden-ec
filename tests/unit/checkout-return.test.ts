// src/lib/checkout-return.ts の単体テスト（←で戻ったときの画面の決まり。PR #32）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alreadyPaidOrderId, interpretReturnResponse, RETURN_MESSAGES, returnedOrderId } from '../../src/lib/checkout-return.ts';
import { completePath } from '../../src/lib/checkout.ts';

const ID = '0b7e6c2a-1f3d-4c5e-9a8b-7d6c5b4a3f21';

test('returnedOrderId：?canceled= の注文ID。形が違えば null', () => {
	assert.equal(returnedOrderId(`?canceled=${ID}`), ID);
	assert.equal(returnedOrderId('?canceled=abc'), null);
	assert.equal(returnedOrderId(''), null);
});

test('interpretReturnResponse：払い終わっていれば完了ページ、閉じたら文、それ以外はカートのまま', () => {
	assert.deepEqual(interpretReturnResponse(200, { state: 'paid' }), { kind: 'complete' });
	assert.deepEqual(interpretReturnResponse(200, { state: 'processing' }), { kind: 'complete' });
	assert.deepEqual(interpretReturnResponse(200, { state: 'returned', expired: false }), { kind: 'message', text: RETURN_MESSAGES.returned });
	for (const [status, body] of [
		[200, { state: 'none' }],
		[200, { state: 'unavailable' }],
		[404, { error: 'not_found' }],
		[500, null],
		[null, null],
	] as const) {
		assert.deepEqual(interpretReturnResponse(status, body), { kind: 'stay' });
	}
});

test('alreadyPaidOrderId：409 already_paid のときだけ', () => {
	assert.equal(alreadyPaidOrderId(409, { error: 'already_paid', orderId: ID }), ID);
	assert.equal(alreadyPaidOrderId(409, { error: 'out_of_stock', orderId: ID }), null);
	assert.equal(alreadyPaidOrderId(200, { error: 'already_paid', orderId: ID }), null);
	assert.equal(alreadyPaidOrderId(409, { error: 'already_paid', orderId: 'x' }), null);
});

test('completePath：完了ページ（?id=）', () => {
	assert.equal(completePath(ID), `/checkout/complete/?id=${ID}`);
});
