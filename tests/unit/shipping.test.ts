// src/lib/shipping.ts の単体テスト（npm run test:unit）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	PREFECTURES,
	SHIPPING_ERROR_MESSAGES,
	normalizePostalCode,
	normalizeTel,
	parseShipping,
	toHalfWidth,
	validateShipping,
} from '../../src/lib/shipping.ts';

const valid = {
	name: '速伝 太郎',
	postalCode: '100-0001',
	prefecture: '東京都',
	city: '千代田区',
	address: '1-2-3 速伝ビル 101',
	tel: '090-1234-5678',
};

test('都道府県は 47 件、重なりなし', () => {
	assert.equal(PREFECTURES.length, 47);
	assert.equal(new Set(PREFECTURES).size, 47);
});

test('全角の数字とハイフンを半角に', () => {
	assert.equal(toHalfWidth('０９０－１２３４ー５６７８'), '090-1234-5678');
	assert.equal(toHalfWidth(' 123‐4567 '), '123-4567');
});

test('郵便番号：「123-4567」「1234567」と全角数字を受け付け、半角の 123-4567 にそろえる', () => {
	assert.equal(normalizePostalCode('123-4567'), '123-4567');
	assert.equal(normalizePostalCode('1234567'), '123-4567');
	assert.equal(normalizePostalCode('１２３－４５６７'), '123-4567');
	assert.equal(normalizePostalCode('１２３４５６７'), '123-4567');
	for (const bad of ['123456', '12345678', '1234-567', '123-45678', 'abc-defg', '', '〒123-4567']) {
		assert.equal(normalizePostalCode(bad), null, bad);
	}
});

test('電話番号：通るもの（半角数字だけにする）', () => {
	assert.equal(normalizeTel('090-1234-5678'), '09012345678');
	assert.equal(normalizeTel('0312345678'), '0312345678');
	assert.equal(normalizeTel('０９０１２３４５６７８'), '09012345678');
	assert.equal(normalizeTel('03-1234-5678'), '0312345678');
	assert.equal(normalizeTel('0120-123-456'), '0120123456');
	assert.equal(normalizeTel('050-1234-5678'), '05012345678');
});

test('電話番号：エラーになるもの', () => {
	for (const bad of ['12345', '090-1234-567', '1234567890', '031234567', '031234567890', '03-1234-567８９', '090 1234 5678', '(03)1234-5678', '', 'abc']) {
		assert.equal(normalizeTel(bad), null, bad);
	}
});

test('検査：正しい入力はそろえた形で返す', () => {
	const r = validateShipping({ ...valid, postalCode: '１０００００１', tel: '０９０１２３４５６７８', name: '　速伝 太郎　' });
	assert.deepEqual(r, { ok: true, value: { ...valid, tel: '09012345678' } });
});

test('検査：空・形の違い・範囲外は項目ごとのエラー', () => {
	const r = validateShipping({ name: ' ', postalCode: '12345', prefecture: '東京', city: '', address: 'a'.repeat(101), tel: '090-1234-567' });
	assert.equal(r.ok, false);
	if (r.ok) return;
	assert.deepEqual(r.errors, {
		name: '氏名を入力してください',
		postalCode: SHIPPING_ERROR_MESSAGES.postalCode,
		prefecture: '都道府県を選んでください',
		city: '市区町村を入力してください',
		address: '番地/建物名は 100 文字以内で入力してください',
		tel: SHIPPING_ERROR_MESSAGES.tel,
	});
	const empty = validateShipping({});
	assert.equal(empty.ok, false);
	if (!empty.ok) assert.equal(empty.errors.tel, '電話番号を入力してください');
});

test('検査：文字でない値はエラー（サーバーで受け取ったときも落ちない）', () => {
	const r = validateShipping({ ...valid, tel: 9012345678 as unknown as string, prefecture: null });
	assert.equal(r.ok, false);
});

test('保存した入力を読む：壊れたデータは捨てる', () => {
	assert.deepEqual(parseShipping(JSON.stringify(valid)), valid);
	assert.deepEqual(parseShipping('{壊れた'), {});
	assert.deepEqual(parseShipping('[1,2]'), {});
	assert.deepEqual(parseShipping(null), {});
	assert.deepEqual(parseShipping('{"name":"a","tel":123,"extra":"x"}'), { name: 'a' });
});
