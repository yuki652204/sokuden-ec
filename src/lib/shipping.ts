/**
 * 配送先の入力の検査と保存の形。画面（DOM）には触らない。
 * ブラウザでもサーバーでも同じ検査を使えるよう、文字を受け取って結果を返すだけにする。
 *
 * - 全角の数字とハイフンは半角にそろえる
 * - 郵便番号は「123-4567」の形、電話番号は半角数字だけにして保存する
 */

/** sessionStorage のキー（住所と電話番号は 7 日で消す方針のため、localStorage には置かない） */
export const SHIPPING_STORAGE_KEY = 'sokuden-shipping';

export const PREFECTURES = [
	'北海道', '青森県', '岩手県', '宮城県', '秋田県', '山形県', '福島県',
	'茨城県', '栃木県', '群馬県', '埼玉県', '千葉県', '東京都', '神奈川県',
	'新潟県', '富山県', '石川県', '福井県', '山梨県', '長野県', '岐阜県', '静岡県', '愛知県',
	'三重県', '滋賀県', '京都府', '大阪府', '兵庫県', '奈良県', '和歌山県',
	'鳥取県', '島根県', '岡山県', '広島県', '山口県',
	'徳島県', '香川県', '愛媛県', '高知県',
	'福岡県', '佐賀県', '長崎県', '熊本県', '大分県', '宮崎県', '鹿児島県', '沖縄県',
] as const;

/** 入力の項目（画面の上からの順） */
export const SHIPPING_FIELDS = ['name', 'postalCode', 'prefecture', 'city', 'address', 'tel'] as const;
export type ShippingField = (typeof SHIPPING_FIELDS)[number];
export type ShippingAddress = Record<ShippingField, string>;
export type ShippingErrors = Partial<Record<ShippingField, string>>;
export type ShippingResult = { ok: true; value: ShippingAddress } | { ok: false; errors: ShippingErrors };

/** 文字数の上限（前後の空白を削ったあとの文字数。サロゲートペアの漢字も 1 文字） */
export const SHIPPING_MAX_LENGTH = { name: 40, city: 40, address: 100 } as const;

/** 画面に出す名前（エラー文にも使う） */
export const SHIPPING_LABELS: Record<ShippingField, string> = {
	name: '氏名',
	postalCode: '郵便番号',
	prefecture: '都道府県',
	city: '市区町村',
	address: '番地/建物名',
	tel: '電話番号',
};

export const SHIPPING_ERROR_MESSAGES = {
	postalCode: '郵便番号は 7 桁の数字で入力してください（例：123-4567）',
	tel: '電話番号は 0 から始まる 10 桁か 11 桁の数字で入力してください（例：090-1234-5678）',
	prefecture: '都道府県を選んでください',
} as const;

// ハイフンとして受け付ける文字（全角・長音・ダッシュなど）
const HYPHENS = /[-‐-―−ー－ｰ]/g;

/** 全角の数字を半角に、ハイフンに見える文字を「-」に、前後の空白を消す */
export const toHalfWidth = (text: string): string =>
	text
		.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
		.replace(HYPHENS, '-')
		.trim();

/** 郵便番号を「123-4567」にする。7 桁でなければ null */
export const normalizePostalCode = (text: string): string | null => {
	const m = /^(\d{3})-?(\d{4})$/.exec(toHalfWidth(text));
	return m ? `${m[1]}-${m[2]}` : null;
};

// 11 桁の番号の始まり（携帯電話・IP 電話など）。それ以外の 11 桁と、これで始まる 10 桁は桁が合わない
const ELEVEN_DIGIT_PREFIX = /^0[2-9]0/;

/**
 * 電話番号を半角数字だけにする。0 で始まる 10 桁か 11 桁でなければ null。
 * 090・080・070・050・020 などで始まる番号は 11 桁（「090-1234-567」は 1 桁足りない）
 */
