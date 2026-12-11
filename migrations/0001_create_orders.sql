-- 注文（PR-B）。金額はすべて円・税込の整数
CREATE TABLE orders (
	id TEXT PRIMARY KEY, -- crypto.randomUUID()
	status TEXT NOT NULL CHECK (status IN ('pending_payment')),
	subtotal_amount INTEGER NOT NULL, -- 商品の合計
	shipping_fee INTEGER NOT NULL,
	total_amount INTEGER NOT NULL, -- 商品の合計 + 送料
	tax_amount INTEGER NOT NULL, -- うち消費税（注文ごとに 1 回、切り捨て）
	idempotency_key TEXT NOT NULL UNIQUE,
	request_hash TEXT NOT NULL, -- 本文の SHA-256（同じキーで本文が違えば 422）
	created_at INTEGER NOT NULL, -- UNIX 秒
	pii_deleted_at INTEGER -- 配送先（個人情報）を消した時刻。消すまでは NULL
);

CREATE INDEX orders_created_at ON orders (created_at);

-- 明細。商品名と単価は注文した時点の値
CREATE TABLE order_items (
	order_id TEXT NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
	line_no INTEGER NOT NULL,
	product_id TEXT NOT NULL,
	product_name TEXT NOT NULL,
	unit_price INTEGER NOT NULL,
	quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 99),
	line_amount INTEGER NOT NULL,
	PRIMARY KEY (order_id, line_no)
);

-- 配送先（個人情報）。作成から 7 日を過ぎたら行ごと消す
CREATE TABLE order_shipping (
	order_id TEXT PRIMARY KEY REFERENCES orders (id) ON DELETE CASCADE,
	name TEXT NOT NULL,
	postal_code TEXT NOT NULL,
	prefecture TEXT NOT NULL,
	city TEXT NOT NULL,
	address_line TEXT NOT NULL,
	tel TEXT NOT NULL
);
