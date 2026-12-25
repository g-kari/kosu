# Kosu（工数）

工数（作業時間）記録とタスク管理を一体にしたサービスです。

- 公開先: https://kosu.0g0.xyz
- 設計メモ: [docs/DESIGN.md](docs/DESIGN.md)
- MCP リファレンス: [docs/MCP.md](docs/MCP.md)
- 外部連携ガイド: [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md)

## 特徴（予定を含む）

- タスク管理＋工数記録（タイマー／手入力）とガントチャート表示
- MCP 対応：エージェント（Claude Code / Codex / dsh 等）からタスク・工数を操作できる
- ログインは OIDC（0g0-id、認可コード＋PKCE）
- 機密フィールドは AES-GCM で暗号化して D1 に保存
- タスクに Slack リンク、Linear、GitHub のコミット・PR を紐付け可能
- Linear / GitHub Issues は自動連携でタスク化

## 構成

- Cloudflare Workers（Hono + TypeScript）
- D1（データベース）／ R2（添付・書き出しファイル）
- プラグイン同梱：[plugins/](plugins/)（Codex / Claude Code / dsh 向け、MCP 接続先は `https://kosu.0g0.xyz/mcp`）

## 開発・初回確認

CI の Node.js バージョンは 26 です（`.github/workflows/ci.yml`）。
固定された依存関係を使い、まず型チェックとテストを実行します。

```sh
npm ci --legacy-peer-deps    # 現在のCIと同じインストール条件
npm run typecheck
npm test
npm run build              # 配備用バンドルのドライラン。配備はしない
```

ローカルの D1 を初期化して画面を起動する場合：

```sh
npm run db:migrate:local    # ローカル D1 のみ
npm run dev
```

開発サーバーが表示するローカル URL を開きます。`/` は概要、`/health` または
`/api/health` はサービス識別 JSON、`/app` はログインが必要な管理画面です。
ローカル起動やヘルスチェックの成功だけでは、OIDC ログインや本番 D1/R2・外部連携の
動作確認にはなりません。本番の認証設定やデータをローカル検証に流用しないでください。

`npm run deploy` と `npm run db:migrate` は本番リソースへ作用する別工程です。
日常の開発・テストの一括コマンドには含めません。

## 実装の状況

リポジトリ内では、フェーズ1〜4（土台・認証／タスク・工数・差分同期・ガント／
実務機能／外部連携と MCP）に加え、次のフェーズの実装資料があります。

| フェーズ | 実装の概要 |
| --- | --- |
| [5](docs/PHASE5.md) | 拡張と運用：自動化、見積もり、運用API |
| [6](docs/PHASE6.md) | Web UI：タスク、工数、ガント、レポート、設定 |
| [7](docs/PHASE7.md) | モダンWeb準拠・デザイン |
| [8](docs/PHASE8.md) | クライアント性能改善 |
| [9](docs/PHASE9.md) | オフライン対応 |
| [10](docs/PHASE10.md) | UI/UX改善 |

全体は [設計メモ](docs/DESIGN.md) を参照してください。ソース上の機能が存在することと、
実際にログインして運用できること、現在の本番環境に反映されていることは別の確認です。

### バージョンの確認

版情報は `package.json` のパッケージ版、`src/routes/ui.ts` の `APP_VERSION`
（ヘルスチェック表示）、`src/routes/mcp.ts` の `SERVER_INFO.version`（MCP 初期化応答）で
確認できます。旧バージョンではこれらが一致しない場合があるため、確認対象のコミットを
明確にして照合してください。MCP の `protocolVersion`（通信規約の版）はアプリ版とは別です。

本番で表示される版は [ヘルスチェック](https://kosu.0g0.xyz/health) で確認できますが、
この値だけでリリースタグ、配備コミット、MCP の版を確定することはできません。
正式なリリース・配備の記録と対応付けて確認します。

#### 読み取りだけで実配備を照合する

依存関係のインストール後、ローカルのコミットとパッケージ版は次のコマンドで
確認できます。ヘルスチェックはログイン不要の公開エンドポイントです。

```sh
git rev-parse HEAD
npm pkg get version
curl --fail --silent --show-error https://kosu.0g0.xyz/health
```

Cloudflare Workers の読み取り権限をすでに持つ運用担当者は、実際にトラフィックを
受ける Worker のバージョンと配分を確認できます。

```sh
npx wrangler deployments status --name kosu
npx wrangler deployments list --name kosu
# 下記の VERSION_ID は上の結果の実 ID に置き換える
npx wrangler versions view VERSION_ID --name kosu
```

配備された全バージョンの ID・配分・作成日時を記録し、CI の配備記録や
[Workers Builds API の対応情報](https://developers.cloudflare.com/workers/ci-cd/builds/api-reference/#find-the-commit-for-a-deployed-version)
にコミットがあれば照合します。段階配備ではヘルスチェック1回だけで全配分を
確認できません。単に GitHub の最新コミットや CI が成功したという理由で、
そのコミットが配備済みとは判断しないでください。対応記録がなければコミットは未確認とします。

これらは読み取り確認であり、配備・ロールバック・DB マイグレーションを行うものではありません。
本番環境でのログイン、MCP 初期化、D1/R2 および外部連携の受け入れは別工程です。
