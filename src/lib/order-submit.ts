/**
 * 配送先のページから注文を送るときの、画面の側の決まり（DOM には触らない）。
 * - Idempotency-Key は送る前に 1 回だけ作って sessionStorage に置き、成功したら消す
 * - サーバーの返事を「成功／欄のエラー／そのほか」に分ける
 */
import type { ShippingAddress, ShippingField } from './shipping.ts';
import { SHIPPING_FIELDS } from './shipping.ts';

export const ORDER_KEY_STORAGE_KEY = 'sokuden-order-idempotency-key';

export type KeyStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 送る前の Idempotency-Key。前に作ったもの（送れたか分からないまま残ったもの）があれば、それを使う。
 * storage が使えないときは、その画面の間だけ持つ（fallback に入れる）
 */
export const ensureIdempotencyKey = (storage: KeyStorage | null, fallback: { key: string | null }, create: () => string = () => crypto.randomUUID()): string => {
	try {
		const saved = storage?.getItem(ORDER_KEY_STORAGE_KEY);
		if (saved && UUID.test(saved)) return saved;
	} catch {
		// 読めないときは fallback
	}
	if (fallback.key) return fallback.key;
	const key = create();
	fallback.key = key;
	try {
		storage?.setItem(ORDER_KEY_STORAGE_KEY, key);
	} catch {
		// 書けないときは fallback だけ
	}
	return key;
};

/** 成功したとき（と、同じキーを二度と使えないとき）に消す */
export const clearIdempotencyKey = (storage: KeyStorage | null, fallback: { key: string | null }): void => {
	fallback.key = null;
	try {
		storage?.removeItem(ORDER_KEY_STORAGE_KEY);
	} catch {
		// 消せなくても止めない
	}
};

/** 送る本文。金額は送らない（サーバーが計算する） */
export const orderRequestBody = (lines: readonly { id: string; quantity: number }[], shipping: ShippingAddress) => ({
	items: lines.map((line) => ({ productId: line.id, quantity: line.quantity })),
	shipping,
});

export type OrderSubmitOutcome =
	| { kind: 'created'; orderId: string }
	/** 配送先の欄のエラー（画面の欄に出す） */
	| { kind: 'fields'; fields: Partial<Record<ShippingField, string>> }
	/** そのほか（「送信できませんでした…」を出す）。resetKey のときは次に新しいキーで送る */
	| { kind: 'error'; resetKey: boolean };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** サーバーの返事を分ける */
export const interpretOrderResponse = (status: number, body: unknown): OrderSubmitOutcome => {
	if ((status === 201 || status === 200) && isRecord(body) && typeof body.orderId === 'string' && UUID.test(body.orderId)) {
		return { kind: 'created', orderId: body.orderId };
	}
	if (status === 400 && isRecord(body) && body.error === 'validation' && isRecord(body.fields)) {
		const fields: Partial<Record<ShippingField, string>> = {};
		for (const field of SHIPPING_FIELDS) {
			const reason = body.fields[field];
			if (typeof reason === 'string') fields[field] = reason;
		}
		// 配送先の欄にないエラー（商品の行など）だけのときは「そのほか」
		if (Object.keys(fields).length > 0) return { kind: 'fields', fields };
	}
	// 同じキーで違う本文（422）は、そのキーを二度と使えない
	return { kind: 'error', resetKey: status === 422 };
};
