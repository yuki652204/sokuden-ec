# あとで対応する一覧

## アクセシビリティの全体点検

- VoiceOver で、全ページ（特にカート・配送先・確認ページ）を読み上げて確かめる
- Firefox・Safari で、全ページの見た目と操作を確かめる
- 半透明の色（重ねた色）のコントラスト比を計算するテストを作る
- 文字の間隔のテスト（1.4.12）が、ボタンの中身のはみ出しを見つけられない（ヒーローの「詳細はこちら」で、矢印を足したとき 375px で 3.3px のはみ出しを見逃した）。はみ出しを測る検査を足す
- プレースホルダーの色のトークンが 2 つある（`$color-placeholder` #737373 と `$color-checkout-placeholder` #767676）。そろえるかは、この全体点検で決める

## 運用

- 本物の返金 API（二重の支払いの返金）は、まだ試していない
- Cloudflare Access のサービストークン `stripe-listen-sokuden` の期限が 1 年。使わない期間は止めるか、期限を短くする
- HYtec サンドボックスに `stripe trigger` のテスト用データが残っている（害はない）
- Stripe CLI の設定ファイルに、HYtec サンドボックスの古い行が残っている（害はない）
- webhook で、D1 の失敗そのもので 500 になることのテスト（今は、返金のエラー・状態の変更が 0 行のときの 500 だけを確かめている）
- wrangler の後継の cf コマンドへの移行（wrangler の出力に案内が出ている）。Workers Builds のコマンドと docs/operations.md も合わせて直す
- npm audit の moderate 4件（css-what・css-select。astro → svgo から入る）。overrides で上げるかを別の PR で検討。上げるときは dist の差を確かめる

## 機能

- 本番で実際にお金を受け取る前に、Stripe の鍵を制限つきの鍵（`rk_live_`。Checkout のセッションの作成・取得・失効だけを許す）に替える
- Stripe の支払い画面のブランド（ロゴ・色）をサイトに合わせる
- Stripe の店名（支払い画面に出る名前。今は「sokuden-ec12/12」）を決めて直す
- Apple Pay と Link を使うか決める（今はカードだけ。`allowed_payment_method_types: ['card']`）
- 海外のカードで、その国の通貨で表示するか（adaptive pricing）を決める。使うと、webhook の金額の確かめ方（`amount_total`・`currency`）も見直す
- 在庫の管理画面（今は `npx wrangler d1 execute` で数を変える。docs/operations.md の「在庫の数を変える」）
- 在庫が少なくなったときの知らせ（例：残り 2 以下になったらメール）
- 在庫が足りず返金した注文（`refunds.reason = out_of_stock`）の状態：今は二重の支払いと同じで、注文の状態を変えない（pending_payment のまま。完了ページは「お支払いを確認しています」のまま）。`refunded` にして、完了ページで「在庫がなくなったため返金しました」と出すかを決める
- 最初の在庫で 1 と 0 にした 550SD（10）と SG2540（11）は販売中でない（`is_on_sale: false`、注文の API が受け付けない）。画面で「残りわずか」「売り切れ」は出るが、409 は起きない。409 を画面で見せたいときは、販売中の商品の在庫を migration で変える
- `wrangler d1 execute --file` が複数の文を 1 つのトランザクションで動かすか（`scripts/inventory/fix-unsynced.sql`）を確かめる
- 確認ページのカンプを作ったら、測って作り直す（今は配送先の部品で組んだ仮のページ）

## 確認済み

- 配送先の都道府県の「選んでください」の文字の色：閉じた状態・フォーカス・エラー・エラー＋フォーカスの 4 つとも #767676 / #FFFFFF で 4.54:1（4.5 以上で合格）。選んだあとは #333333 で 12.63:1。半透明の色は使っていない（2026-12-11）

## 対応しない

- Safari で Cloudflare Access にログインすると「Authentication error」になる。理由：プレビューだけの問題。本番 hikarinotama.com は Access なしで、Safari で注文内容の確認ページまで進めることを確認済み
