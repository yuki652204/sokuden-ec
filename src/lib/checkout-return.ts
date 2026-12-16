/**
 * Stripe の支払い画面の「←」でカート（/cart/?canceled=<注文ID>）に戻ったときの、画面の側の決まり（DOM には触らない。PR #32）。
 * カートは POST /api/orders/:id/checkout/return を呼び、返事で次を決める。どの返事でもカートは出したままにする（行き止まりにしない）
 */

export const RETURN_QUERY_KEY = 'canceled';

/** カートに出す文（role="alert"） */
export const RETURN_MESSAGES = {
	returned: 'お支払いを中断しました。内容を確かめて、もう一度お進みください',
} as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** URL の ?canceled= の注文ID（形が違えば null） */
export const returnedOrderId = (search: string): string | null => {
	const id = new URLSearchParams(search).get(RETURN_QUERY_KEY);
	return id && UUID.test(id) ? id : null;
};

/** 返事ごとにすること。complete：完了ページへ移る。message：カートに文を出す。stay：何も出さずカートのまま */
export type ReturnAction = { kind: 'complete' } | { kind: 'message'; text: string } | { kind: 'stay' };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** サーバーの返事を分ける。払い終わっている（paid・processing）ときだけ完了ページへ。404・5xx・通信の失敗はカートのまま */
export const interpretReturnResponse = (status: number | null, body: unknown): ReturnAction => {
	if (status !== 200 || !isRecord(body)) return { kind: 'stay' };
	if (body.state === 'paid' || body.state === 'processing') return { kind: 'complete' };
	if (body.state === 'returned') return { kind: 'message', text: RETURN_MESSAGES.returned };
	return { kind: 'stay' };
};

/** 配送先のページで「お支払いへ」を押したら、もう払い終わっていた（409 already_paid）ときの注文ID */
export const alreadyPaidOrderId = (status: number, body: unknown): string | null =>
	status === 409 && isRecord(body) && body.error === 'already_paid' && typeof body.orderId === 'string' && UUID.test(body.orderId) ? body.orderId : null;
