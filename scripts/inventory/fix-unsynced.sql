-- find-unsynced.sql で見つけたものを直す。
--
-- 1 つずつ動いても壊れない形（wrangler d1 execute --file が全部を 1 つのトランザクションで動かすことに頼らない）：
-- 途中で止まったら、もう一度全部流す。どの文も、何回動いても同じ結果になる（冪等）。
-- find-unsynced.sql が 0 行になるまで流す（戻している間に新しく払われた注文があれば、次の回で直る）。
--
-- 在庫（inventory）と予約の行（inventory_reservations）は 1 つの文では同時に変えられないので、印（updated_at の負の値）で手順をつなぐ：
--   予約の行 updated_at = -1：在庫を引く分（まだ在庫に入れていない）
--   予約の行 updated_at = -3：在庫に戻す分（まだ在庫に入れていない）
--   在庫の行 updated_at = -2：印の付いた分を、もう在庫に入れた（同じ分を二度入れない）
-- 印が残っている間は、find-unsynced.sql の pending_rows・pending_stock に出る。
--
-- 動かすのは、PR #30 を戻している間（古いコードが動き、在庫の表に書かない間）。もう一度出したあとに動かさない
-- （新しいコードが在庫の updated_at を書き換え、印が消えるため）。
-- 在庫が足りない（戻している間に売りすぎた）ときは、4 つ目の文が CHECK (stock >= 0) 違反で止まる（在庫は変わらない）。
-- 在庫を足すかを決め、もう一度全部流す。

-- 1. paid_not_deducted：予約の行を sold にし、「在庫を引く分」の印（-1）を付ける。在庫を入れている途中（-2）の商品は、次の回に回す
INSERT INTO inventory_reservations (order_id, product_id, quantity, status, created_at, updated_at)
	SELECT o.id, i.product_id, SUM(i.quantity), 'sold', CAST(strftime('%s', 'now') AS INTEGER), -1
	FROM orders o JOIN order_items i ON i.order_id = o.id
	LEFT JOIN inventory_reservations r ON r.order_id = o.id AND r.product_id = i.product_id
	WHERE o.status = 'paid' AND (r.status IS NULL OR r.status = 'released')
		AND i.product_id NOT IN (SELECT product_id FROM inventory WHERE updated_at = -2)
		AND EXISTS (SELECT 1 FROM stripe_events e WHERE e.order_id = o.id AND e.result = 'paid'
			AND e.received_at >= (SELECT CAST(strftime('%s', applied_at) AS INTEGER) FROM d1_migrations WHERE name = '0005_inventory.sql'))
	GROUP BY o.id, i.product_id
	ON CONFLICT (order_id, product_id) DO UPDATE SET status = 'sold', quantity = excluded.quantity, updated_at = -1
		WHERE inventory_reservations.status = 'released';

-- 2. paid_still_reserved：sold にする（在庫は引いてあるので、在庫は変えない）
UPDATE inventory_reservations SET status = 'sold', updated_at = CAST(strftime('%s', 'now') AS INTEGER)
	WHERE status = 'reserved' AND order_id IN (SELECT id FROM orders WHERE status = 'paid');

-- 3. closed_still_reserved：released にし、「在庫に戻す分」の印（-3）を付ける。在庫を入れている途中（-2）の商品は、次の回に回す
UPDATE inventory_reservations SET status = 'released', updated_at = -3
	WHERE status = 'reserved'
		AND order_id IN (SELECT id FROM orders WHERE status NOT IN ('paid', 'pending_payment'))
		AND product_id NOT IN (SELECT product_id FROM inventory WHERE updated_at = -2);

-- 4. 印の付いた分を在庫に入れ、在庫の行に「入れた」の印（-2）を付ける。もう -2 の商品には入れない（二度入れない）
UPDATE inventory
	SET stock = stock
			- COALESCE((SELECT SUM(r.quantity) FROM inventory_reservations r WHERE r.product_id = inventory.product_id AND r.updated_at = -1), 0)
			+ COALESCE((SELECT SUM(r.quantity) FROM inventory_reservations r WHERE r.product_id = inventory.product_id AND r.updated_at = -3), 0),
		updated_at = -2
	WHERE updated_at != -2
		AND product_id IN (SELECT product_id FROM inventory_reservations WHERE updated_at IN (-1, -3));

-- 5. 在庫に入れた商品の、予約の行の印を消す
UPDATE inventory_reservations SET updated_at = CAST(strftime('%s', 'now') AS INTEGER)
	WHERE updated_at IN (-1, -3) AND product_id IN (SELECT product_id FROM inventory WHERE updated_at = -2);

-- 6. 予約の行の印が消えた商品の、在庫の行の印を消す
UPDATE inventory SET updated_at = CAST(strftime('%s', 'now') AS INTEGER)
	WHERE updated_at = -2
		AND NOT EXISTS (SELECT 1 FROM inventory_reservations r WHERE r.product_id = inventory.product_id AND r.updated_at IN (-1, -3));
