/**
 * 完了ページ（/checkout/complete/）の文と、状態ごとの出し方。画面（DOM）には触らない。
 */

export const COMPLETE_MESSAGES = {
	pending: 'お支払いを確認しています',
	paid: 'ご注文ありがとうございました',
	timeout: '確認に時間がかかっています。しばらくしてからこのページを開き直してください',
	expired: 'お支払いの期限が切れたため、ご注文は完了していません',
	canceledOutOfStock: '在庫がなくなったため、お支払いを取り消しました。カードへの請求はありません',
	notFound: 'ご注文が見つかりませんでした',
} as const;

/** 支払い待ちのとき、2 秒おきに最大 5 回見直す */
export const COMPLETE_POLL = { intervalMs: 2000, maxRetries: 5 } as const;

export type CompleteView = 'paid' | 'pending' | 'expired' | 'canceled_out_of_stock' | 'not_found';

/**
 * GET /api/orders/:id の状態から、出すものを決める。
 * null（通信の失敗・5xx）は支払い待ちと同じに扱い、もう一度見る。知らない状態は見つからないと同じに扱う。
 * expired で paymentCanceledReason が out_of_stock なら、在庫がなくなって支払いを取り消した注文（2 段決済。請求はない）
 */
export const viewForStatus = (status: string | null, paymentCanceledReason: string | null = null): CompleteView => {
	if (status === null || status === 'pending_payment') return 'pending';
	if (status === 'paid') return 'paid';
	if (status === 'expired') return paymentCanceledReason === 'out_of_stock' ? 'canceled_out_of_stock' : 'expired';
	return 'not_found';
};
