-- Stripe Checkout（PR #26）。今あるセッションを覚えておき、二度押し・戻ったときに同じ支払い画面を返す。
-- プレビューの D1 はすべての PR のプレビューで共有なので、列を足すだけにする（既存の列は変えない・消さない）
ALTER TABLE orders ADD COLUMN stripe_checkout_session_id TEXT; -- cs_... 。まだ作っていなければ NULL
ALTER TABLE orders ADD COLUMN stripe_checkout_expires_at INTEGER; -- そのセッションの期限（UNIX 秒）
