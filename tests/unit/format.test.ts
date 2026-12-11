// src/lib/format.ts の単体テスト（カート・配送先・確認ページで共通の金額の表示）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatPriceYen, formatShippingFeeYen } from '../../src/lib/format.ts';

test('金額：「¥」と 3 桁ごとのカンマ', () => {
	assert.equal(formatPriceYen(10799), '¥10,799');
	assert.equal(formatPriceYen(981), '¥981');
	assert.equal(formatPriceYen(0), '¥0');
});

test('送料：0 円は「無料」、それ以外は金額', () => {
	assert.equal(formatShippingFeeYen(0), '無料');
	assert.equal(formatShippingFeeYen(800), '¥800');
});
