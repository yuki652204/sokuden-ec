/**
 * 注文手続きのページの行き先。ページを足したら、ここだけを直す。
 * null は「まだない」（移動せず、準備中と伝える）。
 */
export const CHECKOUT_PATHS = {
	cart: '/cart',
	shipping: '/checkout/shipping',
	/** お支払いのページ（Stripe をつなぐまで公開しない） */
	payment: null as string | null,
} as const;

/** 次のページがまだないときに出す文 */
export const PAYMENT_NOT_READY_MESSAGE = 'お支払いのページは準備中です';
