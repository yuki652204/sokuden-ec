-- 押さえた在庫がおかしいときに見る（読むだけ）。商品ごとに、今の在庫・押さえている数・売れた数・戻した数
SELECT inv.product_id, inv.stock,
	COALESCE(SUM(CASE WHEN r.status = 'reserved' THEN r.quantity END), 0) AS reserved,
	COALESCE(SUM(CASE WHEN r.status = 'sold' THEN r.quantity END), 0) AS sold,
	COALESCE(SUM(CASE WHEN r.status = 'released' THEN r.quantity END), 0) AS released,
	datetime(inv.updated_at, 'unixepoch') AS updated_at_utc
FROM inventory inv LEFT JOIN inventory_reservations r ON r.product_id = inv.product_id
GROUP BY inv.product_id ORDER BY inv.product_id;
