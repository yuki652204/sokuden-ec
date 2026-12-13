/**
 * 完了ページ（/checkout/complete/）の文と、状態ごとの出し方。画面（DOM）には触らない。
 */

export const COMPLETE_MESSAGES = {
	pending: 'お支払いを確認しています',
	paid: 'ご注文ありがとうございました',
	timeout: '確認に時間がかかっています。しばらくしてからこのページを開き直してください',
	expired: 'お支払いの期限が切れたため、ご注文は完了していません',
	notFound: 'ご注文が見つかりませんでした',
} as const;

/** 支払い待ちのとき、2 秒おきに最大 5 回見直す */
export const COMPLETE_POLL = { intervalMs: 2000, maxRetries: 5 } as const;

export type CompleteView = 'paid' | 'pending' | 'expired' | 'not_found';

/**
 * GET /api/orders/:id の状態から、出すものを決める。
 * null（通信の失敗・5xx）は支払い待ちと同じに扱い、もう一度見る。知らない状態は見つからないと同じに扱う
 */
export const viewForStatus = (status: string | null): CompleteView => {
	if (status === null || status === 'pending_payment') return 'pending';
	if (status === 'paid') return 'paid';
	if (status === 'expired') return 'expired';
	return 'not_found';
};
