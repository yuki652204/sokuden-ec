// src/lib/checkout-complete.ts の単体テスト（完了ページの状態ごとの出し方）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COMPLETE_MESSAGES, COMPLETE_POLL, viewForStatus } from '../../src/lib/checkout-complete.ts';

test('状態ごとの出し方：paid・expired・支払い待ち・見つからない', () => {
	assert.equal(viewForStatus('paid'), 'paid');
	assert.equal(viewForStatus('expired'), 'expired');
	assert.equal(viewForStatus('pending_payment'), 'pending');
	assert.equal(viewForStatus(null), 'pending'); // 通信の失敗はもう一度見る
	assert.equal(viewForStatus('not_found'), 'not_found');
	assert.equal(viewForStatus('refunded'), 'not_found');
});

test('2 段決済：在庫がなくなって取り消した注文（expired ＋ out_of_stock）は、請求がない旨を出す。ほかの理由・ほかの状態では出さない', () => {
	assert.equal(viewForStatus('expired', 'out_of_stock'), 'canceled_out_of_stock');
	assert.equal(viewForStatus('expired', null), 'expired');
	assert.equal(viewForStatus('expired', 'amount_mismatch'), 'expired');
	assert.equal(viewForStatus('paid', 'out_of_stock'), 'paid');
	assert.equal(viewForStatus('pending_payment', 'out_of_stock'), 'pending');
	assert.equal(COMPLETE_MESSAGES.canceledOutOfStock, '在庫がなくなったため、お支払いを取り消しました。カードへの請求はありません');
});

test('見直しは 2 秒おきに最大 5 回', () => {
	assert.deepEqual(COMPLETE_POLL, { intervalMs: 2000, maxRetries: 5 });
});
