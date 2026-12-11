/** 表示用の価格（桁区切り付き）。例：2980 → "¥2,980"。カート・配送先・確認ページの金額はすべてこれで出す */
export const formatPriceYen = (yen: number): string => `¥${new Intl.NumberFormat('ja-JP').format(yen)}`;

/** 送料が 0 円のときの表示 */
export const FREE_SHIPPING_LABEL = '無料';

/** 送料の表示：0 円（商品の合計が 10,000 円以上）のときは「無料」、それ以外は「¥800」の形 */
export const formatShippingFeeYen = (yen: number): string => (yen === 0 ? FREE_SHIPPING_LABEL : formatPriceYen(yen));
