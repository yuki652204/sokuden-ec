/** 表示用の価格（桁区切り付き）。例：2980 → "¥2,980" */
export const formatPriceYen = (yen: number): string => `¥${new Intl.NumberFormat('ja-JP').format(yen)}`;
