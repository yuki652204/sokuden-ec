-- find-unsynced.sql で見つけたものを直す。5 つの文は 1 回の batch で動かすこと（途中で失敗したら全部戻る）。
-- 在庫が足りない（戻している間に売りすぎた）ときは、1 つ目の文が CHECK (stock >= 0) 違反で失敗し、何も変わらない。
-- 支払い待ち（pending_payment）の reserved は直さない（もう一度出したあと、webhook と掃除の cron が決める）。

-- 1. paid_not_deducted：在庫を引く
UPDATE inventory
	SET stock = stock - (
			SELECT SUM(i.quantity) FROM order_items i JOIN orders o ON o.id = i.order_id
			LEFT JOIN inventory_reservations r ON r.order_id = o.id AND r.product_id = i.product_id
			WHERE i.product_id = inventory.product_id AND o.status = 'paid' AND (r.status IS NULL OR r.status = 'released')
				AND EXISTS (SELECT 1 FROM stripe_events e WHERE e.order_id = o.id AND e.result = 'paid'
					AND e.received_at >= (SELECT CAST(strftime('%s', applied_at) AS INTEGER) FROM d1_migrations WHERE name = '0005_inventory.sql'))
		),
		updated_at = CAST(strftime('%s', 'now') AS INTEGER)
	WHERE product_id IN (
		SELECT i.product_id FROM order_items i JOIN orders o ON o.id = i.order_id
		LEFT JOIN inventory_reservations r ON r.order_id = o.id AND r.product_id = i.product_id
		WHERE o.status = 'paid' AND (r.status IS NULL OR r.status = 'released')
			AND EXISTS (SELECT 1 FROM stripe_events e WHERE e.order_id = o.id AND e.result = 'paid'
				AND e.received_at >= (SELECT CAST(strftime('%s', applied_at) AS INTEGER) FROM d1_migrations WHERE name = '0005_inventory.sql'))
	);

-- 2. paid_not_deducted：予約の行を sold にする（行がなければ作る）
INSERT INTO inventory_reservations (order_id, product_id, quantity, status, created_at, updated_at)
	SELECT o.id, i.product_id, SUM(i.quantity), 'sold', CAST(strftime('%s', 'now') AS INTEGER), CAST(strftime('%s', 'now') AS INTEGER)
	FROM orders o JOIN order_items i ON i.order_id = o.id
	LEFT JOIN inventory_reservations r ON r.order_id = o.id AND r.product_id = i.product_id
	WHERE o.status = 'paid' AND (r.status IS NULL OR r.status = 'released')
		AND EXISTS (SELECT 1 FROM stripe_events e WHERE e.order_id = o.id AND e.result = 'paid'
			AND e.received_at >= (SELECT CAST(strftime('%s', applied_at) AS INTEGER) FROM d1_migrations WHERE name = '0005_inventory.sql'))
	GROUP BY o.id, i.product_id
	ON CONFLICT (order_id, product_id) DO UPDATE SET status = 'sold', quantity = excluded.quantity, updated_at = excluded.updated_at
		WHERE inventory_reservations.status = 'released';

-- 3. paid_still_reserved：sold にする（在庫は引いてある）
UPDATE inventory_reservations SET status = 'sold', updated_at = CAST(strftime('%s', 'now') AS INTEGER)
	WHERE status = 'reserved' AND order_id IN (SELECT id FROM orders WHERE status = 'paid');

-- 4・5. closed_still_reserved：在庫を戻し、released にする（webhook の expired と同じ形）
UPDATE inventory
	SET stock = stock + (
			SELECT SUM(r.quantity) FROM inventory_reservations r JOIN orders o ON o.id = r.order_id
			WHERE r.product_id = inventory.product_id AND r.status = 'reserved' AND o.status NOT IN ('paid', 'pending_payment')
		),
		updated_at = CAST(strftime('%s', 'now') AS INTEGER)
	WHERE product_id IN (
		SELECT r.product_id FROM inventory_reservations r JOIN orders o ON o.id = r.order_id
		WHERE r.status = 'reserved' AND o.status NOT IN ('paid', 'pending_payment')
	);

UPDATE inventory_reservations SET status = 'released', updated_at = CAST(strftime('%s', 'now') AS INTEGER)
	WHERE status = 'reserved' AND order_id IN (SELECT id FROM orders WHERE status NOT IN ('paid', 'pending_payment'));
