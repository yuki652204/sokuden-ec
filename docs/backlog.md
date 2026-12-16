# あとで対応する一覧

## アクセシビリティの全体点検

- VoiceOver で、全ページ（特にカート・配送先・確認ページ）を読み上げて確かめる
- Firefox・Safari で、全ページの見た目と操作を確かめる
- 半透明の色（重ねた色）のコントラスト比を計算するテストを作る
- 文字の間隔のテスト（1.4.12）が、ボタンの中身のはみ出しを見つけられない（ヒーローの「詳細はこちら」で、矢印を足したとき 375px で 3.3px のはみ出しを見逃した）。はみ出しを測る検査を足す
- プレースホルダーの色のトークンが 2 つある（`$color-placeholder` #737373 と `$color-checkout-placeholder` #767676）。そろえるかは、この全体点検で決める

## 運用

- 本物の返金 API（二重の支払いの返金）は、まだ試していない
- ←で戻ったときの本物での確認（PR #32。偽物の Stripe だけで確かめた）：プレビューで、注文 →「お支払いへ」→ Stripe の画面の「←」→ カートに戻る。確かめること：①セッションが expired（`stripe checkout sessions retrieve cs_...` の `status`）②D1 の注文が支払い待ちでセッション ID が NULL、`checkout_session_closures` に 1 行、予約が released（`scripts/inventory/find-reservations.sql`）③あとから届く expired の記録が `ignored:old_session`。「expire が失敗したあとに古いタブで払う」は、画面の操作だけでは起こせない（expire の失敗を起こせない）。試すなら、戻る前に古いタブを開いたままにし、D1 だけ書いて expire しない状態を作る必要がある（コードを変えたプレビューか、`stripe checkout sessions expire` を呼ぶ前の画面で払う。本物の cancel が `canceled:duplicate_payment` になるか）。中身を変えたとき（`canceled:order_closed`）も同じ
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
- 在庫切れの返金のときの完了ページ（別の PR）：**PR #31（2 段決済）で範囲が「古い注文のときだけ」に変わった**。新しいセッションの支払いは、在庫がなければ返金ではなく取り消し（cancel）になり、完了ページに「在庫がなくなったため、お支払いを取り消しました。カードへの請求はありません」と出る（注文は expired、記録 `canceled:out_of_stock`）。残るのは、2 段にする前に作ったセッション（確定済み：`succeeded`）で在庫が足りず返金した注文（`refunds.reason = out_of_stock`）だけ。この注文は、二重の支払いと同じで注文の状態を変えないため、完了ページで「在庫切れのため返金しました」と出せない（支払い待ちのまま「お支払いを確認しています」が出る）。出すには、返金した注文の状態を変える（今の「注文の状態の変え方」を変える）。`refunded` は 0003 で status の CHECK に入っているので、それを使うなら表の作り直しは要らない。在庫切れの返金と二重の支払いの返金を状態で分けるなら、新しい状態を足すために表の作り直し（0003 と同じ手順）が要る。このアプリのセッションは 32 分で切れるので、新しく起きるのは、PR #31 を出す前に作られ、出したあと 32 分のうちに払われたセッション（と、その知らせの送り直し）だけ。やるかどうかを決めて、別の PR にする
- カード以外の支払い方法を有効にしたときの確かめ（PR #31 から）：manual capture に対応しない支払い方法が Checkout の画面から消えるかを確かめる。今のサンドボックス（sokuden-ec12/12）は JPY でカードしか有効でなく、セッションも `allowed_payment_method_types: ['card']` なので、2026-12-13 の確認では確かめられなかった（manual でもふつうのセッションでも、カードと Link だけが出た）。コンビニ払いなどを足すときは、その支払い方法の capture の扱い（`checkout.session.completed` の `payment_status`・PaymentIntent の状態・`processing` の長さ）も確かめ、webhook の状態ごとの表（docs/operations.md の「2 段決済」）を見直す
- 確認ページのカンプを作ったら、測って作り直す（今は配送先の部品で組んだ仮のページ）

## 確認済み

- 配送先の都道府県の「選んでください」の文字の色：閉じた状態・フォーカス・エラー・エラー＋フォーカスの 4 つとも #767676 / #FFFFFF で 4.54:1（4.5 以上で合格）。選んだあとは #333333 で 12.63:1。半透明の色は使っていない（2026-12-11）

## 対応しない

- Safari で Cloudflare Access にログインすると「Authentication error」になる。理由：プレビューだけの問題。本番 hikarinotama.com は Access なしで、Safari で注文内容の確認ページまで進めることを確認済み
