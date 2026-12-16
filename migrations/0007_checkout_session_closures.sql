-- ←で戻ったとき（cancel_url）に閉じた Stripe のセッション（PR #32）。表を足すだけ（今ある表は変えない）
-- 戻ったときは、注文を支払い待ちのまま残し、注文に記録したセッション ID を消す（あとから届く expired の知らせを古いセッションとして無視し、
-- 古いセッションで払われた分は二重の支払いとして取り消すため）。消したセッション ID をここに残し、次のセッションの Idempotency-Key に使う
-- （残さないと、同じ分のうちに押し直したとき、最初のセッションと同じ鍵になり、Stripe が閉じたセッションを返す）
-- orders の行は消さない（個人情報の削除は order_shipping だけを消す）ので、外部キーで縛ってよい
CREATE TABLE checkout_session_closures (
	session_id TEXT PRIMARY KEY, -- cs_...（閉じたセッション）
	order_id TEXT NOT NULL REFERENCES orders (id), -- そのセッションの注文
	closed_at INTEGER NOT NULL -- UNIX 秒
);

CREATE INDEX checkout_session_closures_order_id ON checkout_session_closures (order_id, closed_at);
