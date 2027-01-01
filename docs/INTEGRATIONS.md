# Kosu 外部連携ガイド

フェーズ4の外部連携の仕様と運用手順です。設定は画面
（`/app/settings/integrations`）または REST API
（`/api/v1/tenants/:tenantId/integrations`、テナント管理者のみ）から
行います。

## 共通の考え方

- 連携は「接続（connection）」単位で管理します。1 テナントに同じ
  プロバイダの接続を複数作れます（プロジェクトごとに分けるなど）。
- プロバイダのトークン類は `FIELD_ENCRYPTION_KEY` で暗号化して
  保存し、API や画面に再表示することはありません（書き込み専用）。
  PATCH で `token` に文字列を渡すと差し替え、`null` を渡すと消去、
  省略すると維持します。
- トークン未設定の接続は **未接続（not_connected）** と表示され、
  同期を実行しても「Not connected」のエラー履歴が残るだけで、
  外部サービスへは一切アクセスしません。
- 同期の履歴は接続ごと・テナント全体で確認できます
  （`/api/v1/tenants/:tenantId/sync-runs`、設定画面の「同期履歴」）。
- 取り込んだ Issue の本文はコピーしません。Kosu のタスク本文は
  クライアント側暗号化のため、平文の外部本文の置き場所がないため
  です。タイトル・状態と、外部オブジェクトへのリンクを持ちます。

## プロバイダ別

### Linear

- 設定: API トークン（`secret` ではなく `token` フィールド）、
  取り込み先プロジェクト、任意で `config.team_id` /
  `config.project_ext_id`（対象の絞り込み）。
- 同期: 手動同期（GraphQL で Issue を取得し、外部 ID で重複防止）と
  Webhook の両対応。状態は Linear の state type から
  open / doing / done へ写します（canceled は取り込みません）。
  タイトルは `ENG-123: タイトル` 形式です。
- Webhook: 接続作成時に受付 URL とシークレットが1回だけ表示され
  ます。Linear 側の Webhook 設定でその URL を登録し、シークレットで
  署名（`Linear-Signature`、HMAC-SHA256 hex）させてください。

### GitHub Issues / コミット・PR

- 設定: API トークン、`config.repo`（`owner/repo`、必須）、
  取り込み先プロジェクト。
- 同期: 手動同期（Issues API、`state=all`、PR は除外）と Webhook。
  外部 ID は `owner/repo#番号` です。
- Webhook: Linear と同じく受付 URL + シークレット方式
  （`X-Hub-Signature-256: sha256=<hex>`）。Issue の
  opened/edited/closed/reopened でタスクを同期します。
- PR マージでタスク自動完了: タスクに `github_pr` リンク（PR の URL）
  を付けておくと、その PR がマージされた Webhook でタスクが
  done カテゴリのステータスへ進みます（監査ログに記録）。
- コミット・PR への単なる紐付けはタスクのリンク機能
  （`github_commit` / `github_pr` / `github_issue`）で行います。
  リンクの外部 ID の既定は URL そのもので、テナント内で一意です。

### Slack

- リンク紐付け: タスクに Slack メッセージの URL を `slack` リンク
  として付けられます（内容の取得は行いません）。
- 通知: 接続に Incoming Webhook URL をトークンとして設定すると、
  Kosu の通知イベント（割当・コメント・締切リマインド等）が
  テナントに1回だけ Slack へ投稿されます。`config.channel` は
  表示用のラベルです（Incoming Webhook の投稿先は URL 側で決まります）。

### Google カレンダー（基盤のみ）

- 現状、サービス側に Google の OAuth 資格情報が未設定のため、
  カレンダーの取り込みは行えません。接続は常に「未接続」と表示され、
  `GET /api/v1/tenants/:tenantId/google-calendar/status` が理由と
  現在の到達範囲（ダッシュボード API と MCP の `kosu_dashboard` で
  日単位の予定対照ができること）を返します。
