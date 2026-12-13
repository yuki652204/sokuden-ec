-- 2 段決済（PR #31）：completed を受け取ったのに、注文が支払い待ちのままのもの（読むだけ）。
-- 押さえたまま（requires_capture）の支払いを、注文と在庫と突き合わせるときに使う。個人情報は出さない（注文ID・記録・予約だけ）
SELECT
	o.id AS order_id,
	o.status AS order_status,
	o.total_amount,
	o.stripe_checkout_session_id AS session_id,
	e.event_id,
	e.result,
	datetime(e.received_at, 'unixepoch') AS received_utc,
	(SELECT group_concat(r.product_id || ':' || r.quantity || ':' || r.status, ' ') FROM inventory_reservations r WHERE r.order_id = o.id) AS reservations
FROM stripe_events e
JOIN orders o ON o.id = e.order_id
WHERE e.type = 'checkout.session.completed'
	AND o.status = 'pending_payment'
ORDER BY e.received_at;
