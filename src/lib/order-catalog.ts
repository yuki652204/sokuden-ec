/**
 * 注文に使う商品の一覧（id・名前・税込価格・販売中かどうか）。画面とサーバー（Worker）の両方が使う純粋な関数。
 * 商品データは src/data/products.json。Worker からは JSON をそのまま import して createOrderCatalog に渡す
 * （src/data/products.ts は astro の機能〈import.meta.glob・astro/zod〉を使うため、Worker からは import できない）。
 */

/** 商品の種類（商品名の頭に付ける） */
export const PRODUCT_CATEGORY = 'チェーンソー';

/** 商品名（例：チェーンソー SD466） */
export const productDisplayName = (model: string): string => `${PRODUCT_CATEGORY} ${model}`;

/** products.json の 1 件のうち、注文に使う項目 */
export type RawCatalogProduct = { id: string; model: string; price_yen: number; is_on_sale: boolean };

export type OrderCatalogItem = { id: string; name: string; unitPrice: number; isOnSale: boolean };
export type OrderCatalog = ReadonlyMap<string, OrderCatalogItem>;

export const createOrderCatalog = (raw: readonly RawCatalogProduct[]): OrderCatalog =>
	new Map(raw.map((p) => [p.id, { id: p.id, name: productDisplayName(p.model), unitPrice: p.price_yen, isOnSale: p.is_on_sale }]));
