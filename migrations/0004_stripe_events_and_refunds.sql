-- Stripe の webhook（PR #28）。表を足すだけ（今ある表は変えない）

-- 処理したイベント。同じイベントが 2 回届いても 1 回だけ処理する（状態の変更と同じ batch で入れる）
CREATE TABLE stripe_events (
	event_id TEXT PRIMARY KEY, -- evt_...
	type TEXT NOT NULL, -- checkout.session.completed など
	order_id TEXT, -- セッションの注文ID（読めなかったときは NULL）
	result TEXT NOT NULL, -- paid・expired・refunded・ignored など（何をしたか）
	received_at INTEGER NOT NULL -- UNIX 秒
);

-- 返金の記録（すでに支払い済みの注文に、別のセッションの支払いが来たとき）
-- 注文の表を作り直すときに縛られないよう、外部キーは付けない（注文は消さないので、order_id はそのまま残る）
CREATE TABLE refunds (
	refund_id TEXT PRIMARY KEY, -- re_...
	order_id TEXT NOT NULL,
	checkout_session_id TEXT NOT NULL, -- 返金した支払いのセッション（cs_...）
	payment_intent_id TEXT NOT NULL UNIQUE, -- pi_... 。1 つの支払いは 1 回だけ返金する
	amount INTEGER NOT NULL, -- 円
	currency TEXT NOT NULL,
	reason TEXT NOT NULL, -- duplicate_payment
	event_id TEXT NOT NULL, -- 返金のきっかけになったイベント
	created_at INTEGER NOT NULL -- UNIX 秒
);

CREATE INDEX refunds_order_id ON refunds (order_id);
