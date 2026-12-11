/**
 * 個人情報（氏名・住所・電話番号）を消す時期。Worker の scheduled（1 時間ごと）が使う純粋な関数。
 * 作成から 7 日を過ぎた注文の配送先を、次の 1 時間ごとの実行で消す（＝7 日を過ぎてから 1 時間以内）。
 */

/** 個人情報を残す期間（秒） */
export const PII_RETENTION_SECONDS = 7 * 24 * 60 * 60;

/** この時刻（UNIX 秒）より前に作った注文の個人情報を消す */
export const piiCutoff = (nowSeconds: number): number => nowSeconds - PII_RETENTION_SECONDS;

/** 個人情報を消す対象か（作成が「今 − 7 日」より前） */
export const isPiiExpired = (createdAt: number, nowSeconds: number): boolean => createdAt < piiCutoff(nowSeconds);
