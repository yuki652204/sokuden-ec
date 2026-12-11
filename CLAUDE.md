# sokuden-ec の決まり

ポートフォリオ用の EC デモ「速伝promotion」（Astro・静的出力）。Astro の使い方は `AGENTS.md` を見る。
Node は `.nvmrc`（`source ~/.nvm/nvm.sh && nvm use`）。

## 進め方

- 作業はブランチを切って PR にする。**main への push とマージは人が行う**（自分ではしない）
- コミットの前に `git config user.email` が noreply のアドレスか確かめる
- Cloudflare の設定・ドメインには触らない。本番へのデプロイ（`--dry-run` なしの `wrangler deploy`）はしない

## 運用（手順は [docs/operations.md](docs/operations.md)）

- プレビューの注文には、架空の個人情報だけを使う（例：山田 太郎、〒100-0001、東京都千代田区千代田1、090-0000-0000）
- プレビューは Worker Previews（`wrangler.jsonc` の `previews` ブロック）で分ける。`wrangler versions upload` と `env.preview` は使わない
- D1 の表を変えるのは `migrations/` のファイルだけ。本番の D1 に手で書き込むコマンドを実行しない
- `wrangler.preview-migrations.jsonc` はマイグレーション専用。これを使ってデプロイしない
- ログに氏名・住所・電話番号・リクエストの本文を出さない（出してよいのは注文 ID とエラーの種類だけ）
- 秘密の値は、どの文書にもコードにも書かない（名前だけ書く）
- あとで対応することは `docs/backlog.md` に書く

## SCSS

- クラス名は BEM（`block__element--modifier`）。1 つの部品 ＝ `.astro` 1 つ ＋ SCSS 1 つ ＋ block 1 つ
- 数値と色は部品に直書きせず、`src/styles/tokens/` のトークンを使う（足りなければ役割の名前で足す）
- 部品の中で別の部品（別の block）を上書きしない。変えたいときは、その部品に modifier や引数を足す
- 文字の入る部品の高さは固定しない（`min-height` にする。WCAG 2.1 1.4.12）
- `npm run lint`（stylelint）が、色と数値の直書き・BEM に合わない名前を見つける

## 見た目

- カンプとの差は 2px 以内。整列（左端・右端・中央）のずれは残さない
- 意図した差（整列・アクセシビリティ・素材の都合など）は、`docs/design-diffs.md` に理由と PR 番号を書く
- カンプにない値は自分で決めてよいが、報告の「自分で決めたこと」に書く

## アクセシビリティ

- WCAG 2.1 AA。詳しい決まり（alt・label・フォーカス・動き・文字の間隔など）は `docs/accessibility.md`
- 新しいページは `tests/axe.spec.ts` の対象に足す

## 素材とデータ

- 指示された素材（画像・ロゴなど）が見つからなければ、代わりを作らずに止めて知らせる
- 素材の色・形・縦横比は変えない。画像の出典は `docs/image-credits.md` に書く。ZIP・AI ファイルは commit しない
- 商品などのデータは `src/data/` の JSON に置き、ビルド時に検査する（`astro/zod`。抜け・型の間違い・知らない項目・参照先がないとビルドが失敗する）

## PR の前に動かすもの

```sh
npm run build
npm run check      # astro check ＋ tsc -p worker（Worker の型）
npm run lint       # stylelint
npm run test:unit  # src/lib の単体テスト（node:test）
npm run test:worker  # Worker のテスト（vitest ＋ @cloudflare/vitest-plugin、ローカルの D1）
npm run test:a11y  # axe・キーボード・文字の間隔（初回は npx playwright install chromium）
```

GitHub Actions（`.github/workflows/ci.yml`）も PR のたびに同じものを動かす。

## 報告の形

1. 「項目 / カンプ / 実測 / 差」の表（幅ごと。SP 375px・PC 1440px が基本）
2. 確認したこと（動かしたコマンドと結果、確かめた幅）
3. 自分で決めたこと（カンプや指示にない値・判断）
4. 未確認の点（確かめていないことは「未確認」と書く）
