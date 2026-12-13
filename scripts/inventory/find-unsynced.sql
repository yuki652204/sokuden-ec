-- PR #30 を戻していた間（古いコードが動いていた間）に、在庫と合わなくなった注文を見つける（読むだけ）。
-- 在庫の管理を始めた時刻は、d1_migrations の 0005_inventory.sql を当てた時刻（UTC）。
--
-- kind
--   paid_not_deducted：在庫の管理を始めたあとに paid になったのに、在庫を引いていない明細（予約の行がない・released）
--   paid_still_reserved：paid なのに予約が reserved のまま（戻している間に払われた。在庫は引いてある → sold にするだけ）
--   closed_still_reserved：期限切れなど（paid でも支払い待ちでもない）なのに reserved のまま（在庫を戻す）
--   pending_rows・pending_stock：fix-unsynced.sql が途中で止まり、印（updated_at が負）が残っている（もう一度 fix-unsynced.sql を全部流す）
SELECT 'paid_not_deducted' AS kind, o.id AS order_id, i.product_id, SUM(i.quantity) AS quantity
	FROM orders o JOIN order_items i ON i.order_id = o.id
	LEFT JOIN inventory_reservations r ON r.order_id = o.id AND r.product_id = i.product_id
	WHERE o.status = 'paid'
		AND (r.status IS NULL OR r.status = 'released')
		AND EXISTS (
			SELECT 1 FROM stripe_events e
			WHERE e.order_id = o.id AND e.result = 'paid'
				AND e.received_at >= (SELECT CAST(strftime('%s', applied_at) AS INTEGER) FROM d1_migrations WHERE name = '0005_inventory.sql')
		)
	GROUP BY o.id, i.product_id
UNION ALL
SELECT 'paid_still_reserved', r.order_id, r.product_id, r.quantity
	FROM inventory_reservations r JOIN orders o ON o.id = r.order_id
	WHERE r.status = 'reserved' AND o.status = 'paid'
UNION ALL
SELECT 'closed_still_reserved', r.order_id, r.product_id, r.quantity
	FROM inventory_reservations r JOIN orders o ON o.id = r.order_id
	WHERE r.status = 'reserved' AND o.status NOT IN ('paid', 'pending_payment')
UNION ALL
SELECT 'pending_rows', r.order_id, r.product_id, r.quantity FROM inventory_reservations r WHERE r.updated_at < 0
UNION ALL
SELECT 'pending_stock', '', inv.product_id, inv.stock FROM inventory inv WHERE inv.updated_at < 0
ORDER BY 1, 2, 3;
