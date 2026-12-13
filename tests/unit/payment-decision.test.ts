// src/lib/payment-decision.ts の単体テスト（2 段決済：読み直した PaymentIntent の状態ごとの決め方）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	amountMatches,
	cancelIdempotencyKey,
	canceledResult,
	cancellationReasonFor,
	captureIdempotencyKey,
	decidePaymentAction,
	isPendingResult,
	isResumableResult,
	pendingCancelReason,
	type PaymentContext,
	type PaymentIntentView,
} from '../../src/lib/payment-decision.ts';

const ctx = (order: Partial<PaymentContext['order']> = {}, session: Partial<Pick<PaymentContext, 'sessionAmountTotal' | 'sessionCurrency'>> = {}): PaymentContext => ({
	sessionId: 'cs_1',
	sessionAmountTotal: 9740,
	sessionCurrency: 'jpy',
	...session,
	order: { status: 'pending_payment', totalAmount: 9740, sessionId: 'cs_1', ...order },
});
const pi = (status: string, fields: Partial<PaymentIntentView> = {}): PaymentIntentView => ({ id: 'pi_1', status, amount: 9740, amountCapturable: status === 'requires_capture' ? 9740 : 0, currency: 'jpy', ...fields });

test('requires_capture：支払い待ち・同じセッション・額が合う → capture', () => {
	assert.deepEqual(decidePaymentAction(ctx(), pi('requires_capture')), { kind: 'capture' });
});

test('requires_capture：paid の注文・別のセッション → 二重の支払いとして cancel（注文は変えない）', () => {
	const dup = { kind: 'cancel', reason: 'duplicate_payment', expireOrder: false };
	assert.deepEqual(decidePaymentAction(ctx({ status: 'paid' }), pi('requires_capture')), dup);
	assert.deepEqual(decidePaymentAction(ctx({ sessionId: 'cs_other' }), pi('requires_capture')), dup);
	assert.deepEqual(decidePaymentAction(ctx({ status: 'paid', sessionId: 'cs_other' }), pi('requires_capture')), dup);
});

test('requires_capture：expired の注文 → cancel（order_closed。注文は変えない）', () => {
	assert.deepEqual(decidePaymentAction(ctx({ status: 'expired' }), pi('requires_capture')), { kind: 'cancel', reason: 'order_closed', expireOrder: false });
});

test('requires_capture：押さえた額・通貨・セッションの額・通貨のどれかが違う → cancel して注文を expired（amount_mismatch）', () => {
	const mismatch = { kind: 'cancel', reason: 'amount_mismatch', expireOrder: true };
	assert.deepEqual(decidePaymentAction(ctx(), pi('requires_capture', { amountCapturable: 9739 })), mismatch);
	assert.deepEqual(decidePaymentAction(ctx(), pi('requires_capture', { currency: 'usd' })), mismatch);
	assert.deepEqual(decidePaymentAction(ctx({}, { sessionAmountTotal: 1 }), pi('requires_capture')), mismatch);
	assert.deepEqual(decidePaymentAction(ctx({}, { sessionAmountTotal: null }), pi('requires_capture')), mismatch);
	assert.deepEqual(decidePaymentAction(ctx({}, { sessionCurrency: 'usd' }), pi('requires_capture')), mismatch);
	assert.equal(amountMatches(ctx(), pi('requires_capture')), true);
});

test('succeeded → 今までの道。canceled → 取り消し済み。processing → やり直し。ほか → 記録だけ', () => {
	assert.deepEqual(decidePaymentAction(ctx(), pi('succeeded')), { kind: 'succeeded' });
	assert.deepEqual(decidePaymentAction(ctx({ status: 'paid' }), pi('succeeded')), { kind: 'succeeded' });
	assert.deepEqual(decidePaymentAction(ctx(), pi('canceled')), { kind: 'canceled' });
	assert.deepEqual(decidePaymentAction(ctx(), pi('processing')), { kind: 'retry' });
	for (const status of ['requires_payment_method', 'requires_action', 'requires_confirmation', 'something_new']) {
		assert.deepEqual(decidePaymentAction(ctx(), pi(status)), { kind: 'ignore', reason: 'unexpected_pi_status' });
	}
});

test('cancel はいつも requires_capture のときだけ（ほかの状態では cancel を決めない）', () => {
	for (const status of ['succeeded', 'canceled', 'processing', 'requires_action', 'requires_payment_method']) {
		for (const order of [{}, { status: 'paid' }, { sessionId: 'cs_other' }]) {
			assert.notEqual(decidePaymentAction(ctx(order), pi(status, { amountCapturable: 1 })).kind, 'cancel');
		}
	}
});

test('Idempotency-Key：capture:<pi>・cancel:<pi>', () => {
	assert.equal(captureIdempotencyKey('pi_abc'), 'capture:pi_abc');
	assert.equal(cancelIdempotencyKey('pi_abc'), 'cancel:pi_abc');
});

test('記録の名前と Stripe の cancellation_reason', () => {
	assert.equal(canceledResult('out_of_stock'), 'canceled:out_of_stock');
	assert.equal(canceledResult('amount_mismatch'), 'amount_mismatch');
	assert.equal(canceledResult('duplicate_payment'), 'canceled:duplicate_payment');
	assert.equal(cancellationReasonFor('duplicate_payment'), 'duplicate');
	assert.equal(cancellationReasonFor('out_of_stock'), 'abandoned');
	assert.equal(cancellationReasonFor('amount_mismatch'), 'abandoned');
});

test('続きから進める記録', () => {
	assert.equal(isPendingResult('capture_pending'), true);
	assert.equal(isPendingResult('cancel_pending:out_of_stock'), true);
	assert.equal(isPendingResult('paid'), false);
	assert.equal(isPendingResult(null), false);
	assert.equal(pendingCancelReason('cancel_pending:amount_mismatch'), 'amount_mismatch');
	assert.equal(pendingCancelReason('cancel_pending:unknown'), null);
	assert.equal(pendingCancelReason('capture_pending'), null);
	assert.equal(isResumableResult('ignored:unpaid'), true);
	assert.equal(isResumableResult('ignored:unexpected_pi_status'), true);
	assert.equal(isResumableResult('paid'), false);
	assert.equal(isResumableResult('canceled:out_of_stock'), false);
});
