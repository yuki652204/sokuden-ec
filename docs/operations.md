# 運用の手順

本番・プレビューのデプロイ、D1、秘密の値、個人情報の削除の手順。毎回守るルールは `CLAUDE.md` の「運用」にある。
秘密の値そのものは、この文書にも、ほかのどこにも書かない（名前だけ書く）。

## デプロイの仕組み（Workers Builds）

GitHub に push すると、Cloudflare の Workers Builds がビルドしてデプロイする。

- **本番へのデプロイは Workers Builds（main へのマージ）からだけ行う。手元からの `wrangler deploy` はしない**（本番の Deployments に手動デプロイ af9f7e42 が残っていたため。手動で出すと、どのコミットが本番にあるか分からなくなる）
- 手元で確かめるときは `npx wrangler deploy --dry-run`（アップロードしない）を使う

| 対象 | ブランチ | デプロイのコマンド（ダッシュボードの設定） |
| --- | --- | --- |
| 本番 | `main` | `npx wrangler d1 migrations apply DB --remote && npx wrangler deploy` |
| プレビュー | それ以外のブランチ | `npx wrangler d1 migrations apply PREVIEW_DB --remote --config wrangler.preview-migrations.jsonc && npx wrangler preview` |

- どちらも、先に `migrations/` を D1 に当て、成功したときだけデプロイする（`&&`）
- プレビューは Worker Previews（`wrangler.jsonc` の `previews` ブロック）で本番と分ける。`wrangler versions upload` と `env.preview` は使わない
- `wrangler.preview-migrations.jsonc` は、プレビューの D1 にマイグレーションを当てるためだけの設定。`main`・`assets` がなく、名前も `sokuden-ec-preview-migrations` で本番の Worker と別にしてある。これを使ってデプロイしない
  - `d1 migrations apply` の `--preview` は古い `preview_database_id` 用で、`previews` の中の DB には当たらない。そのため別のファイルにしている（[Worker Previews のドキュメント](https://developers.cloudflare.com/workers/previews/resources/)の手順）
  - `wrangler.jsonc` の `previews.d1_databases` と同じ DB を指すことは `tests/unit/wrangler-config.test.ts` で確かめている

### 注意：「Previews Base」はこれから作られるプレビューのひな形

ダッシュボードの「Previews Base」の設定（デプロイのコマンドなど）は、**これから新しく作られるプレビュー**のひな形。
すでにあるプレビュー（ブランチ）には反映されない。すでにあるプレビューを直すときは、そのプレビューの **Settings → Builds** を個別に直す。

PR #22 では、Previews Base を直したあとも、先に作られていた `feature-order-save` のプレビューは古いコマンドのままで、マイグレーションが動いていなかった。

### マイグレーションが当たったかの確かめ方

Workers Builds のビルドのログ（ダッシュボードの Worker → Builds、または PR のコメントの Build ID のリンク）を開く。

1. 「Executing user deploy command」の行に、上の表のコマンドがそのまま出ているか
2. その下に `d1 migrations apply` の出力があり、当てたマイグレーションの名前に ✅ が付いているか（当てるものがなければ「No migrations to apply」）
3. そのあとに `wrangler deploy`（本番）または `wrangler preview`（プレビュー）が成功しているか

GitHub の check（「Workers Builds: sokuden-ec」）には成功か失敗かしか出ず、ログは出ない。

## D1

| 対象 | database_name | database_id | 設定の場所 |
| --- | --- | --- | --- |
| 本番 | `sokuden-ec` | `19934073-1a1d-49b3-9d59-3fd76e01fa91` | `wrangler.jsonc` の `d1_databases`（binding `DB`） |
| プレビュー | `sokuden-ec-preview` | `56b0d158-887f-41a9-a179-0a27e5adff0b` | `wrangler.jsonc` の `previews.d1_databases`（binding `DB`）、`wrangler.preview-migrations.jsonc`（binding `PREVIEW_DB`） |

ID は秘密ではない（アカウントの権限がないと使えない）。

- 表を変えるのは `migrations/` のファイルだけ（`0002_….sql` のように番号を足す。当てたファイルは書き換えない）
- 本番の D1 に手で書き込むコマンド（`wrangler d1 execute sokuden-ec --remote` の INSERT・UPDATE・DELETE など）は実行しない
- ローカル（`wrangler dev`）の D1 は `npx wrangler d1 migrations apply DB --local` で作る（`.wrangler/` に置かれ、commit しない）

### 表を作り直すマイグレーションの前後（戻す道）

表を作り直すマイグレーション（例：`0003_orders_status_values.sql`）は、本人が次の順で行う。

1. **マージの前に**、本番の D1 の今の時点（bookmark）を記録する

   ```sh
   npx wrangler d1 time-travel info DB
   ```

   出てきた bookmark を控える（秘密ではないが、PR のコメントなどに残しておく）。

2. マージの前と後に、件数を数える（読み取りだけ。前と後で同じになるはず）

   ```sh
   # 本番
   npx wrangler d1 execute DB --remote --command "SELECT (SELECT COUNT(*) FROM orders) AS orders, (SELECT COUNT(*) FROM order_items) AS order_items, (SELECT COUNT(*) FROM order_shipping) AS order_shipping"
   # プレビュー
   npx wrangler d1 execute sokuden-ec-preview --remote --command "SELECT (SELECT COUNT(*) FROM orders) AS orders, (SELECT COUNT(*) FROM order_items) AS order_items, (SELECT COUNT(*) FROM order_shipping) AS order_shipping"
   ```

   - プレビューの D1 には、**PR のブランチを push してプレビューがビルドされたとき**にマイグレーションが当たる（マージのときではない）。プレビューの「前」の件数は、push の前に数える
   - 本番の D1 には、main にマージして本番がビルドされたときに当たる

3. うまくいかなかったとき（件数が減った・注文が開けないなど）は、記録した時点に戻す

   ```sh
   npx wrangler d1 time-travel restore DB --bookmark=<記録した値>
   ```

   - **戻すと、その時点より後の注文（新しい注文・支払いの記録・個人情報の削除）もすべて消える**。戻す前に、その間に注文がないかを確かめる
   - 戻したあとは、`d1_migrations` の記録も前の状態に戻る。同じマイグレーションが次の本番のビルドでまた当たるので、先にマイグレーションを直すか、main から外す

## 在庫（PR #30）

表は `inventory`（商品ごとの在庫）と `inventory_reservations`（注文ごとの押さえ。reserved／sold／released）。`migrations/0005_inventory.sql` で足した（今ある表は変えていない）。最初の在庫はほとんど 5。`migrations/0006_demo_stock.sql` で、販売中の SD0516（09）を 1、446SD（08）を 0 にした（0005 で 1・0 にした 550SD・SG2540 は販売中でないため 5 に戻した）。

| いつ | すること | どこ |
| --- | --- | --- |
| 「お支払いへ」（`POST /api/orders/:id/checkout`） | 注文の明細の分だけ在庫を引き、reserved で記録する。足りなければ 409「在庫が足りない商品があります」。同じ注文の 2 回目は何もしない | `worker/checkout.ts` → `worker/inventory.ts` |
| Stripe のセッションを作れなかった | 押さえた在庫を戻す（released） | 同上 |
| webhook の paid | reserved を sold にする（在庫の数は変えない）。押さえていない（released・行がない）ときは押さえ直して sold。押さえられなければ、二重の支払いと同じ道で返金する（`refunds.reason = out_of_stock`、イベントの記録は `refunded:out_of_stock`。注文の状態は変えない） | `worker/webhook.ts` |
| webhook の expired・async_payment_failed | 押さえた在庫を戻す（released）。2 回目は reserved の行がないので何も変わらない | 同上 |
| cron（1 時間ごと） | reserved のまま、セッションの期限を 10 分以上過ぎ、`checkout.session.completed` を受け取っていない予約を戻す（ログ `stock_released` に件数） | `worker/index.ts` の scheduled |

- **排他制御**：D1 には BEGIN／COMMIT や `SELECT … FOR UPDATE` がない。在庫を変える書き込みは必ず 1 回の `DB.batch()` にまとめる（batch 全体が 1 つのトランザクション）。在庫は条件を付けずに引き（`stock = stock - 数`）、足りなければ `CHECK (stock >= 0)`（名前 `inventory_stock_nonnegative`）の違反で batch 全体が戻る。数は SQL の中で決める（読んだ数を JavaScript で判断してから書かない）
- 在庫の行がない商品を押さえようとすると、外部キーの違反で 500 になる（409 にはしない）。商品を `products.json` に足したら、在庫の行も migration で足す（`tests/worker/migration-0005.test.ts` が入れ忘れを見つける）
- 画面の在庫（`GET /api/inventory`）は目安。決めるのは「お支払いへ」の batch
- PR #31 から、新しいセッションの支払いは 2 段（押さえる → 在庫を sold → capture）。上の「webhook の paid」の行（押さえ直せなければ返金）は、2 段にする前のセッション（確定済み：`succeeded`）のときだけ通る。2 段の支払いで在庫がなければ、返金ではなく取り消す（下の「2 段決済」）

### 在庫の数を変える

本人が行う（Claude は本番の D1 に書き込まない）。押さえている数（reserved）は、在庫の数に入っていない（もう引いてある）。

```sh
# 今の在庫と、押さえている数・売れた数・戻した数を見る（読むだけ）
npx wrangler d1 execute DB --remote --file scripts/inventory/find-reservations.sql
# 在庫の数を変える（例：商品 01 を 8 にする）。ローカルは --remote の代わりに --local
npx wrangler d1 execute DB --remote --command "UPDATE inventory SET stock = 8, updated_at = CAST(strftime('%s', 'now') AS INTEGER) WHERE product_id = '01'"
```

`--command` には値を直接書く（wrangler の `d1 execute` には bind の引数がない。`?` で渡せるのは Worker の `prepare().bind()` だけ）。プレビューは `DB` の代わりに `sokuden-ec-preview`。

### 押さえた在庫がおかしいとき

```sh
# 商品ごとの集計（上と同じ）
npx wrangler d1 execute DB --remote --file scripts/inventory/find-reservations.sql
# reserved のまま残っている予約と、その注文の状態・セッションの期限
npx wrangler d1 execute DB --remote --command "SELECT r.order_id, r.product_id, r.quantity, o.status, datetime(o.stripe_checkout_expires_at, 'unixepoch') AS expires_utc, datetime(r.updated_at, 'unixepoch') AS reserved_utc FROM inventory_reservations r JOIN orders o ON o.id = r.order_id WHERE r.status = 'reserved' ORDER BY r.updated_at"
# 在庫切れで返金した支払い
npx wrangler d1 execute DB --remote --command "SELECT order_id, payment_intent_id, amount, datetime(created_at, 'unixepoch') AS created_utc FROM refunds WHERE reason = 'out_of_stock'"
```

- 期限を 10 分以上過ぎた reserved は、次の cron（毎時 0 分）で戻る。ログ（Workers Observability）の `stock_released`・`stock_cleanup_failed` を見る
- 「お支払いへ」で `checkout_stock_release_failed` が出ていたら、戻せなかった予約がある（cron が、押さえた時刻から 32 分＋10 分で戻す）

### マージの前に bookmark を取る

PR #30 をマージする前に、本人が本番の D1 の今の時点を記録する（表は足すだけだが、戻す道を残すため）。

```sh
npx wrangler d1 time-travel info DB
```

出てきた bookmark を PR のコメントに残す。マージの前と後で、今ある表の件数が同じことも確かめる（「表を作り直すマイグレーションの前後」の 2. と同じコマンドに、`stripe_events`・`refunds` も足す）。

### PR #30 を戻す手順

1. **コードを戻す**：GitHub で PR #30 を Revert する PR を出して、マージする（GitOps。Workers Builds が本番に出す）。急ぐときは `npx wrangler rollback` で前の版に戻し、そのあと必ず Revert の PR も出してマージし、main と本番を合わせる（合わせないと、次のマージで PR #30 のコードがまた出る）
2. **D1 の表は戻さない**：表は足しただけなので、古いコードは使わないだけで動く（今の main〈e8ee350〉のコードの test:worker のうち、動きのテスト 69 件が、新しい表のある D1 で通ることを確かめた。落ちた 1 件は表の一覧をそのまま比べるテストで、PR #30 でテストの作りを直した）
3. **D1 を bookmark に戻すのは、migration が今ある表を壊したときだけ**：`npx wrangler d1 time-travel restore DB --bookmark=<記録した値>`
   - 戻すと、その時点より後の注文と支払いの記録（`stripe_events`・`refunds`）も消える。戻したあと、Stripe の支払いの一覧（`stripe get /v1/checkout/sessions -d limit=100` など）と D1 の注文を突き合わせ、払われたのに D1 にない注文を探す
   - 戻すと `d1_migrations` の記録も戻り、`0005_inventory.sql` が次の本番のビルドでまた当たる。先に、その migration を外す PR（Revert の PR に含めてよい）を出す
4. **もう一度出す前に、在庫を合わせ直す**：戻している間は古いコードが動くので、在庫を引かずに払われた注文や、reserved のまま残った予約ができる

   ```sh
   # 見つける（読むだけ）。kind ごとに、注文ID・商品・数が出る
   npx wrangler d1 execute DB --remote --file scripts/inventory/find-unsynced.sql
   # 直す（6 つの文）。途中で止まったら、もう一度全部流す
   npx wrangler d1 execute DB --remote --file scripts/inventory/fix-unsynced.sql
   # もう一度見つける：0 行になっていること
   npx wrangler d1 execute DB --remote --file scripts/inventory/find-unsynced.sql
   ```

   - `paid_not_deducted`：在庫の管理を始めた（0005 を当てた）あとに paid になったのに、在庫を引いていない → 在庫を引き、予約を sold にする
   - `paid_still_reserved`：押さえたあと、戻している間に払われた → sold にする（在庫は引いてある）
   - `closed_still_reserved`：押さえたあと、戻している間に期限切れになった → 在庫を戻し、released にする
   - 支払い待ちの reserved は直さない（もう一度出したあと、webhook と cron が決める）
   - **途中で止まったら、もう一度全部流す**。直す SQL は、`wrangler d1 execute --file` が全部を 1 つのトランザクションで動かすことに頼らない。どの文も、1 つだけ動いても、何回動いても同じ結果になる（冪等）。在庫と予約の行は 1 つの文では同時に変えられないので、印（`updated_at` の負の値：予約の行 -1＝引く分・-3＝戻す分、在庫の行 -2＝もう入れた）で手順をつなぎ、同じ分を二度入れない
   - 印が残っている間は、見つける SQL に `pending_rows`・`pending_stock` が出る。もう一度全部流せば消える。見つける SQL が 0 行になるまで流す
   - 動かすのは、戻している間（古いコードが動き、在庫の表に書かない間）。もう一度出したあとに動かさない（新しいコードが在庫の `updated_at` を書き換え、印が消えるため）
   - 戻している間に売りすぎていると、4 つ目の文が `CHECK (stock >= 0)` 違反で止まる（在庫は変わらない。印は残る）。見つける SQL で足りない商品を確かめ、在庫を足すか、お客さまに連絡して返金するかを決めてから、もう一度全部流す
   - `tests/worker/inventory-reconcile.test.ts` で、2 回流しても同じ・最初の k 文で止まってから流し直す・どの文を 1 つだけ（2 回）流しても在庫が二重に変わらない・売りすぎのときを確かめた
   - 動かす前に bookmark を取る

## 2 段決済（PR #31）

カードは「お支払いへ」のあとで押さえる（オーソリ）だけにし、在庫を sold にできてから売上を確定する（capture）。在庫がなければ取り消す（cancel）。取り消しは返金と違い、お客さまのカードに請求が出ない。Checkout のセッションに `payment_intent_data.capture_method = manual` と、PaymentIntent の `metadata`（`order_id`・`environment`）を付ける（`src/lib/checkout-session.ts`。Idempotency-Key は `checkout:v2:…`）。

**判断の元**：署名を確かめた `checkout.session.completed`（か cron が見つけた注文）と、Stripe から読み直した PaymentIntent の `status`・`amount_capturable`・`currency`。`payment_status` には頼らない（manual capture のセッションの completed は、払ったあとでも `payment_status` が `unpaid`。2026-12-13 にサンドボックスで確かめた。そのときの PaymentIntent は `requires_capture`、`amount_capturable` は合計と同じ）。

| 読み直した PaymentIntent | 注文 | すること | 記録（`stripe_events.result`） |
| --- | --- | --- | --- |
| `requires_capture` | 支払い待ち・同じセッション・額と通貨が合う | 1 回の batch で「capture_pending と記録＋予約を sold（戻していたら押さえ直す）」→ capture（`capture:<pi>`）→ 1 回の batch で「注文を paid＋記録を paid」 | `capture_pending` → `paid` |
| `requires_capture` | 上の batch が `CHECK (stock >= 0)` 違反（在庫を確定できない） | cancel（`cancel:<pi>`、理由 `abandoned`）→ 注文を expired、押さえた在庫を戻す | `cancel_pending:out_of_stock` → `canceled:out_of_stock`（完了ページに「在庫がなくなったため、お支払いを取り消しました。カードへの請求はありません」） |
| `requires_capture` | 押さえた額・通貨、セッションの額・通貨のどれかが注文と違う | cancel → 注文を expired、在庫を戻す。ログ `webhook_amount_mismatch` | `cancel_pending:amount_mismatch` → `amount_mismatch` |
| `requires_capture` | もう paid の注文・記録していないセッション（二重の支払い） | cancel（理由 `duplicate`）。注文は変えない。返金はしない | `canceled:duplicate_payment` |
| `requires_capture` | expired の注文 | cancel。注文は変えない | `canceled:order_closed` |
| `succeeded` | 2 段にする前に作ったセッション | 今までの道（paid・在庫を押さえ直せなければ返金・二重の支払いは返金） | `paid`・`refunded:out_of_stock`・`refunded` など |
| `succeeded` | 記録が `capture_pending`（capture のあとで止まった） | capture しない（二重の請求にしない）。注文を paid にするだけ | `paid` |
| `canceled` | 支払い待ち・同じセッション（cron・7 日の期限で取り消された） | 注文を expired、押さえた在庫（sold も）を戻す | `canceled:payment_intent` |
| `processing` | — | 500（Stripe のやり直しを待つ。カードだけなので、ふつうは来ない） | なし |
| それ以外（`requires_action` など） | — | 記録だけして 200。cron が見直す | `ignored:unexpected_pi_status` |

- **cancel は `requires_capture` のときだけ**。Checkout が作った PaymentIntent は、それ以外の状態では直接 cancel できない（Stripe の API の説明）。確定済み（`succeeded`）のお金を戻すのは返金だけ
- **続きから進める**：capture か cancel が一時的に失敗したら 500 を返す。記録は `capture_pending`（在庫は sold のまま）か `cancel_pending:<理由>` で残る。Stripe のやり直し（同じイベント）では、PaymentIntent を読み直して続きだけを進める（在庫の batch はもう一度動かさない）
- **Stripe は同じ Idempotency-Key に、1 回目の答えを 24 時間返し続ける（500 も）**。1 回目の capture に Stripe が 500 を返して答えを保存すると、24 時間は webhook のやり直しも cron も同じ 500 になり、注文は支払い待ち（在庫は sold）のまま止まる。カードの押さえの期限（ふつう 7 日）には間に合うので、鍵は `capture:<pi>` のままにした。二重の請求は「先に読み直して、`succeeded` なら capture しない」で防ぐ。Stripe が処理を始める前の失敗（429・つながらない）は保存されないので、次のやり直しで進む。ログ `webhook_stripe_error`（`code`）が同じ注文で 24 時間続いていたら、この状態
- 足したイベントはない。本番の送り先（we_1Um1I5H3P3TOm1rn2vD5GwhV）は今の 4 つのまま。押さえたことは completed と同時に分かり（サンドボックスで確かめた）、capture と cancel はこちらから呼ぶので、`payment_intent.*` の知らせは要らない。7 日の期限より前に cron が片付ける
- ログ：`webhook_processed`（`result` に上の記録）、`webhook_payment_not_settled`（processing）、`payment_captured_order_not_pending`（capture できたのに注文が支払い待ちでない。人が見る）

### 取り残しの掃除（cron）

毎時 0 分の cron（`worker/index.ts` の scheduled → `worker/payment.ts` の `settleStaleAuthorizations`）。

- 対象は D1 から探す（Stripe の一覧の API は使わない）：completed を受け取ってから 1 時間以上たち、注文が支払い待ちで、記録が `capture_pending`・`cancel_pending:*`・`ignored:unpaid`（ロールバック中の前のコードが残したもの）・`ignored:unexpected_pi_status` のもの。古い順に **1 回 20 件まで**
- 1 件につき、セッションを PaymentIntent ごと読み直し（1 回）、capture か cancel（1 回）。**Stripe を呼ぶのは 1 回 40 回まで**。残りは次の cron
- `requires_capture`：在庫を sold にできれば capture、できなければ cancel（上の表と同じ）。`canceled`：注文を expired にして在庫を戻す。`succeeded` で記録が `capture_pending`：paid にする。それ以外は飛ばしてログ `payment_settle_skipped`（人が見る）
- ログ：`payment_settled`（1 件ごと）、`payment_settle_summary`（件数）、`payment_settle_failed`（1 件の失敗。ほかは続ける）

### 押さえたままの支払いを見る

```sh
# completed を受け取ったのに、注文が支払い待ちのもの（読むだけ）。記録と予約も出る
npx wrangler d1 execute DB --remote --file scripts/payments/find-uncaptured.sql
# Stripe で、押さえたままの支払い（本番の分）。プレビューは environment を preview に
stripe payment_intents search --query "status:'requires_capture' AND metadata['environment']:'production'"
```

Stripe の検索は、新しい支払いが出るまで 1 分ほど遅れることがある。`metadata` に `order_id` があるのは PR #31 のあとで作ったセッションの支払いだけ。

### PR #31 を戻す手順

1. **コードを戻す**：GitHub で PR #31 を Revert する PR を出して、マージする（GitOps）。急ぐときは `npx wrangler rollback` のあと、必ず Revert の PR もマージして main と本番を合わせる。migration は足していないので、D1 は戻さない
2. **戻している間に起きること**：今の main（4f6033e）のコードは、manual capture のセッションの completed（`payment_status` は `unpaid`）を `ignored:unpaid` と記録して **200 を返す**。Stripe は送り直さないので、**注文は支払い待ち、予約は reserved のまま残る**。main の cron は completed を受け取った注文の予約を戻さない。PR #31 のコードが `capture_pending` と記録したイベントの送り直しも、main は処理済みとして 200 を返す（sold のまま）。どれも capture されないので、お客さまに請求は出ない。押さえは 7 日ほどで Stripe が取り消す（この 3 つは、main のコードの worktree で確かめた）
   - Revert の前に作られ、まだ払われていないセッションも manual のまま。払われると上と同じになる
3. **押さえたままの支払いを、人が capture か cancel する**（戻している間、毎日）

   ```sh
   # 見つける（読むだけ）
   stripe payment_intents search --query "status:'requires_capture' AND metadata['environment']:'production'"
   npx wrangler d1 execute DB --remote --file scripts/payments/find-uncaptured.sql
   ```

   PaymentIntent の `metadata.order_id` で注文を突き合わせ、在庫を見て決める（`scripts/inventory/find-reservations.sql`）。注文の合計と `amount_capturable` が同じことも確かめる。

   ```sh
   # 在庫がある：capture する（鍵は PR #31 のコードと同じ。もう一度出したあとに同じ鍵で呼ばれても二重にならない）
   stripe payment_intents capture pi_... -i "capture:pi_..."
   # 在庫がない・額が違う：cancel する
   stripe payment_intents cancel pi_... -d cancellation_reason=abandoned -i "cancel:pi_..."
   ```

   そのあと D1 を合わせる（本人が行う。どの文も、何回流しても同じ結果になる）。

   ```sh
   # capture した注文：paid にする（予約と在庫は、あとの fix-unsynced.sql が sold に合わせる）
   npx wrangler d1 execute DB --remote --command "UPDATE orders SET status = 'paid' WHERE id = '<注文ID>' AND status = 'pending_payment'"
   # cancel した注文：sold になっていた予約を reserved に戻してから、注文を expired にする（在庫は、あとの fix-unsynced.sql が戻す）
   npx wrangler d1 execute DB --remote --command "UPDATE inventory_reservations SET status = 'reserved' WHERE order_id = '<注文ID>' AND status = 'sold'"
   npx wrangler d1 execute DB --remote --command "UPDATE orders SET status = 'expired' WHERE id = '<注文ID>' AND status = 'pending_payment'"
   # 予約と在庫を合わせる（PR #30 の手順 4. と同じ。途中で止まったら、もう一度全部流す）
   npx wrangler d1 execute DB --remote --file scripts/inventory/fix-unsynced.sql
   npx wrangler d1 execute DB --remote --file scripts/inventory/find-unsynced.sql
   ```

   - cancel した注文の完了ページは「期限が切れた」の文になる（取り消しの理由の記録は main のコードが読まないため）
4. **もう一度出したあと**：記録が `ignored:unpaid` で注文が支払い待ちのものは、cron が 1 時間以上たったものから capture か cancel する。手で capture・cancel した支払いは、cron が読み直して `succeeded`・`canceled` を見る（`succeeded` は飛ばしてログに出すので、上の 3. で注文を paid にしておく）

## ←で戻ったときの二重の請求を防ぐ（PR #32）

- Stripe の支払い画面の「←」は、カート（`/cart/?canceled=<注文ID>`）に戻る。カートは `POST /api/orders/:id/checkout/return` を呼ぶ
  - Cookie の注文 ID と URL の注文 ID が同じときだけ。違えば 404 で何もしない
  - 先に D1 を 1 回の batch で書く（注文は支払い待ちのまま、記録したセッション ID と期限を消す → `checkout_session_closures` に閉じたセッションを記録 → 押さえた在庫を戻す）。そのあとで Stripe の expire（鍵 `expire:<セッション ID>`）
  - expire が失敗しても D1 は戻さない。古いタブで払われた分は、webhook が二重の支払いとして取り消す（`canceled:duplicate_payment`。請求は出ない）。あとから届く expired の知らせは `ignored:old_session`
  - セッションが open でないときは何もしない。払い終わっていれば（complete）完了ページへ案内する。Stripe が読めないときも何もしない（在庫は期限か cron で戻る）。どれでも画面はカートのまま
- 配送先のページの「お支払いへ進む」（`POST /api/orders`）：Cookie の注文が支払い待ちなら
  - 前のセッションが complete：新しい注文を作らず 409 `already_paid`（画面は完了ページへ）
  - 中身（商品・数）・配送先・合計が同じ：同じ注文を返す（200）
  - 違う：先に D1 で古い注文を expired にして在庫を戻し、そのあとで古いセッションを expire してから、新しい注文を作る。古いセッションで払われた分は `canceled:order_closed`
- セッションの Idempotency-Key の版の印は `v3`（戻り先を変えたため）。セッション ID を消した注文は、閉じたセッションの最後のものを鍵の「前のセッション」に使う

### 本番に出す順番（PR #32）

本番の D1 に 0007 を手で当てない。マージすると、Workers Builds の本番のコマンド（`d1 migrations apply DB --remote && wrangler deploy`）が、**同じビルドの中で先に 0007 を当て、成功したときだけデプロイする**。

1. マージの前に、本人が bookmark を取る（上の「マージの前に bookmark を取る」と同じ。表は足すだけだが、戻す道を残すため）。当たっていないのが 0007 だけなことも確かめる（読むだけ：`npx wrangler d1 migrations list DB --remote`）
2. マージする → ビルドのログで、0007 に ✅ が付き、そのあと `wrangler deploy` が成功したことを確かめる（「マイグレーションが当たったかの確かめ方」）
3. 0007 が当たってデプロイが失敗した・遅れたときも、表を足しただけなので、今の main のコードのまま動く（main のコードの worktree で確かめた）。0007 が失敗したときはデプロイされず、新しいコードが表のない D1 で動くことはない

### PR #32 を戻す手順

1. **コードを戻す**：GitHub で PR #32 を Revert する PR を出して、マージする。migration 0007 は表を足しただけなので、D1 は戻さない（今の main のコードはこの表を読まない）
2. **戻している間に起きること**：「←」はまた確認ページ（`/checkout/review/?id=`）に戻り、**セッションは期限（31〜32 分）まで開いたまま**になる。古いタブで払えるので、別の注文で二重に払われることがある（PR #32 の前と同じ。二重の支払いの道は、同じ注文の古いセッションにだけ効く）。期限が来れば expired の知らせで在庫は戻る
3. **戻す前に PR #32 が書いた記録**（支払い待ちでセッション ID のない注文・`checkout_session_closures` の行）は、今の main のコードでそのまま動く（main のコードの worktree で確かめた）：確認ページは開ける、遅れて届く expired は `ignored:old_session`、古いセッションの支払いは `canceled:duplicate_payment`、「お支払いへ」で新しいセッションを作り在庫を押さえ直す
4. **もう一度出すとき**：鍵の版の印が `v3` に戻るので、戻している間に作ったセッション（`v2`）と鍵は重ならない

## 秘密の値

| 名前 | 使い道 |
| --- | --- |
| `ORDER_COOKIE_SECRET` | 注文の Cookie（`__Host-order`）の署名（HMAC-SHA256） |
| `STRIPE_SECRET_KEY` | Stripe の API の鍵（Checkout のセッションを作る・二重の支払いを返金する）。プレビューにはテスト用の鍵、本番には本番の鍵を入れる |
| `STRIPE_WEBHOOK_SECRET` | Stripe の webhook の署名を確かめる値（`whsec_...`）。本番：Stripe のダッシュボードで `https://hikarinotama.com/api/stripe/webhook` を登録したときに出る値。プレビュー：`stripe listen --print-secret` の値 |

### 置き場所

| 対象 | 置き場所 | 入れ方 |
| --- | --- | --- |
| 本番 | Worker の secret | `npx wrangler secret put ORDER_COOKIE_SECRET`<br>`npx wrangler secret put STRIPE_SECRET_KEY`<br>`npx wrangler secret put STRIPE_WEBHOOK_SECRET` |
| プレビュー | Preview base config の secret | `npx wrangler preview base-config secret put ORDER_COOKIE_SECRET`<br>`npx wrangler preview base-config secret put STRIPE_SECRET_KEY`<br>`npx wrangler preview base-config secret put STRIPE_WEBHOOK_SECRET`（入れ済み） |
| ローカル | `.dev.vars`（git に入れない） | `cp .dev.vars.example .dev.vars` して値を入れる |

- どのコマンドも、値はコマンドを動かしたあとに聞かれる。コマンドの引数や履歴に値を残さない
- `.dev.vars.example` には名前だけを書く（値は空）。`npm run types:worker` はこのファイルから名前を読むので、`.dev.vars` がない CI でも同じ型ファイルになる

### 値の作り方

`ORDER_COOKIE_SECRET`：

```sh
openssl rand -base64 32
```

本番・プレビュー・ローカルで別の値にする。

`STRIPE_SECRET_KEY`：Stripe のダッシュボードで作った鍵を入れる（プレビューはテストモードの鍵）。テストの `npm run test:worker` は Stripe につながず、本物の鍵も使わない（`vitest.config.ts` のダミーの値）

### 入れ替えるときの影響

`ORDER_COOKIE_SECRET`：値を入れ替えると、それまでに発行した Cookie はすべて署名が合わなくなる。注文の直後に確認ページを開いている人は「ご注文が見つかりませんでした」になる（注文そのものは D1 に残る）。入れ替えはアクセスの少ないときに行う。

## Stripe の webhook

`POST /api/stripe/webhook`（`worker/webhook.ts`）。署名（`STRIPE_WEBHOOK_SECRET`）を確かめてから、注文の状態を変える。受け取るイベントは次の 4 つ。

| イベント | すること |
| --- | --- |
| `checkout.session.completed` | `payment_status` は見ずに、PaymentIntent を Stripe から読み直して決める（下の「2 段決済」）。押さえたまま（`requires_capture`）なら在庫を sold にしてから capture して `paid`。確定済み（`succeeded`：2 段にする前のセッション）なら、今までどおり `paid` にする |
| `checkout.session.async_payment_succeeded` | completed と同じく PaymentIntent を読み直して決める（カードだけなので、ふつうは届かない） |
| `checkout.session.async_payment_failed` | 注文を `expired` にする |
| `checkout.session.expired` | 注文を `expired` にする |

- 本番の送り先の作り方は、下の「本番の webhook の送り先」
- 処理したイベントは `stripe_events`、二重の支払いの返金は `refunds` に残る（どちらも個人情報は入れない）
- **プレビューと本番は同じ Stripe のサンドボックスを使う**ので、プレビューで払った知らせが本番の webhook にも届く。そのため、Checkout のセッションの `metadata.environment` に、作った Worker の `ENVIRONMENT`（`production`・`preview`）を入れておく。webhook は、`metadata.environment` が自分の `ENVIRONMENT` と違う（ない場合も含む）イベントを、注文を探す前に `ignored:other_env` として記録し、200 を返す（返金も状態の変更もしない）
- 知らない注文のイベントは、記録して 200 を返し、返金しない。ほかの環境の注文（環境の印がない古いセッションなど）を、まちがって返金しないため
- 注文を読んでから書くまでに、ほかの処理が注文を変えていた（状態の変更が 0 行）ときは、イベントを記録せず 500 を返す。Stripe があとでやり直し、そのときの注文の状態で決め直す（もう paid なら、二重の支払いとして返金する）
- 「無視する」と決めたイベント（ほかの環境・知らない注文・注文ID の食い違い・登録していないイベント）は、必ず記録して 200 を返す。500 は、やり直せば結果が変わるとき（D1 の一時的な失敗、状態の変更が 0 行、返金のエラー）と、この Worker に `STRIPE_WEBHOOK_SECRET` が入っていないとき（署名を確かめられない）だけ
- `STRIPE_WEBHOOK_SECRET` が入っていないときに 500 のままにする理由：200 にすると Stripe が送り直さず、本物の支払いの知らせが消える。500 なら Stripe が送り直すので、秘密の値を入れればそのやり直しで追いつく。ログには `{"event":"webhook_secret_missing","message":"STRIPE_WEBHOOK_SECRET が設定されていない"}` だけが出る（値・長さ・頭の文字は出さない）
- Stripe は 2xx 以外（400 も 500 も）をやり直す。失敗が続くと送り先が止められ、本番の支払いの知らせも届かなくなる。`stripe listen` の画面や Stripe の送り先の画面で 400・500 が続いていたら、すぐに原因を見る

### 本番の webhook の送り先

今の送り先：`we_1Um1I5H3P3TOm1rn2vD5GwhV`（`https://hikarinotama.com/api/stripe/webhook`、API `2026-11-18.endive`、上の 4 つのイベント）。

送り先は Stripe CLI で作る（ダッシュボードから署名シークレットをコピーしたら、途中で切れた：23 文字）。署名シークレットは、作ったときの答えにだけ入る。答えを変数で受け取り、長さ（38 文字）を確かめてから、そのまま本番に入れる（画面にも履歴にも値を出さない）。

```sh
RESP=$(stripe post /v1/webhook_endpoints \
  -d url=https://hikarinotama.com/api/stripe/webhook \
  -d api_version=2026-11-18.endive \
  -d "enabled_events[]=checkout.session.completed" \
  -d "enabled_events[]=checkout.session.async_payment_succeeded" \
  -d "enabled_events[]=checkout.session.async_payment_failed" \
  -d "enabled_events[]=checkout.session.expired")
WHSEC=$(printf '%s' "$RESP" | python3 -c 'import json,sys; print(json.load(sys.stdin)["secret"])')
echo "${#WHSEC}"            # 38 なら次へ
printf '%s' "$WHSEC" | npx wrangler secret put STRIPE_WEBHOOK_SECRET
unset RESP WHSEC
```

- `npx wrangler secret put`（本番）は、その場で本番に新しい版を出す
- 送り先を作り直したら、古い送り先は消す（`stripe delete /v1/webhook_endpoints/we_…`）。残すと失敗が続き、Stripe に止められる
- 送り先が受け取れなかった知らせは、送り直せる：`stripe events resend evt_… --webhook-endpoint=we_…`（2026-12-13 に本番で `evt_1Um0y7H3P3TOm1rni8qmzCao` を送り直し、注文 8dba6a61-… が paid になったことを確認済み）

### プレビューで webhook を確かめる手順

プレビューは Cloudflare Access で守られているので、Stripe CLI の `stripe listen` で、Access のサービストークンのヘッダーを付けて転送する。
トークンの値は macOS のキーチェーン（`sokuden-cf-access-id`・`sokuden-cf-access-secret`）から読む。値そのものは、コマンドにも文書にも書かない。

```sh
stripe listen \
  --forward-to "https://<プレビューの URL>/api/stripe/webhook" \
  --headers "CF-Access-Client-Id: $(security find-generic-password -s sokuden-cf-access-id -w),CF-Access-Client-Secret: $(security find-generic-password -s sokuden-cf-access-secret -w)" \
  --events checkout.session.completed,checkout.session.async_payment_succeeded,checkout.session.async_payment_failed,checkout.session.expired
```

1. 上を動かしたまま、プレビューで架空の個人情報だけを使って注文し、「お支払いへ」からテストカード（4242 4242 4242 4242、未来の有効期限、任意の 3 桁の CVC）で払う
2. `stripe listen` の画面に、`checkout.session.completed` が `[200]` で転送されたと出る
3. 完了ページに「ご注文ありがとうございました」と注文番号が出て、カートが空になる
- プレビューの `STRIPE_WEBHOOK_SECRET` は `stripe listen --print-secret` の値（Stripe CLI のログインごとに決まる）。ほかの人の CLI から転送すると署名が合わず 400 になる
- `stripe trigger checkout.session.completed` で作ったイベントには、こちらの注文ID と環境の印が入っていないので、200 で無視される（`ignored:other_env`。注文は変わらない）

#### 本物で確かめるときの注意（2026-12-13 の確認で分かったこと）

- **Stripe のアカウント**：`stripe login` のあとは、`stripe get /v1/balance | grep 'Running in'` で sokuden-ec12/12（`acct_1UlO94H3P3TOm1rn`）につながったかを確かめる。承認の画面で別のアカウントを選びやすい。CLI の webhook の秘密の値はアカウントごとに違う
- **listen は先に動かす**：`stripe listen` は、動いている間のイベントだけを送る。先に listen を動かしてから払う。確認が終わったら止める（動いたままだと、本番の注文の知らせもプレビューに送る）
- **listen の出力を貼らない**：1 行目に秘密の値が出る。出てしまったら `stripe logout` → `stripe login` で作り直し、プレビューの base-config と今あるプレビューの両方に入れ直す
- **Preview base config の秘密の値は、新しく作られるプレビューにだけ入る**。今あるプレビューには `npx wrangler preview secret put 名前 --name feature-xxx` で入れる（新しいデプロイと URL ができる）
- **キーチェーンに入れるとき**：`read -rs` で先に待ってから貼る（値をコピーしたあと、ほかのものをコピーしない）。パイプの左（`security find-generic-password`）が失敗すると、空の値が入る。入れる前に先頭 6 文字が `whsec_` かを確かめる

  ```sh
  read -rs V            # ここで値を貼って Enter（画面に出ない）
  security add-generic-password -U -a "$USER" -s <キーチェーンの名前> -w "$V"; unset V
  security find-generic-password -s <キーチェーンの名前> -w | cut -c1-6    # whsec_ と出れば次へ
  security find-generic-password -s <キーチェーンの名前> -w | npx wrangler preview secret put STRIPE_WEBHOOK_SECRET --name feature-xxx
  ```

  - Worker に入った秘密の値が空だと、webhook は署名を確かめる前に 500 を返す（ログは `webhook_secret_missing`。イベントは記録されない）
- **プレビューの webhook が 500 を返したら**、まず、今その知らせが届いている URL のプレビューに `STRIPE_WEBHOOK_SECRET` が入っているかを確かめる（`npx wrangler preview secret list --name feature-xxx`）。`npx wrangler preview secret put` で入れると新しい URL ができるので、`stripe listen` の `--forward-to` が古い URL のままになっていないかも見る
- **Cloudflare Access のサービストークン**：Client Secret は今の形で 54 文字（古い 64 文字ではない）。作り直すのは、トークンの「…」→「Rotate secret」

## 公開の範囲（Cloudflare Access）

| URL | 見られる人 |
| --- | --- |
| `hikarinotama.com`（本番） | だれでも |
| `*-sokuden-ec.<アカウント>.workers.dev`（プレビュー） | Cloudflare アカウントのメンバーだけ（Cloudflare Access のログインが要る） |

`workers_dev` は `false` なので、本番を `*.workers.dev` では公開しない。

## 個人情報の削除

| 対象 | 方法 |
| --- | --- |
| 本番 | Cron（`0 * * * *`、毎時）で、作成から 7 日を過ぎた注文の `order_shipping` を消し、`orders.pii_deleted_at` を入れる。作成から 7 日を過ぎてから 1 時間以内に消える。お支払いまで進まなかった注文も同じ |
| プレビュー | Cron は動かない（`triggers` は `previews` に書けない）。テストが終わったら、下のコマンドでプレビューの D1 を空にする |

```sh
npx wrangler d1 execute sokuden-ec-preview --remote --command "DELETE FROM order_shipping; DELETE FROM order_items; DELETE FROM orders; DELETE FROM stripe_events; DELETE FROM refunds;"
```

- DB の名前が `sokuden-ec-preview` であることを、動かす前に必ず確かめる（`sokuden-ec` にすると本番の注文が消える）
- プレビューの注文には、もともと架空の個人情報だけを使う（例：山田 太郎、〒100-0001、東京都千代田区千代田1、090-0000-0000）
- 支払いの画面でお客さまが入れるメールアドレスとカードの情報は Stripe が預かり、D1 には入れない（webhook でも読まない）。7 日で消す決まりは D1 にだけ効き、Stripe に預けた情報には効かない
- `stripe_events`・`refunds` には個人情報を入れない（イベントID・注文ID・金額などだけ）

## ログ

- ログ（Workers Logs）に出してよいのは、注文 ID とエラーの種類だけ（`{"event":"order_created","orderId":…}`、`{"event":"api_error","kind":…}`）
- 氏名・住所・電話番号・リクエストの本文は出さない（`console.log` にも例外のメッセージにも）
