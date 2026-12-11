// src/lib/shipping.ts の単体テスト（npm run test:unit）
// 入力の検査・正規化・保存の観点の大半はここで確かめる。画面（エラーの表示・aria-invalid・フォーカス・読み上げ）は tests/shipping.spec.ts
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
	PREFECTURES,
	SHIPPING_ERROR_MESSAGES,
	SHIPPING_FIELDS,
	SHIPPING_MAX_LENGTH,
	SHIPPING_STORAGE_KEY,
	loadShipping,
	normalizePostalCode,
	normalizeTel,
	parseShipping,
	submitShipping,
	toHalfWidth,
	validateShipping,
	type ShippingField,
	type ShippingStorage,
} from '../../src/lib/shipping.ts';

const valid = {
	name: '速伝 太郎',
	postalCode: '100-0001',
	prefecture: '東京都',
	city: '千代田区',
	address: '1-2-3 速伝ビル 101',
	tel: '09012345678',
};

const REQUIRED: Record<ShippingField, string> = {
	name: '氏名を入力してください',
	postalCode: '郵便番号を入力してください',
	prefecture: '都道府県を選んでください',
	city: '市区町村を入力してください',
	address: '番地/建物名を入力してください',
	tel: '電話番号を入力してください',
};

/** 検査してエラーを返す（通ったら空のオブジェクト） */
const errorsOf = (input: Record<string, unknown>) => {
	const r = validateShipping(input);
	return r.ok ? {} : r.errors;
};

/** sessionStorage の偽物。setItem を呼んだ回数を数え、例外を投げさせることもできる */
const fakeStorage = (initial: Record<string, string> = {}, opts: { getThrows?: boolean; setThrows?: boolean } = {}) => {
	const data = new Map(Object.entries(initial));
	let writes = 0;
	const storage: ShippingStorage = {
		getItem: (key) => {
			if (opts.getThrows) throw new Error('SecurityError');
			return data.get(key) ?? null;
		},
		setItem: (key, value) => {
			writes++;
			if (opts.setThrows) throw new Error('QuotaExceededError');
			data.set(key, value);
		},
	};
	return { storage, data, writes: () => writes };
};

test('都道府県は 47 件、重なりなし', () => {
	assert.equal(PREFECTURES.length, 47);
	assert.equal(new Set(PREFECTURES).size, 47);
});

describe('必須', () => {
	test('6 欄それぞれを空にすると、その欄だけがエラー', () => {
		for (const field of SHIPPING_FIELDS) {
			assert.deepEqual(errorsOf({ ...valid, [field]: '' }), { [field]: REQUIRED[field] }, field);
			// 項目そのものがないときも同じ
			const { [field]: _omit, ...rest } = valid;
			assert.deepEqual(errorsOf(rest), { [field]: REQUIRED[field] }, `${field}（項目なし）`);
		}
	});

	test('都道府県が未選択（「選んでください」の値は空）・一覧にない値はエラー', () => {
		for (const prefecture of ['', '東京', 'Tokyo', ' 東京都 ']) {
			assert.deepEqual(errorsOf({ ...valid, prefecture }), { prefecture: REQUIRED.prefecture }, prefecture);
		}
	});

	test('半角・全角の空白だけは、空と同じ（その欄だけがエラー）', () => {
		for (const field of ['name', 'postalCode', 'city', 'address', 'tel'] as const) {
			for (const blank of [' ', '　', ' 　 ', '\t']) {
				assert.deepEqual(errorsOf({ ...valid, [field]: blank }), { [field]: REQUIRED[field] }, `${field}「${blank}」`);
			}
		}
	});
});

