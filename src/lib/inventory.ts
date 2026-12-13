/**
 * 在庫の表示と、在庫が足りないときの決まり（D1 にも DOM にも触らない純粋な関数）。
 * - 在庫の数を決めるのはサーバー（worker/inventory.ts の DB.batch）。画面の在庫は目安
 * - 在庫 0 は「売り切れ」、1〜2 は「残りわずか」、それ以上は表示しない
 */

/** 「残りわずか」と出す在庫の上限 */
export const LOW_STOCK_MAX = 2;

export type StockLevel = 'sold_out' | 'low' | 'in_stock';

export const stockLevel = (stock: number): StockLevel => (stock <= 0 ? 'sold_out' : stock <= LOW_STOCK_MAX ? 'low' : 'in_stock');

export const STOCK_LABELS = { sold_out: '売り切れ', low: '残りわずか' } as const;

/** 画面に出す言葉。表示しないときは null */
export const stockLabel = (stock: number): string | null => {
	const level = stockLevel(stock);
	return level === 'in_stock' ? null : STOCK_LABELS[level];
};

/** 「お支払いへ」で在庫が足りなかったとき（409）の文 */
export const OUT_OF_STOCK_MESSAGE = '在庫が足りない商品があります';

/** 在庫の CHECK 制約（migrations/0005 の inventory_stock_nonnegative）の名前 */
export const STOCK_CHECK_NAME = 'inventory_stock_nonnegative';

/**
 * D1 のエラーが「在庫の CHECK (stock >= 0) 違反」か。違反なら batch 全体が戻っている。
 * ほかの D1 のエラー（外部キー・一時的な失敗など）は false（409 にしない）
 */
export const isStockShortageError = (error: unknown): boolean =>
	error instanceof Error && error.message.includes('CHECK constraint failed') && error.message.includes(STOCK_CHECK_NAME);

/** 足りない商品（409 の本文の items）。available は読み直した目安の数 */
export type StockShortage = { product_id: string; available: number };

/** GET /api/inventory の本文を読む。形が違えば null */
export const parseInventory = (body: unknown): Map<string, number> | null => {
	if (typeof body !== 'object' || body === null) return null;
	const items = (body as { items?: unknown }).items;
	if (!Array.isArray(items)) return null;
	const stocks = new Map<string, number>();
	for (const item of items) {
		if (typeof item !== 'object' || item === null) return null;
		const { product_id: id, stock } = item as { product_id?: unknown; stock?: unknown };
		if (typeof id !== 'string' || typeof stock !== 'number' || !Number.isSafeInteger(stock) || stock < 0) return null;
		stocks.set(id, stock);
	}
	return stocks;
};

/** 409 の本文から、足りない商品を読む。形が違えば null */
export const parseShortages = (body: unknown): StockShortage[] | null => {
	if (typeof body !== 'object' || body === null || (body as { error?: unknown }).error !== 'out_of_stock') return null;
	const items = (body as { items?: unknown }).items;
	if (!Array.isArray(items)) return null;
	const out: StockShortage[] = [];
	for (const item of items) {
		const { product_id: id, available } = (item ?? {}) as { product_id?: unknown; available?: unknown };
		if (typeof id !== 'string' || typeof available !== 'number' || !Number.isSafeInteger(available) || available < 0) return null;
		out.push({ product_id: id, available });
	}
	return out;
};

/** カートに戻ったときに出す文。例：「在庫が足りない商品があります：550SD（残り 1 点）、SG2540（売り切れ）。数量を減らすか、削除してください」 */
export const shortageMessage = (shortages: readonly StockShortage[], modelOf: (productId: string) => string | undefined): string => {
	const names = shortages
		.map((s) => {
			const model = modelOf(s.product_id);
			if (!model) return null;
			return s.available > 0 ? `${model}（残り ${s.available} 点）` : `${model}（売り切れ）`;
		})
		.filter((name): name is string => name !== null);
	return names.length > 0 ? `${OUT_OF_STOCK_MESSAGE}：${names.join('、')}。数量を減らすか、削除してください` : `${OUT_OF_STOCK_MESSAGE}。数量を減らすか、削除してください`;
};

/** 確認の画面からカートへ、足りない商品を渡すときの sessionStorage の名前 */
export const SHORTAGE_STORAGE_KEY = 'sokuden:stock-shortage';

/** カートで選べる数の上限（在庫と 1 商品の上限の小さい方）。在庫が分からないときは 1 商品の上限 */
export const quantityLimit = (stock: number | undefined, perProductMax: number): number =>
	stock === undefined ? perProductMax : Math.max(0, Math.min(stock, perProductMax));
