/**
 * 金額の決まり。画面（カート・配送先・確認ページ）とサーバー（Worker）の両方が使う純粋な関数。
 *
 * - 価格はすべて税込の整数（円）
 * - 送料：商品の合計（税込）が 10,000 円以上なら 0 円、それ未満なら 800 円（全国一律）
 * - 消費税（内税）：floor((商品の合計 + 送料) × 10 / 110)。注文ごとに 1 回だけ計算する（明細ごとに計算しない）
 */

/** 送料（円、税込） */
export const SHIPPING_FEE = 800;
/** 送料が無料になる、商品の合計（円、税込） */
export const FREE_SHIPPING_THRESHOLD = 10000;
/** 消費税率（%） */
export const TAX_RATE = 10;

/** 明細 1 行（単価は税込） */
export type PricingLine = { unitPrice: number; quantity: number };

export type OrderAmounts = {
	/** 商品の合計（税込） */
	subtotal: number;
	/** 送料（税込） */
	shipping: number;
	/** 合計（税込）＝ 商品の合計 ＋ 送料 */
	total: number;
	/** うち消費税（合計にふくまれる分。足さない） */
	tax: number;
};

/** 送料。商品がない（合計 0 円）ときは 0 円 */
export const shippingFee = (subtotal: number): number =>
	subtotal <= 0 || subtotal >= FREE_SHIPPING_THRESHOLD ? 0 : SHIPPING_FEE;

/** 税込の金額にふくまれる消費税（金額 × 税率 ÷ (100 + 税率) の 1 円未満切り捨て） */
export const includedTax = (totalYen: number): number => Math.floor((totalYen * TAX_RATE) / (100 + TAX_RATE));

/** 明細 1 行の金額 */
export const lineAmount = (line: PricingLine): number => line.unitPrice * line.quantity;

/** 注文の金額。消費税は合計から 1 回だけ出す */
export const priceOrder = (lines: readonly PricingLine[]): OrderAmounts => {
	const subtotal = lines.reduce((sum, line) => sum + lineAmount(line), 0);
	const shipping = shippingFee(subtotal);
	const total = subtotal + shipping;
	return { subtotal, shipping, total, tax: includedTax(total) };
};

/** 確認ページの金額の書き方：3 桁ごとにカンマ、末尾に「円」（例：10,799円） */
export const formatYen = (yen: number): string => `${yen.toLocaleString('ja-JP')}円`;

/** 送料が 0 円のときの表示（カート・確認ページで共通） */
export const FREE_SHIPPING_LABEL = '無料';

/** 送料の表示：0 円のときは「無料」 */
export const formatShippingFee = (yen: number): string => (yen === 0 ? FREE_SHIPPING_LABEL : formatYen(yen));