describe('正規化', () => {
	test('前後の空白（半角・全角）を削る。間の空白は残す', () => {
		const r = validateShipping({
			name: ' 　速伝 太郎　 ',
			postalCode: '　100-0001 ',
			prefecture: '東京都',
			city: '　千代田区 ',
			address: ' 1-2-3 速伝ビル 101　',
			tel: ' 090-1234-5678　',
		});
		assert.deepEqual(r, { ok: true, value: valid });
	});

	test('ハイフンは ー − ‐ – － を半角の - と同じに扱う（郵便番号・電話番号）', () => {
		for (const hyphen of ['ー', '−', '‐', '–', '－', '-']) {
			assert.equal(toHalfWidth(`1${hyphen}2`), '1-2', `U+${hyphen.codePointAt(0)!.toString(16)}`);
			assert.equal(normalizePostalCode(`100${hyphen}0001`), '100-0001', `郵便番号 ${hyphen}`);
			assert.equal(normalizeTel(`090${hyphen}1234${hyphen}5678`), '09012345678', `電話番号 ${hyphen}`);
		}
	});

	test('全角の数字を半角に。郵便番号は 123-4567、電話番号は数字だけにそろえる', () => {
		assert.equal(normalizePostalCode('１２３４５６７'), '123-4567');
		assert.equal(normalizePostalCode('1234567'), '123-4567');
		assert.equal(normalizeTel('０９０１２３４５６７８'), '09012345678');
		assert.equal(normalizeTel('0312345678'), '0312345678');
	});
});

describe('境界値', () => {
	test('郵便番号：6 桁はエラー、7 桁は通る、8 桁はエラー', () => {
		assert.equal(normalizePostalCode('123456'), null);
		assert.equal(normalizePostalCode('1234567'), '123-4567');
		assert.equal(normalizePostalCode('12345678'), null);
		assert.equal(normalizePostalCode('123-456'), null);
		assert.equal(normalizePostalCode('123-45678'), null);
		assert.deepEqual(errorsOf({ ...valid, postalCode: '123456' }), { postalCode: SHIPPING_ERROR_MESSAGES.postalCode });
	});

	test('電話番号（固定電話）：9 桁はエラー、10 桁は通る、11 桁はエラー', () => {
		for (const [tel, ok] of [['031234567', false], ['0312345678', true], ['03123456789', false], ['06-123-4567', false], ['06-1234-5678', true], ['0466-12-345', false], ['0466-12-3456', true], ['0466-12-34567', false]] as const) {
			assert.equal(normalizeTel(tel), ok ? tel.replace(/-/g, '') : null, tel);
		}
	});

	test('電話番号（携帯・IP 電話 070・080・090・050・020）：10 桁はエラー、11 桁は通る、12 桁はエラー', () => {
		for (const prefix of ['070', '080', '090', '050', '020']) {
			assert.equal(normalizeTel(`${prefix}1234567`), null, `${prefix} 10 桁`);
			assert.equal(normalizeTel(`${prefix}12345678`), `${prefix}12345678`, `${prefix} 11 桁`);
			assert.equal(normalizeTel(`${prefix}123456789`), null, `${prefix} 12 桁`);
		}
		assert.deepEqual(errorsOf({ ...valid, tel: '090-1234-567' }), { tel: SHIPPING_ERROR_MESSAGES.tel });
	});

	test('文字数：上限ちょうどは通り、上限＋1 はその欄だけがエラー（氏名 40・市区町村 40・番地/建物名 100）', () => {
		assert.deepEqual(SHIPPING_MAX_LENGTH, { name: 40, city: 40, address: 100 });
		for (const field of ['name', 'city', 'address'] as const) {
			const max = SHIPPING_MAX_LENGTH[field];
			assert.equal(validateShipping({ ...valid, [field]: 'あ'.repeat(max) }).ok, true, `${field} ${max}`);
			assert.deepEqual(errorsOf({ ...valid, [field]: 'あ'.repeat(max + 1) }), { [field]: `${REQUIRED[field].replace('を入力してください', '')}は ${max} 文字以内で入力してください` }, `${field} ${max + 1}`);
		}
	});

	test('文字数は正規化したあとで数える：前後の空白は数えない。𠮷 などは 1 文字', () => {
		assert.equal(validateShipping({ ...valid, name: `　 ${'あ'.repeat(40)} 　` }).ok, true);
		assert.equal(validateShipping({ ...valid, name: '𠮷'.repeat(40) }).ok, true);
		assert.equal(validateShipping({ ...valid, name: '𠮷'.repeat(41) }).ok, false);
	});
});

