/**
 * POST /api/orders の本文を検査し、保存する形にする。Worker（とテスト）が使う純粋な関数。
 *
 * - 本文は { items: [{ productId, quantity }], shipping: {…} }。金額のフィールドがあっても読まない
 * - 金額はサーバーの商品データ（税込価格）と pricing.ts で計算し直す
 * - 配送先は shipping.ts の validateShipping（画面と同じ検査）を通し、正規化したあとの値だけを返す
 * - エラーは欄ごとの理由だけ。入力した値そのものは返さない
 */
import { priceOrder, lineAmount, type OrderAmounts } from './pricing.ts';
import { validateShipping, type ShippingAddress } from './shipping.ts';
import type { OrderCatalog } from './order-catalog.ts';

export const ORDER_MAX_LINES = 20;
export const ORDER_QUANTITY_MIN = 1;
export const ORDER_QUANTITY_MAX = 99;

export const ORDER_ITEM_ERRORS = {
	count: `商品は 1〜${ORDER_MAX_LINES} 行で送ってください`,
	shape: '商品の行の形が正しくありません',
	quantity: `数量は ${ORDER_QUANTITY_MIN}〜${ORDER_QUANTITY_MAX} の整数にしてください`,
	duplicate: '同じ商品の行が 2 つあります',
	unavailable: '注文できない商品が含まれています',
} as const;

export type OrderLine = {
	lineNo: number;
	productId: string;
	/** 注文した時点の商品名 */
	productName: string;
	unitPrice: number;
	quantity: number;
	lineAmount: number;
};

export type ParsedOrder = { lines: OrderLine[]; amounts: OrderAmounts; shipping: ShippingAddress };
export type OrderFieldErrors = Record<string, string>;
export type ParseOrderResult = { ok: true; order: ParsedOrder } | { ok: false; fields: OrderFieldErrors };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** items を検査する。エラーは最初の 1 つだけ（どの行かは返さない） */
const parseItems = (items: unknown, catalog: OrderCatalog): { ok: true; lines: OrderLine[] } | { ok: false; reason: string } => {
	if (!Array.isArray(items) || items.length < 1 || items.length > ORDER_MAX_LINES) return { ok: false, reason: ORDER_ITEM_ERRORS.count };
	const seen = new Set<string>();
	const lines: OrderLine[] = [];
	for (const [index, item] of items.entries()) {
		if (!isRecord(item) || typeof item.productId !== 'string') return { ok: false, reason: ORDER_ITEM_ERRORS.shape };
		const { productId, quantity } = item;
		if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < ORDER_QUANTITY_MIN || quantity > ORDER_QUANTITY_MAX) {
			return { ok: false, reason: ORDER_ITEM_ERRORS.quantity };
		}
		if (seen.has(productId)) return { ok: false, reason: ORDER_ITEM_ERRORS.duplicate };
		seen.add(productId);
		const product = catalog.get(productId);
		if (!product || !product.isOnSale) return { ok: false, reason: ORDER_ITEM_ERRORS.unavailable };
		const line = { unitPrice: product.unitPrice, quantity };
		lines.push({ lineNo: index + 1, productId, productName: product.name, unitPrice: product.unitPrice, quantity, lineAmount: lineAmount(line) });
	}
	return { ok: true, lines };
};

export const parseOrderRequest = (body: unknown, catalog: OrderCatalog): ParseOrderResult => {
	const record = isRecord(body) ? body : {};
	const fields: OrderFieldErrors = {};

	const items = parseItems(record.items, catalog);
	if (!items.ok) fields.items = items.reason;

	const shipping = validateShipping(isRecord(record.shipping) ? record.shipping : {});
	if (!shipping.ok) Object.assign(fields, shipping.errors);

	if (!items.ok || !shipping.ok) return { ok: false, fields };
	return { ok: true, order: { lines: items.lines, amounts: priceOrder(items.lines), shipping: shipping.value } };
};
