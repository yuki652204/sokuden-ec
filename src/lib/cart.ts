/**
 * カートの計算と保存。画面（DOM）には触らない。
 * ブラウザでもサーバーでも同じ計算を使えるよう、商品データと保存先は引数で受け取る。
 *
 * - 保存するのは商品の id と数量だけ。価格や型番は保存せず、毎回、商品データから出す
 * - 壊れたデータ・ない id・範囲外の数量は捨てる（エラーにしない）
 */

/** 消費税率（%）。税の計算はここだけを見る */
export const TAX_RATE_PERCENT = 10;
/** 1 商品の数量の範囲 */
export const QUANTITY_MIN = 1;
export const QUANTITY_MAX = 10;
/** 送料（円・税込）。今は全国一律で無料 */
export const SHIPPING_FEE_YEN = 0;
/** localStorage のキー */
export const CART_STORAGE_KEY = 'sokuden-cart';

/** カートの 1 行（保存する形） */
export type CartLine = { id: string; quantity: number };

/** 計算に使う商品データ（id と税込の単価） */
export type CatalogItem = { id: string; price_yen: number };
export type Catalog = ReadonlyMap<string, CatalogItem>;

/** 保存先（localStorage と同じ形。サーバーやテストでは差し替える） */
export type CartStorage = Pick<Storage, 'getItem' | 'setItem'>;

export const createCatalog = (items: readonly CatalogItem[]): Catalog => new Map(items.map((item) => [item.id, item]));

/** 1〜10 の整数なら true */
export const isValidQuantity = (value: unknown): value is number =>
	typeof value === 'number' && Number.isInteger(value) && value >= QUANTITY_MIN && value <= QUANTITY_MAX;

/** 入力欄の文字を数量にする。1〜10 の整数（半角数字だけ）でなければ null */
export const parseQuantity = (text: string): number | null => {
	const trimmed = text.trim();
	if (!/^\d+$/.test(trimmed)) return null;
	const n = Number(trimmed);
	return isValidQuantity(n) ? n : null;
};

/**
 * 保存されていた値を、使える行だけにする。
 * 配列でない・行の形が違う・ない id・範囲外の数量は捨てる。同じ id が 2 回あれば、最初の行を使う
 */
export const sanitizeCart = (raw: unknown, catalog: Catalog): CartLine[] => {
	if (!Array.isArray(raw)) return [];
	const lines: CartLine[] = [];
	for (const item of raw) {
		if (typeof item !== 'object' || item === null) continue;
		const { id, quantity } = item as Record<string, unknown>;
		if (typeof id !== 'string' || !catalog.has(id)) continue;
		if (!isValidQuantity(quantity)) continue;
		if (lines.some((line) => line.id === id)) continue;
		lines.push({ id, quantity });
	}
	return lines;
};

/** 保存されていた文字列を読む。JSON として読めなければ空のカート */
export const parseCart = (text: string | null, catalog: Catalog): CartLine[] => {
	if (text === null) return [];
	try {
		return sanitizeCart(JSON.parse(text), catalog);
	} catch {
		return [];
	}
};

/** 保存する文字列（id と数量だけ） */
export const serializeCart = (lines: readonly CartLine[]): string =>
	JSON.stringify(lines.map(({ id, quantity }) => ({ id, quantity })));

/** 保存先から読む。読めないときは空のカート */
export const loadCart = (storage: CartStorage | null, catalog: Catalog): CartLine[] => {
	if (!storage) return [];
	try {
		return parseCart(storage.getItem(CART_STORAGE_KEY), catalog);
	} catch {
		return [];
	}
};

/** 保存先に書く。書けたら true */
export const saveCart = (storage: CartStorage | null, lines: readonly CartLine[]): boolean => {
	if (!storage) return false;
	try {
		storage.setItem(CART_STORAGE_KEY, serializeCart(lines));
		return true;
	} catch {
		return false;
	}
};

export type AddResult = {
	lines: CartLine[];
	/** 足せた数 */
	added: number;
	/** 上限（10）を超えるため足さなかった数 */
	rejected: number;
	/** 足した後の、その商品の数量 */
	quantity: number;
};

/**
 * 商品を足す。同じ商品は数量を合算し、10 を超える分は足さない。
 * ない id や範囲外の数量は何もしない（added 0・rejected 0）
 */
export const addToCart = (lines: readonly CartLine[], id: string, quantity: number, catalog: Catalog): AddResult => {
	const current = lines.find((line) => line.id === id)?.quantity ?? 0;
	if (!catalog.has(id) || !isValidQuantity(quantity)) {
		return { lines: [...lines], added: 0, rejected: 0, quantity: current };
	}
	const added = Math.min(quantity, QUANTITY_MAX - current);
	const next = current + added;
	const updated = current > 0 ? lines.map((line) => (line.id === id ? { id, quantity: next } : line)) : [...lines, { id, quantity: next }];
	return { lines: added > 0 ? updated : [...lines], added, rejected: quantity - added, quantity: next };
};

/** 数量を変える。ない行・範囲外の数量は何もしない */
export const setQuantity = (lines: readonly CartLine[], id: string, quantity: number): CartLine[] =>
	isValidQuantity(quantity) ? lines.map((line) => (line.id === id ? { id, quantity } : line)) : [...lines];

/** 行を消す */
export const removeFromCart = (lines: readonly CartLine[], id: string): CartLine[] => lines.filter((line) => line.id !== id);

/** 件数（個数の合計） */
export const countItems = (lines: readonly CartLine[]): number => lines.reduce((sum, line) => sum + line.quantity, 0);

/** 税込の金額にふくまれる消費税（合計 × 税率 ÷ (100 + 税率) の 1 円未満切り捨て） */
export const includedTax = (totalYen: number): number =>
	Math.floor((totalYen * TAX_RATE_PERCENT) / (100 + TAX_RATE_PERCENT));

export type PricedLine = CartLine & { unitPrice: number; amount: number };
export type CartTotals = {
	lines: PricedLine[];
	/** 小計（税込） */
	subtotal: number;
	/** 送料（税込） */
	shipping: number;
	/** うち消費税（合計にふくまれる分。足さない） */
	tax: number;
	/** 合計（税込）＝ 小計 ＋ 送料 */
	total: number;
};

/** 金額を出す。価格は商品データから取る（ない id の行は除く） */
export const priceCart = (lines: readonly CartLine[], catalog: Catalog): CartTotals => {
	const priced = lines.flatMap((line) => {
		const item = catalog.get(line.id);
		return item ? [{ ...line, unitPrice: item.price_yen, amount: item.price_yen * line.quantity }] : [];
	});
	const subtotal = priced.reduce((sum, line) => sum + line.amount, 0);
	// カートが空のときは送料も 0
	const shipping = priced.length > 0 ? SHIPPING_FEE_YEN : 0;
	const total = subtotal + shipping;
	return { lines: priced, subtotal, shipping, tax: includedTax(total), total };
};
