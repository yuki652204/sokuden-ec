/**
 * 支払い待ちの注文を使い回すかの決まり（PR #32。D1 にも Stripe にも触らない純粋な関数）。
 * カートの中身（商品・数）・配送先・合計が、Cookie の支払い待ちの注文と同じなら、新しい注文を作らずにその注文を使う。
 * 合計も比べるのは、価格が変わった（デプロイで products.json が変わった）ときに、古い価格の注文を使わないため
 */
import type { ShippingAddress } from './shipping.ts';
import { SHIPPING_FIELDS } from './shipping.ts';

export type OrderContents = {
	items: readonly { productId: string; quantity: number }[];
	/** 個人情報を消した注文は null（同じとはみなさない） */
	shipping: ShippingAddress | null;
	total: number;
};

const itemKey = (items: OrderContents['items']): string =>
	[...items]
		.map((item) => `${item.productId}:${item.quantity}`)
		.sort()
		.join(',');

/** 中身（商品・数。並び順は見ない）・配送先・合計が同じか */
export const sameOrderContents = (saved: OrderContents, requested: OrderContents): boolean =>
	saved.shipping !== null &&
	requested.shipping !== null &&
	saved.total === requested.total &&
	itemKey(saved.items) === itemKey(requested.items) &&
	SHIPPING_FIELDS.every((field) => saved.shipping![field] === requested.shipping![field]);
