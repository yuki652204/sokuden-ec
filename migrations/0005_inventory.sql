-- 在庫（PR #30）。表を足すだけ（今ある表・列は変えない。今の main のコードは、この表を使わないだけで動く）
--
-- 排他制御：D1 には BEGIN／COMMIT や SELECT ... FOR UPDATE がないので、在庫を変える書き込みは必ず 1 回の DB.batch() にまとめる
-- （batch 全体が 1 つのトランザクション）。在庫は条件を付けずに引き、足りなければ CHECK (stock >= 0) 違反で batch 全体が戻る。

CREATE TABLE inventory (
	product_id TEXT PRIMARY KEY, -- src/data/products.json の id
	stock INTEGER NOT NULL CONSTRAINT inventory_stock_nonnegative CHECK (stock >= 0), -- 今、押さえられる数
	updated_at INTEGER NOT NULL -- UNIX 秒
);

-- 注文ごとの押さえ（1 注文 1 商品 1 行）。reserved：押さえている / sold：売れた / released：戻した
CREATE TABLE inventory_reservations (
	order_id TEXT NOT NULL REFERENCES orders (id),
	product_id TEXT NOT NULL REFERENCES inventory (product_id), -- 在庫の行がない商品は押さえられない（409 ではなくエラーにする）
	quantity INTEGER NOT NULL CONSTRAINT inventory_reservations_quantity_positive CHECK (quantity > 0),
	status TEXT NOT NULL CHECK (status IN ('reserved', 'sold', 'released')),
	created_at INTEGER NOT NULL, -- UNIX 秒
	updated_at INTEGER NOT NULL, -- UNIX 秒
	PRIMARY KEY (order_id, product_id)
);

CREATE INDEX inventory_reservations_status ON inventory_reservations (status);

-- 最初の在庫：ほとんどは 5。550SD（10）は 1（残りわずか）、SG2540（11）は 0（売り切れ）
INSERT INTO inventory (product_id, stock, updated_at) VALUES
	('01', 5, 0),
	('02', 5, 0),
	('03', 5, 0),
	('04', 5, 0),
	('05', 5, 0),
	('06', 5, 0),
	('07', 5, 0),
	('08', 5, 0),
	('09', 5, 0),
	('10', 1, 0),
	('11', 0, 0);
