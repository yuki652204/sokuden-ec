// src/lib/webhook-decision.ts の単体テスト（webhook のイベントで注文をどうするか）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideWebhookAction, isOwnEnvironment, summarizeSession, type OrderForWebhook, type SessionEventSummary } from '../../src/lib/webhook-decision.ts';

const ORDER = 'o-1';
const ev = (type: string, extra: Partial<SessionEventSummary> = {}): SessionEventSummary => ({
	type,
	sessionId: 'cs_A',
	orderId: ORDER,
	environment: 'production',
	paymentStatus: 'paid',
	amountTotal: 9740,
	currency: 'jpy',
	paymentIntentId: 'pi_A',
	...extra,
});
const order = (extra: Partial<OrderForWebhook> = {}): OrderForWebhook => ({ status: 'pending_payment', totalAmount: 9740, sessionId: 'cs_A', ...extra });

test('completed（paid）・async_payment_succeeded：注文とセッションが合い、金額と通貨が同じなら paid', () => {
	assert.deepEqual(decideWebhookAction(ev('checkout.session.completed'), order()), { kind: 'paid', paymentIntentId: 'pi_A' });
	assert.deepEqual(decideWebhookAction(ev('checkout.session.async_payment_succeeded', { paymentStatus: 'paid' }), order()), { kind: 'paid', paymentIntentId: 'pi_A' });
});

test('completed（unpaid）は何もしない', () => {
	assert.deepEqual(decideWebhookAction(ev('checkout.session.completed', { paymentStatus: 'unpaid' }), order()), { kind: 'ignore', reason: 'unpaid' });
});

test('金額か通貨が違えば paid にしない（1 円でも）', () => {
	assert.deepEqual(decideWebhookAction(ev('checkout.session.completed', { amountTotal: 9741 }), order()), { kind: 'amount_mismatch' });
	assert.deepEqual(decideWebhookAction(ev('checkout.session.completed', { amountTotal: null }), order()), { kind: 'amount_mismatch' });
	assert.deepEqual(decideWebhookAction(ev('checkout.session.completed', { currency: 'usd' }), order()), { kind: 'amount_mismatch' });
});

test('async_payment_failed・expired：記録したセッションで、支払い待ちなら expired', () => {
	assert.deepEqual(decideWebhookAction(ev('checkout.session.async_payment_failed'), order()), { kind: 'expired' });
	assert.deepEqual(decideWebhookAction(ev('checkout.session.expired', { paymentStatus: 'unpaid' }), order()), { kind: 'expired' });
});

test('古いセッションの expired は無視。paid のあとの expired も無視', () => {
	assert.deepEqual(decideWebhookAction(ev('checkout.session.expired', { sessionId: 'cs_OLD' }), order()), { kind: 'ignore', reason: 'old_session' });
	assert.deepEqual(decideWebhookAction(ev('checkout.session.expired'), order({ status: 'paid' })), { kind: 'ignore', reason: 'already_paid' });
});

test('すでに paid の注文に、別のセッションの支払い：返金する（状態は変えない）', () => {
	assert.deepEqual(decideWebhookAction(ev('checkout.session.completed', { sessionId: 'cs_B', paymentIntentId: 'pi_B' }), order({ status: 'paid' })), {
		kind: 'refund',
		paymentIntentId: 'pi_B',
	});
	// 同じセッションの paid がもう一度来ても、何もしない
	assert.deepEqual(decideWebhookAction(ev('checkout.session.completed'), order({ status: 'paid' })), { kind: 'ignore', reason: 'already_paid' });
});

test('注文ID がない・注文がない・知らないイベントは無視', () => {
	assert.deepEqual(decideWebhookAction(ev('checkout.session.completed', { orderId: null }), order()), { kind: 'ignore', reason: 'no_order_id' });
	assert.deepEqual(decideWebhookAction(ev('checkout.session.completed'), null), { kind: 'ignore', reason: 'order_not_found' });
	assert.deepEqual(decideWebhookAction(ev('payment_intent.succeeded'), order()), { kind: 'ignore', reason: 'unhandled_type' });
});

test('summarizeSession：metadata.order_id と client_reference_id が同じときだけ注文ID を読む。メールアドレスなどは取り出さない', () => {
	const base = { id: 'cs_A', payment_status: 'paid', amount_total: 9740, currency: 'jpy', payment_intent: 'pi_A', customer_details: { email: 'a@example.com' } };
	const s = summarizeSession('checkout.session.completed', { ...base, metadata: { order_id: ORDER, environment: 'preview' }, client_reference_id: ORDER });
	assert.deepEqual(s, {
		type: 'checkout.session.completed',
		sessionId: 'cs_A',
		orderId: ORDER,
		environment: 'preview',
		paymentStatus: 'paid',
		amountTotal: 9740,
		currency: 'jpy',
		paymentIntentId: 'pi_A',
	});
	assert.equal(summarizeSession('x', { ...base, metadata: { order_id: ORDER }, client_reference_id: ORDER }).environment, null);
	assert.equal(summarizeSession('x', { ...base, metadata: { order_id: ORDER }, client_reference_id: 'o-2' }).orderId, null);
	assert.equal(summarizeSession('x', { ...base, metadata: {}, client_reference_id: ORDER }).orderId, null);
	assert.equal(summarizeSession('x', { ...base, metadata: { order_id: ORDER }, client_reference_id: ORDER, payment_intent: { id: 'pi_X' } }).paymentIntentId, 'pi_X');
});

test('isOwnEnvironment：metadata.environment が自分の ENVIRONMENT と同じときだけ true（ないときは false）', () => {
	assert.equal(isOwnEnvironment({ environment: 'production' }, 'production'), true);
	assert.equal(isOwnEnvironment({ environment: 'preview' }, 'production'), false);
	assert.equal(isOwnEnvironment({ environment: 'production' }, 'preview'), false);
	assert.equal(isOwnEnvironment({ environment: null }, 'production'), false);
});
