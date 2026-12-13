-- 在庫の見本の値を、販売中の商品に移す（PR #30）。0005 は書き換えない（当てた migration は二度は動かないため）。
-- 0005 で在庫 1・0 にした 550SD（10）と SG2540（11）は販売中でない（is_on_sale: false、注文できない）ので、
-- 「残りわずか」と 409 を画面で見せられるよう、販売中の SD0516（09）を 1、446SD（08）を 0 にし、10・11 は 5 に戻す。
-- 表は変えない（行の値だけ）
UPDATE inventory SET stock = 1, updated_at = 0 WHERE product_id = '09';
UPDATE inventory SET stock = 0, updated_at = 0 WHERE product_id = '08';
UPDATE inventory SET stock = 5, updated_at = 0 WHERE product_id IN ('10', '11');