- OAuth 資格情報を設定した時点で、予定の取り込みと工数との対照表示を
  有効化する設計です（この範囲はフェーズ4では未実装として明記）。

### iCal フィード

- `POST /api/v1/tenants/:tenantId/ical-feeds` でフィードを作成し、
  表示される URL（`/feeds/ical/<token>.ics`、1回だけ表示）を
  カレンダーアプリに登録します。
- 内容は、自分が読めるプロジェクトの、期限があり未アーカイブの
  タスクです（終日イベントとして表現）。トークンはハッシュで保存し、
  失効は DELETE で即時に効きます。

### メールでタスク作成

- プロジェクトごとに受付トークンを発行します
  （`POST .../projects/:projectId/mail-inbound-tokens`、1回だけ表示）。
- 転送サービス（メールの内容を HTTP POST するサービス）から
  `POST /inbound/mail/<token>` に `{ "subject": "...", "from": "...",
  "text": "..." }` を送ると、subject がタイトルのタスクがその
  プロジェクトにできます。プレーンテキスト本文の場合は1行目を
  タイトルにします。
- 実メールボックスへの接続（IMAP 等）はフェーズ4の範囲外です。

### TimeCrowd

- 設定: API トークン、取り込み先プロジェクト、任意で
  `config.base_url`（既定 `https://timecrowd.net/api/v1`）。
- 手動同期でタスクと工数を取り込みます。外部 ID で重複防止し、
  再同期しても二重に記録されません。取り込んだ工数は同期を
  実行したアカウントのものとして記録します。

## 移行インポート（ファイル取り込み）

`POST .../projects/:projectId/imports` に `{ format, content }` を
送ります。対応形式:

| format | 元データ | 列の対応 |
|---|---|---|
| `toggl` | Toggl の詳細レポート CSV | Task / Project / Description、Start date+time、End date+time、Duration |
| `clockify` | Clockify の詳細レポート CSV | Task / Project / Description、Start/End date+time、Duration |
| `kimai` | Kimai のエクスポート CSV | Activity / Project、Date + Begin / End、Duration |
| `csv` | 汎用 CSV | `task`（または title）、`started_at`、`ended_at`、`duration_seconds`（ISO 日時も可） |
| `activitywatch` | ローカルで確認・選別した ActivityWatch のウィンドウデータ JSON | `currentwindow` バケットの events（従来の型なし app 付き行も対応）。30 秒未満は除外し、アプリごとの `ActivityWatch: <app>` タスクにウィンドウ時間の下書きとして記録 |

- 取り込んだ行は内容ハッシュで外部 ID を作り、同じファイルを
  再取り込みしても二重に記録されません（上限 5,000 行/回、4 MB）。
- ActivityWatch の入力は **ローカルで確認したウィンドウデータだけ** にしてください。
  全バケットのエクスポートには AFK・ブラウザーなどの補助ストリームと、
  タイトルや URL などの非公開情報が含まれ得ます。元データを丸ごと送信せず、
  ローカルで必要なウィンドウ行だけを選別し、不要な情報を除いてから取り込みます。
- `currentwindow` 以外の明示的な型のバケット（空でも）、有効時間のある行の空の app・
  status フィールド、異なるウィンドウ行の同一入力内の時間重複は、タスクや工数を
  作成する前にファイル全体をエラーとして拒否します。別の正常行だけを部分的に
  保存しません。隣接する時間範囲と同一行の再取り込みは従来どおりです。
- 記録される時間は **ウィンドウの経過時間の推定** であり、AFK 除外済みの実作業時間、
  承認済み工数、請求時間ではありません。同期実行結果にもこの注意を表示します。
  対象行がない場合はゼロ件と明示します。既存の工数、別ファイル間の重複、
  複数端末の統合、AFK を除いた実作業時間への変換は自動で修正しません。
  過去の取り込み結果は必要に応じて確認し、異なる形式に変換して再取り込みするだけでは
  既存の重複排除が保証されない点にも注意してください。
- 元データの説明文はコピーしません（タスク本文・工数メモは
  クライアント側暗号化のため）。
