// src/lib/checkout-complete.ts の単体テスト（完了ページの状態ごとの出し方）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COMPLETE_POLL, viewForStatus } from '../../src/lib/checkout-complete.ts';

test('状態ごとの出し方：paid・expired・支払い待ち・見つからない', () => {
	assert.equal(viewForStatus('paid'), 'paid');
	assert.equal(viewForStatus('expired'), 'expired');
	assert.equal(viewForStatus('pending_payment'), 'pending');
	assert.equal(viewForStatus(null), 'pending'); // 通信の失敗はもう一度見る
	assert.equal(viewForStatus('not_found'), 'not_found');
	assert.equal(viewForStatus('refunded'), 'not_found');
});

test('見直しは 2 秒おきに最大 5 回', () => {
	assert.deepEqual(COMPLETE_POLL, { intervalMs: 2000, maxRetries: 5 });
});