describe('異常系', () => {
	test('数字以外を含む郵便番号はエラー', () => {
		for (const bad of ['123-456a', 'abc-defg', '１２３－４５６Ａ', '〒123-4567', '123 4567', '123.4567', '123--4567']) {
			assert.equal(normalizePostalCode(bad), null, bad);
			assert.deepEqual(errorsOf({ ...valid, postalCode: bad }), { postalCode: SHIPPING_ERROR_MESSAGES.postalCode }, bad);
		}
	});

	test('数字以外を含む電話番号はエラー', () => {
		for (const bad of ['090-1234-567a', 'abc', '090 1234 5678', '(03)1234-5678', '+81-90-1234-5678', '090.1234.5678', '０９０－１２３４－５６７Ｘ', '12345']) {
			assert.equal(normalizeTel(bad), null, bad);
			assert.deepEqual(errorsOf({ ...valid, tel: bad }), { tel: SHIPPING_ERROR_MESSAGES.tel }, bad);
		}
	});

	test('文字でない値はエラー（サーバーで受け取ったときも落ちない）', () => {
		const r = validateShipping({ ...valid, tel: 9012345678, prefecture: null, name: ['a'] });
		assert.equal(r.ok, false);
		if (!r.ok) assert.deepEqual(Object.keys(r.errors).sort(), ['name', 'prefecture', 'tel']);
	});
});

describe('保存（sessionStorage）', () => {
	test('検査が通ったら、そろえた形で保存する', () => {
		const { storage, data } = fakeStorage();
		const r = submitShipping({ ...valid, postalCode: '１０００００１', tel: '090-1234-5678' }, storage);
		assert.deepEqual(r, { ok: true, value: valid, saved: true });
		assert.deepEqual(JSON.parse(data.get(SHIPPING_STORAGE_KEY)!), valid);
	});

	test('エラーがあるときは sessionStorage を変えない（前に保存した値も残る）', () => {
		const before = JSON.stringify({ ...valid, name: '前の名前' });
		const { storage, data, writes } = fakeStorage({ [SHIPPING_STORAGE_KEY]: before });
		const r = submitShipping({ ...valid, tel: '12345' }, storage);
		assert.equal(r.ok, false);
		assert.equal(writes(), 0);
		assert.equal(data.get(SHIPPING_STORAGE_KEY), before);
	});

	test('書けないとき（例外）・使えないとき（null）も止まらず、saved: false で返す', () => {
		const { storage } = fakeStorage({}, { setThrows: true });
		assert.deepEqual(submitShipping(valid, storage), { ok: true, value: valid, saved: false });
		assert.deepEqual(submitShipping(valid, null), { ok: true, value: valid, saved: false });
	});

	test('保存した入力を読む：正しいものだけを戻す', () => {
		assert.deepEqual(loadShipping(fakeStorage({ [SHIPPING_STORAGE_KEY]: JSON.stringify(valid) }).storage), valid);
	});

	test('不正な JSON・古い形・足りない・上限を超えたデータは null（止まらず、空の欄で始まる）', () => {
		const cases = [
			'{壊れた',
			'',
			'null',
			'[1,2]',
			'"文字"',
			'123',
			JSON.stringify({ name: '速伝 太郎' }), // 項目が足りない
			JSON.stringify({ name: '速伝 太郎', zip: '1000001', pref: 13, city: '千代田区', street: '1-2-3', phone: '09012345678' }), // 古い項目名
			JSON.stringify({ version: 0, address: valid }), // 入れ子の古い形
			JSON.stringify({ ...valid, tel: 9012345678 }), // 型の違い
			JSON.stringify({ ...valid, name: 'あ'.repeat(41) }), // 上限を超えた
		];
		for (const stored of cases) {
			assert.equal(parseShipping(stored), null, stored);
			assert.equal(loadShipping(fakeStorage({ [SHIPPING_STORAGE_KEY]: stored }).storage), null, stored);
		}
		assert.equal(parseShipping(null), null);
		assert.equal(loadShipping(fakeStorage().storage), null);
		assert.equal(loadShipping(null), null);
		assert.equal(loadShipping(fakeStorage({}, { getThrows: true }).storage), null);
	});
});

describe('セキュリティ', () => {
	test('氏名の <script>alert(1)</script> は、文字のまま検査を通り、文字のまま保存して読み戻す', () => {
		const name = '<script>alert(1)</script>';
		const { storage, data } = fakeStorage();
		const r = submitShipping({ ...valid, name }, storage);
		assert.equal(r.ok && r.value.name, name);
		assert.equal(JSON.parse(data.get(SHIPPING_STORAGE_KEY)!).name, name);
		assert.equal(loadShipping(storage)?.name, name);
	});
});