- 結果は同期履歴（kind=import）に残ります。

## テナント単位のデータ書き出し（バックアップ）

- `GET /api/v1/tenants/:tenantId/export`（テナントのオーナーのみ）。
- 形式は `format: "kosu-tenant-export"`、version 1 の JSON です。
- 暗号化フィールド（タスク本文、工数メモ、コメント本文など）は
  **暗号文のまま**含まれます。復号にはクライアント側の鍵が要ります。
- 含まれないもの: アカウント本体（ID 参照のみ）、API キーのハッシュ、
  セッション/OIDC の内部状態、同期の変更ログ・競合・端末、通知の
  配信ログ、そして連携トークンや Webhook シークレット、フィード/
  受付トークン のハッシュなどの秘密情報全般（接続には
  `has_secret` フラグだけが付きます）。

## 工数イベントの Webhook（AI 自動化フック）

テナント単位の送信 Webhook（画面のテナント設定 → Webhook、または
`POST /api/v1/tenants/:tenantId/webhooks`、テナント管理者のみ）で、
工数まわりのイベントを購読できます。AI エージェントや自動化
スクリプトが、タイマーと工数の変化にその場で反応するための
フックです。

購読できる工数イベント:

| イベント | 発火タイミング |
|---|---|
| `time_entry_created` | 工数エントリが作成されたとき（タイマー開始時の作成も含む） |
| `time_entry_updated` | 工数エントリが編集されたとき |
| `timer_started` | タイマーが開始されたとき（`time_entry_created` の直後） |
| `timer_stopped` | タイマーが停止されたとき（このイベントのみ） |

`events` に `"*"` を指定すると全イベントを購読できます。

通知系の Webhook との違い: これらのイベントには受信者という
概念がないため、アプリ内通知は作られず、個人の通知設定
（kind 別 on/off、静音時間）も適用されません。購読している
有効なエンドポイントすべてへ、テナント単位で配信します。

ペイロード（通知系と同じ封筒形式）:

```json
{
  "event": "timer_started",
  "tenant_id": "<tenant-id>",
  "actor_account_id": "<操作したアカウントの内部ID>",
  "title": "タイマーを開始しました",
  "payload": { "entry": { "id": "...", "task_id": "...",
    "started_at": "...", "ended_at": null, "note_enc": null } },
  "related": { "type": "time_entry", "id": "<entry-id>" },
  "sent_at": "2026-11-30T00:00:00.000Z"
}
```

`payload.entry` は REST の工数表現と同じで、メモは暗号文
（`note_enc`）のままです。

- 署名: ヘッダー `x-kosu-signature: sha256=<hex>` に、エンド
  ポイントのシークレット（作成時に1回だけ表示）でリクエスト
  ボディ全体を HMAC-SHA256 した値が入ります。イベント名は
  `x-kosu-event` ヘッダーでも分かります。受信側は署名を検証
  してから処理してください。
- 配信ログ: 全試行が `webhook_deliveries` に記録されます
  （ステータスコードとエラー含む）。配信は1回のみで、失敗して
  も自動再送はしません。配信の失敗が工数の記録自体を失敗
  させることはありません。

受信側の最小サンプル（疑似コード）:

```js
// POST /hooks/kosu
const ok = timingSafeEqual(
  "sha256=" + hmacSha256Hex(process.env.KOSU_WEBHOOK_SECRET, rawBody),
  req.headers["x-kosu-signature"],
);
if (!ok) return reply(401);
const { event, payload } = JSON.parse(rawBody);
if (event === "timer_stopped") {
  // payload.entry に停止したエントリが入っている
}
return reply(200);
```

## セキュリティメモ

- 受信 Webhook は接続ごとのシークレットで HMAC-SHA256 署名を
  検証し、定数時間比較します。シークレットの再発行は接続の
  作り直しで行います。
- 連携トークン・Webhook URL・フィード/受付トークンの平文は、
  作成時に1回だけ返します。
