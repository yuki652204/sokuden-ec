// src/lib/order-retention.ts の単体テスト（個人情報を消す境目）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PII_RETENTION_SECONDS, isPiiExpired, piiCutoff } from '../../src/lib/order-retention.ts';

const NOW = 1_800_000_000;
const DAY = 86400;

test('残す期間は 7 日、境目は「今 − 7 日」', () => {
	assert.equal(PII_RETENTION_SECONDS, 7 * DAY);
	assert.equal(piiCutoff(NOW), NOW - 7 * DAY);
});

test('ちょうど 7 日前は残し、それより 1 秒でも前なら消す', () => {
	assert.equal(isPiiExpired(NOW - 7 * DAY, NOW), false);
	assert.equal(isPiiExpired(NOW - 7 * DAY - 1, NOW), true);
	assert.equal(isPiiExpired(NOW - 8 * DAY, NOW), true);
	assert.equal(isPiiExpired(NOW - 6 * DAY, NOW), false);
});
