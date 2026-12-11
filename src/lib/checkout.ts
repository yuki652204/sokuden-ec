/**
 * 注文手続きのページの行き先と、画面に出す決まった文。ページを足したら、ここだけを直す。
 */
export const CHECKOUT_PATHS = {
	cart: '/cart',
	shipping: '/checkout/shipping',
	/** 注文内容の確認（サーバーに保存した注文を表示する） */
	review: '/checkout/review/',
	/** お支払いのページ（Stripe をつなぐまで公開しない） */
	payment: null as string | null,
} as const;

/** 確認ページの URL（?id=<注文ID>） */
export const reviewPath = (orderId: string): string => `${CHECKOUT_PATHS.review}?id=${encodeURIComponent(orderId)}`;

/** 注文を送れなかったとき（400 の欄のエラー以外）に出す文 */
export const ORDER_SUBMIT_ERROR_MESSAGE = '送信できませんでした。時間をおいてもう一度お試しください';