export const normalizeTel = (text: string): string | null => {
	const half = toHalfWidth(text);
	if (!/^[\d-]+$/.test(half)) return null;
	const digits = half.replace(/-/g, '');
	if (!/^0\d{9,10}$/.test(digits)) return null;
	const eleven = ELEVEN_DIGIT_PREFIX.test(digits) && !digits.startsWith('0120');
	return eleven === (digits.length === 11) ? digits : null;
};

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** 入力を検査し、保存する形にそろえる。エラーは項目ごとの文 */
export const validateShipping = (input: Partial<Record<ShippingField, unknown>>): ShippingResult => {
	const errors: ShippingErrors = {};
	const value = {} as ShippingAddress;
	const required = (field: ShippingField) => `${SHIPPING_LABELS[field]}を入力してください`;

	for (const field of ['name', 'city', 'address'] as const) {
		const v = trimSpaces(text(input[field]));
		if (!v) errors[field] = required(field);
		else if ([...v].length > SHIPPING_MAX_LENGTH[field]) errors[field] = `${SHIPPING_LABELS[field]}は ${SHIPPING_MAX_LENGTH[field]} 文字以内で入力してください`;
		else value[field] = v;
	}

	const postal = text(input.postalCode).trim();
	if (!postal) errors.postalCode = required('postalCode');
	else {
		const v = normalizePostalCode(postal);
		if (v) value.postalCode = v;
		else errors.postalCode = SHIPPING_ERROR_MESSAGES.postalCode;
	}

	const prefecture = text(input.prefecture);
	if ((PREFECTURES as readonly string[]).includes(prefecture)) value.prefecture = prefecture;
	else errors.prefecture = SHIPPING_ERROR_MESSAGES.prefecture;

	const telText = text(input.tel).trim();
	if (!telText) errors.tel = required('tel');
	else {
		const v = normalizeTel(telText);
		if (v) value.tel = v;
		else errors.tel = SHIPPING_ERROR_MESSAGES.tel;
	}

	return Object.keys(errors).length === 0 ? { ok: true, value } : { ok: false, errors };
};

/** 前後の空白（全角を含む）を消す */
function trimSpaces(v: string): string {
	return v.replace(/^[\s　]+|[\s　]+$/g, '');
}

/**
 * 保存した入力を読む。保存するのは検査を通った形だけなので、読むときも検査を通ったものだけを返す。
 * 壊れた JSON・古い形・項目の足りないもの・上限を超えたものは null（画面は空の欄で始まる）
 */
export const parseShipping = (stored: string | null): ShippingAddress | null => {
	if (!stored) return null;
	let raw: unknown;
	try {
		raw = JSON.parse(stored);
	} catch {
		return null;
	}
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const result = validateShipping(raw as Record<string, unknown>);
	return result.ok ? result.value : null;
};

/** sessionStorage と同じ形（テストでは偽物を渡す） */
export type ShippingStorage = { getItem(key: string): string | null; setItem(key: string, value: string): void };

/** 保存した入力を読む。storage が使えない・読むと例外のときも null で返す（止めない） */
export const loadShipping = (storage: ShippingStorage | null): ShippingAddress | null => {
	try {
		return parseShipping(storage?.getItem(SHIPPING_STORAGE_KEY) ?? null);
	} catch {
		return null;
	}
};

export type ShippingSubmitResult = { ok: true; value: ShippingAddress; saved: boolean } | { ok: false; errors: ShippingErrors };

/**
 * 送信：検査して、通ったときだけそろえた形で保存する。エラーのときは storage に触らない。
 * 書けないとき（容量・使えないブラウザ）も止めずに saved: false で返す
 */
export const submitShipping = (input: Partial<Record<ShippingField, unknown>>, storage: ShippingStorage | null): ShippingSubmitResult => {
	const result = validateShipping(input);
	if (!result.ok) return result;
	let saved = false;
	try {
		if (storage) {
			storage.setItem(SHIPPING_STORAGE_KEY, JSON.stringify(result.value));
			saved = true;
		}
	} catch {
		saved = false;
	}
	return { ok: true, value: result.value, saved };
};
