-- orders.status に paid・expired・refunded も入れられるようにする（動きは変えない。表の作り直しだけ）
--   pending_payment：支払い待ち / paid：支払い済み / expired：支払われないまま期限が切れた / refunded：返金した
--
-- SQLite は CHECK を ALTER で変えられないため、3 つの表を作り直す。
-- 外部キーが有効なまま orders を DROP すると、DROP の前の暗黙の DELETE で、ON DELETE CASCADE の子の行も消える。
-- D1 では外部キーの検査を止められないので、子の表も作り直し、子 → 親の順に DROP する（消すときには子がもうない）。
-- 列・型・NOT NULL・UNIQUE・外部キー（ON DELETE CASCADE）・索引は前と同じ。変えるのは CHECK だけ（トリガーはない）。

PRAGMA defer_foreign_keys = true;

-- 1. 親：CHECK だけ変えた orders_new を作り、全行を写す
CREATE TABLE orders_new (
	id TEXT PRIMARY KEY, -- crypto.randomUUID()
	status TEXT NOT NULL CHECK (status IN ('pending_payment', 'paid', 'expired', 'refunded')),
	subtotal_amount INTEGER NOT NULL, -- 商品の合計
	shipping_fee INTEGER NOT NULL,
	total_amount INTEGER NOT NULL, -- 商品の合計 + 送料
	tax_amount INTEGER NOT NULL, -- うち消費税（注文ごとに 1 回、切り捨て）
	idempotency_key TEXT NOT NULL UNIQUE,
	request_hash TEXT NOT NULL, -- 本文の SHA-256（同じキーで本文が違えば 422）
	created_at INTEGER NOT NULL, -- UNIX 秒
	pii_deleted_at INTEGER, -- 配送先（個人情報）を消した時刻。消すまでは NULL
	stripe_checkout_session_id TEXT, -- cs_... 。まだ作っていなければ NULL
	stripe_checkout_expires_at INTEGER -- そのセッションの期限（UNIX 秒）
);

INSERT INTO orders_new (id, status, subtotal_amount, shipping_fee, total_amount, tax_amount, idempotency_key, request_hash, created_at, pii_deleted_at, stripe_checkout_session_id, stripe_checkout_expires_at)
SELECT id, status, subtotal_amount, shipping_fee, total_amount, tax_amount, idempotency_key, request_hash, created_at, pii_deleted_at, stripe_checkout_session_id, stripe_checkout_expires_at FROM orders;

-- 2. 子：orders_new を参照する形で作り、全行を写す（ON DELETE CASCADE は前と同じ）
CREATE TABLE order_items_new (
	order_id TEXT NOT NULL REFERENCES orders_new (id) ON DELETE CASCADE,
	line_no INTEGER NOT NULL,
	product_id TEXT NOT NULL,
	product_name TEXT NOT NULL,
	unit_price INTEGER NOT NULL,
	quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 99),
	line_amount INTEGER NOT NULL,
	PRIMARY KEY (order_id, line_no)
);

INSERT INTO order_items_new (order_id, line_no, product_id, product_name, unit_price, quantity, line_amount)
SELECT order_id, line_no, product_id, product_name, unit_price, quantity, line_amount FROM order_items;

CREATE TABLE order_shipping_new (
	order_id TEXT PRIMARY KEY REFERENCES orders_new (id) ON DELETE CASCADE,
	name TEXT NOT NULL,
	postal_code TEXT NOT NULL,
	prefecture TEXT NOT NULL,
	city TEXT NOT NULL,
	address_line TEXT NOT NULL,
	tel TEXT NOT NULL
);

INSERT INTO order_shipping_new (order_id, name, postal_code, prefecture, city, address_line, tel)
SELECT order_id, name, postal_code, prefecture, city, address_line, tel FROM order_shipping;

-- 3. 子を先に消し、そのあと親を消す（子がもうないので、連鎖して消える行はない）
DROP TABLE order_items;
DROP TABLE order_shipping;
DROP TABLE orders;

-- 4. 名前を戻す（親から。子の REFERENCES orders_new は orders に書き換わる）
ALTER TABLE orders_new RENAME TO orders;
ALTER TABLE order_items_new RENAME TO order_items;
ALTER TABLE order_shipping_new RENAME TO order_shipping;

-- 5. 索引を作り直す（orders を消したときに一緒に消えている）
CREATE INDEX orders_created_at ON orders (created_at);
