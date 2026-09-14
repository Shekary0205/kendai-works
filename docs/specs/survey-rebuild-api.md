# アンケート再構築 — バックエンド API 契約（Edge Function）

- 作成日: 2026-09-13
- 対象: `supabase/functions/make-server-04680042/surveys.ts`（新規モジュール）と `survey_google.ts`（Google 取り込み）
- 共有型: `supabase/functions/make-server-04680042/survey_schema.ts`（フロントの `src/components/survey/schema.ts` と同一内容）
- DB: `supabase/migrations/028_survey_forms.sql`（`survey_forms` / `survey_form_responses`、バケット `survey-files`）

## 0. 全体方針

- 旧 KV ルート（index.ts の `// アンケート機能` ブロック、`/surveys/*` と `/public-survey/*`）は **すべて削除** し、`registerSurveyRoutes(app, deps)` に置き換える。
- パスの prefix は既存どおり `/make-server-04680042`。公開系は `/public-survey/:token/...` を維持（配布済みリンク `?survey=<token>` との互換）。
- 認可は Edge 側で行う（service_role シングルトン）。
  - **メンバー**: `organization_members` に `(user_id, organization_id)` の行がある。
  - **管理者**: `membership.role === 'admin'`。
  - **編集権限 (can_edit)**: 作成者 または 管理者。
  - **結果閲覧 (can_view_results)**: 作成者 / `settings.result_viewers` に含まれる / 管理者。
  - **回答可否**: メンバー かつ `settings.allow_app_response` かつ 未締切 かつ（`target_type==='members'` なら `target_members` に含まれる、作成者は常に可）。
- レスポンス規約: 成功 `{ success: true, ... }`、失敗 `{ error: '<日本語>' }` + HTTP 400/401/403/404/409/500。公開系は `{ valid: false, error }`。
- 全ルートは try/catch で 500 `{ error: '...: <message>' }`。
- `updated_at` はサーバーで更新。`schema` / `settings` は保存前に **サニタイズ**（後述 §7）。

## 1. deps（index.ts から渡す）

```ts
export interface SurveyDeps {
  createClient: () => any;                              // service_role シングルトン
  createNotification: (supabase, userId, organizationId, type, title, message, senderId?, senderName?, relatedId?, link?) => Promise<void>;
  getGoogleAccessToken: () => Promise<string | null>;
  getGoogleServiceAccount: () => { client_email: string; private_key: string; token_uri?: string } | null;
  fetchProfilesMap: (supabase, ids: (string | null | undefined)[]) => Promise<Map<string, any>>;
}
```

index.ts 側の編集は 3 箇所のみ:
1. `import * as kv from "./kv_store.ts";` の直後に `import { registerSurveyRoutes, deleteOrganizationSurveys } from "./surveys.ts";`
2. 旧アンケートブロック（`// アンケート機能` の `// ====` から `POST /public-survey/:token/respond` ルートの `});` まで）を削除し、同じ位置に `registerSurveyRoutes(app, { createClient, createNotification, getGoogleAccessToken, getGoogleServiceAccount, fetchProfilesMap });`
3. 団体削除 `delete-execute` 内の壊れた `surveys` / `survey_responses` テーブル削除 4 行を `await deleteOrganizationSurveys(supabase, organizationId);` に置換。
4. `NOTIFICATION_FEATURE` に `survey_response: 'survey'` を追加、`pushNotificationTypes` に `'survey_response'` を追加。

## 2. 一覧・本体

### GET `/surveys/:organizationId`
- メンバー。
- 返却: `{ success, surveys: Survey[], unansweredCount }`
  - 自団体の `survey_forms`（`created_at` 降順）に加え、**他団体で `settings.result_viewers` に自分が含まれるもの**（`is_foreign: true`, `organization_name`）。
  - `status='draft'` は作成者と管理者にのみ返す。
  - `target_type==='members'` は作成者 / 管理者 / `target_members` 該当者にのみ返す。
  - 派生値: `has_responded`, `my_response_id`（`survey_form_responses.user_id = me` の最新）、`can_edit`, `can_view_results`, `is_effectively_closed`（`isEffectivelyClosed()`）。
  - `unansweredCount` = 自分が回答でき（回答可否条件）かつ未回答の active 件数。
  - `has_responded` は 1 クエリ（`.in('survey_id', ids).eq('user_id', me)`）で解決する。
- 一覧では `schema` を返さない（サイズ削減）… ただしフロントの一覧カードは設問数を表示したいので `question_count` を付与する。

### GET `/surveys/:organizationId/summary`
- メンバー。ホームカード用の軽量版。`{ success, unansweredCount, items: [{ id, title, deadline }] }`（最大 5 件）。

### GET `/surveys/:organizationId/:surveyId`
- メンバー（draft は can_edit のみ）。`{ success, survey }`（`schema` の `image_block.image_url` を署名 URL 1 時間で付与）。他団体の閲覧者は `organizationId` に **自団体 ID** を渡してよい（サーバーは survey の organization_id で判定し `is_foreign` を返す）。

### POST `/surveys/:organizationId`
- メンバー。body `{ title?, description?, schema?, settings?, source_type? }`。`status: 'draft'`、`public_token` は DEFAULT。
- 返却 `{ success, survey }`。
- **テンプレート/複製**: `POST /surveys/:organizationId/:surveyId/duplicate` → 新規 draft（タイトル末尾「のコピー」、設問 ID は振り直し、Google 連携情報は複製しない）。

### PUT `/surveys/:organizationId/:surveyId`
- can_edit。body `{ title?, description?, schema?, settings? }`（部分更新。ビルダーの自動保存が 2.5 秒デバウンスで呼ぶ）。
- `schema` を保存する際、既存回答が存在する設問 ID は **削除されても回答側はそのまま**（表示時に無視）。
- 返却 `{ success, survey, updated_at }`。

### POST `/surveys/:organizationId/:surveyId/publish`
- can_edit。`status: 'active'`, `published_at`（初回のみ）。バリデーション: タイトル必須、設問 1 つ以上、選択系の選択肢 1 つ以上（空ラベルは除去）、グリッドは行・列 1 つ以上。
- 通知（§6）: 初回公開時のみ。`settings.notify_on_publish === false` なら送らない。
- 返却 `{ success, survey, notified }`（`notified` は通知を送った人数）。

### POST `/surveys/:organizationId/:surveyId/close` / `/reopen`
- can_edit。close: `status:'closed'`, `closed_at`, `settings.accepting_responses=false`。関連通知 `type in ('survey')` を既読化（自分以外も。既存挙動踏襲）。reopen: `status:'active'`, `accepting_responses=true`, `closed_at=null`。

### DELETE `/surveys/:organizationId/:surveyId`
- can_edit。行削除（CASCADE で回答も）。Storage `survey-files/<org>/<surveyId>/` 配下を list → remove（best effort）。関連通知（`related_id = surveyId`）を削除。

### PUT `/surveys/:organizationId/:surveyId/viewers`
- 作成者 or 管理者。body `{ viewerIds: string[] }` → `settings.result_viewers`。

### POST `/surveys/:organizationId/:surveyId/share-link`
- メンバー。`{ success, token: public_token, url: null }`（URL はフロントが `${origin}${pathname}?survey=${token}` で組む）。

### GET `/surveys/:organizationId/:surveyId/non-respondents`
- can_view_results。送信先（`target_type==='members'` なら target_members、それ以外は団体全メンバー）から回答者（`user_id` 一致、Google 型は `respondent_email` とユーザーの email の突合も）を除いた一覧。
- 返却 `{ success, targets: number, nonRespondents: [{ id, name }], lastRemindedAt: string | null }`（`lastRemindedAt` は `settings.last_reminded_at`）。

### POST `/surveys/:organizationId/:surveyId/remind`
- can_edit。未回答者へ通知（type `survey`, title `回答のお願い`, message `「{title}」がまだ未回答です`, link `survey:<id>`）。前回から 24 時間未満なら 429 `{ error: 'リマインドは 24 時間に 1 回までです', nextAllowedAt }`。締切済み/下書きは 400。
- 成功時 `settings.last_reminded_at` を更新。返却 `{ success, notified, nextAllowedAt }`。

### 一覧の `has_responded`（Google フォーム型）
- `source_type==='google_form'` は `survey_form_responses.respondent_email` がユーザーの email（大文字小文字無視）と一致する回答があれば `has_responded=true`。

### POST `/surveys/:organizationId/:surveyId/media`
- can_edit。multipart `file`（画像のみ、10MB）。保存先 `survey-files/<org>/<surveyId>/media/<uuid>.<ext>`。返却 `{ success, path, url }`。

## 3. 回答（アプリ内）

### POST `/surveys/:organizationId/:surveyId/respond`
- 回答可否条件（§0）。body `{ answers: Answers, respondentOrganizationId?: string }`。
- サーバー検証: `coerceAnswers(schema, answers)` → `visibleQuestions(schema, answers)` に対して `validateAnswers()`。エラーがあれば 400 `{ error: '入力内容を確認してください', fieldErrors: { [itemId]: msg } }`。
- `dedupe_key`: `limit_one_response ? 'user:'+uid : 'id:'+newId`。UNIQUE 違反（23505）→ 409 `{ error: '既に回答済みです', responseId }`。
- `respondent_name` = プロフィール名（`user.user_metadata.name || email`）、`respondent_organization_id/name` は `respondentOrganizationId || organizationId` の `organization_members` から。
- 通知（§6 新着回答）。
- 返却 `{ success, responseId }`。

### PUT `/surveys/:organizationId/:surveyId/responses/:responseId`
- 自分の回答（`user_id = me`）かつ `settings.allow_edit_after_submit` かつ未締切。body `{ answers }`。同じ検証。返却 `{ success }`。

### GET `/surveys/:organizationId/:surveyId/my-response`
- メンバー。`{ success, response: SurveyResponse | null }`（編集画面の初期値用）。

### GET `/surveys/:organizationId/:surveyId/responses?limit=200&offset=0`
- can_view_results。`{ success, survey, responses: SurveyResponse[], total }`。
  - `submitted_at` 降順。`respondent_avatar_url` は `fetchProfilesMap` / `profileImagePath` から署名 URL（1 時間）。
  - `settings.anonymous_results` が true で、呼び出し元が作成者・管理者でない場合は `respondent_name='匿名'`, `respondent_email=null`, `user_id=null`, avatar なし。
  - file 回答は `url` を署名 URL（1 時間）で付与。
  - limit 上限 1000。フロントは全件取得のためページングを回す。

### DELETE `/surveys/:organizationId/:surveyId/responses/:responseId`
- 作成者 or 管理者。

### POST `/surveys/:organizationId/:surveyId/upload`
- 回答可否条件。multipart `file` + `itemId`。設問の `file_max_mb` / `file_accept` / `file_max_count` を検証（MIME は accept グループ→拡張子/MIME 表で判定）。保存先 `survey-files/<org>/<surveyId>/responses/<uid or anon>/<uuid>.<ext>`。返却 `{ success, file: FileAnswer }`（path/name/size/type。url は付けない）。

## 4. 公開回答（認証不要）

### GET `/public-survey/:token`
- `survey_forms.public_token = token`。無ければ 404 `{ valid:false, error:'無効なリンクです' }`。draft は 404。
- 返却 `{ valid: true, survey: { id, title, description, schema（image_url 署名付き、gf は除去）, settings: { show_progress, shuffle_questions, confirmation_message, collect_email, limit_one_response, allow_edit_after_submit, show_summary_to_respondents, allow_public_response, deadline }, status, is_effectively_closed, organizationName, createdByName }, viewer: { loggedIn: boolean, name?: string, isMember?: boolean } }`
  - `Authorization` が付いていて有効なら `viewer.loggedIn=true`（フロントは名前欄を省略できる）。
  - `allow_public_response=false` かつ未ログイン → `{ valid: true, survey, publicDisabled: true }`（フロントは「このアンケートはアプリ内でのみ回答できます」）。

### POST `/public-survey/:token/respond`
- body `{ respondentName: string, respondentEmail?: string, answers, deviceKey?: string }`。
- ログイン済み（有効な Authorization）かつ団体メンバーなら **アプリ回答として保存**（`channel:'app'`, `user_id`, `dedupe_key 'user:'`）。それ以外は `channel:'public'`。
- 公開の重複判定: `limit_one_response` のとき `collect_email && email` なら `'email:'+lower(email)`、それ以外は `deviceKey` があれば `'device:'+deviceKey`、無ければ `'id:'+id`。
- 検証は §3 と同じ。締切なら 400 `'このアンケートは締め切られています'`。名前空は 400。
- 返却 `{ success, responseId, editToken }`（editToken は公開のみ。アプリ回答は null）。

### GET `/public-survey/:token/responses/:responseId?editToken=`
- `edit_token` 一致で `{ success, response }`。

### PUT `/public-survey/:token/responses/:responseId`
- body `{ editToken, respondentName?, respondentEmail?, answers }`。`allow_edit_after_submit` かつ未締切。

### POST `/public-survey/:token/upload`
- multipart `file` + `itemId`。§3 upload と同じ制約。未締切のみ。パスの uid 部分は `anon`。

### GET `/public-survey/:token/summary`
- `settings.show_summary_to_respondents` のときのみ。`summarizeAll(schema, responses, includeTexts=false)` と `total`。それ以外 403。

## 5. Google フォーム連携

### GET `/surveys/:organizationId/google-config`
- メンバー。`{ success, configured: boolean, serviceAccountEmail: string | null }`。

### POST `/surveys/:organizationId/google-form/preview`
- メンバー。body `{ formUrl: string, spreadsheetUrl?: string, columnOverrides?: Record<string, ColumnOverride> }`。
- 処理（`survey_google.ts` の `previewGoogleForm`）:
  1. `parseGoogleFormUrl`。不正なら 400 `'Google フォームの URL 形式が正しくありません'`。
  2. `form_id` があれば **Forms API** `GET https://forms.googleapis.com/v1/forms/{formId}` を試す。成功なら `items[]` から `SurveySchema` を生成（§5.1）。`mode='forms_api'`。
  3. Forms API が 403/404 または form_id 無し → `spreadsheetUrl` が必須。無ければ 400 `'回答スプレッドシートの URL を入力してください（フォームがサービスアカウントに共有されていないため）'`。
  4. Sheets API で `spreadsheets.get`（シート選択 §5.2）→ `values.get`（ヘッダー + 先頭 200 行）→ `inferSchemaFromHeaders` で schema 生成。`mode='sheets'`。
  5. Forms API 成功 かつ spreadsheetUrl あり → 回答は Forms API から取るが、`spreadsheet_url` は「スプレッドシートで開く」用に保持。
- 返却 `{ success, preview: { title, description, link: GoogleFormLink, schema, mode, warnings: string[], responseCount: number | null } }`。
- エラー文言（SA メール `{email}` 入り）:
  - SA 未設定 → 500 `'Google サービスアカウントが Edge Function に設定されていません'`
  - Sheets/Forms API 未有効化（`SERVICE_DISABLED` / `accessNotConfigured`）→ 500 `'Google {Sheets|Forms} API が有効化されていません（GCP 側の設定）。管理者に連絡してください'`
  - 403 その他 → 400 `'アクセスできません。\n"{email}" に閲覧者として共有してください。\n共有直後は反映まで数分かかることがあります'`
  - 404 → 400 `'見つかりません。URL を確認し、"{email}" に閲覧者として共有してください'`
  - 429/5xx → 1 秒後 1 回再試行 → 503 `'Google API の利用制限に達しました。しばらくしてから再度お試しください'`
  - タイムアウト（15 秒）→ 504 `'Google への接続がタイムアウトしました'`

### POST `/surveys/:organizationId/google-form`
- メンバー。body `{ title?, description?, formUrl, spreadsheetUrl?, columnOverrides?, settings? }`。preview と同じ処理で `survey_forms` を `source_type:'google_form'`, `status:'active'`（登録＝公開）, `google_form: link`, `schema` で作成。`settings.allow_app_response=false`, `allow_public_response=false`（回答は Google 側）。その後 **即時 sync**（§5.3）を 1 回実行し結果を返す。通知（§6 公開）。
- 返却 `{ success, survey, sync: { imported, total, warnings }, notified }`。

### PUT `/surveys/:organizationId/:surveyId/google-form`
- can_edit。body `{ formUrl?, spreadsheetUrl?, columnOverrides? }`。URL が変わるか overrides が変わったら preview を再実行して `schema`/`google_form` を更新（既存回答の `answers` は設問 ID が `gf` の header/questionId ベースで安定するため保持される）。

### POST `/surveys/:organizationId/:surveyId/google-form/sync`
- メンバー。前回同期から 20 秒未満なら 429 `{ error: '同期は 20 秒に 1 回までです', retryAfter }`（`google_form.last_synced_at`）。
- `fetchGoogleResponses(link, schema)` → 各回答を `{ survey_id, organization_id, user_id: null, respondent_name, respondent_email, channel:'google_form', dedupe_key:'gf:'+external_response_id, external_response_id, answers, submitted_at }` で **upsert**（`onConflict: 'survey_id,dedupe_key'`、answers/updated_at を更新）。
- `google_form.last_synced_at`, `last_sync_error` を更新。返却 `{ success, imported, total, syncedAt, warnings }`。
- 結果取得 `GET .../responses` は Google 型のとき `?sync=1` で同期してから返す（20 秒スロットル込み）。

### 5.1 Forms API → SurveySchema
- `forms.get` の `items[]` を順に走査。`pageBreakItem` で新セクション開始。`questionItem.question` の種別:
  - `textQuestion.paragraph ? long_text : short_text`
  - `choiceQuestion.type`: `RADIO`→single、`CHECKBOX`→multiple、`DROP_DOWN`→dropdown。`options[].value`、`isOther`→`allow_other`。`goToSectionId`/`goToAction` → `Option.goto`（`NEXT_SECTION`→'next', `SUBMIT_FORM`→'submit'）。
  - `scaleQuestion` → linear_scale（low/high/lowLabel/highLabel）
  - `ratingQuestion` → rating（ratingScaleLevel, iconType STAR/HEART/THUMB_UP）
  - `dateQuestion` → date（includeYear, includeTime）
  - `timeQuestion` → time（duration → 'duration'）
  - `fileUploadQuestion` → file
  - `questionGroupItem` → `grid.columns.type` が RADIO→grid_single / CHECKBOX→grid_multiple、`questions[].rowQuestion.title` を rows、`grid.columns.options` を columns
  - `textItem` → title_block、`imageItem` → image_block（`image.contentUri` は期限付きなので `image_url` に入れ保存しない）、`videoItem` → video_block（youtubeUri）
  - `required` → `required`
- 設問 ID は `gfq_<questionId>`（グリッドは `gfg_<itemId>`、行 ID は `questionId`）。`gf.forms_item_id` / `gf.forms_question_id` を保存。
- タイトル/説明は `info.title` / `info.description`。

### 5.2 Sheets → SurveySchema（フォールバック）
- シート選択: gid 指定 → 「フォームの回答」/「Form Responses」で始まる最初のシート → 先頭。
- ヘッダー: 列 A「タイムスタンプ」/「Timestamp」は無視。「メールアドレス」/「Email Address」は `respondent_email` へ（設問にしない）。
- グリッド検出: 同じ接頭辞 `X [row]` を持つヘッダーが 2 つ以上 → 1 つの `grid_single` 設問（rows = `[...]` 内、`gf.row_headers`）。値に `", "` が多ければ grid_multiple。
- 型推定（列ごと、サンプル最大 200 行、`ColumnOverride.type` があれば優先、`hidden` は除外）:
  1. 非空 3 件未満 → short_text
  2. 全て `^\d+$` かつ異なり数 ≤ 10 かつ最大 ≤ 10 → linear_scale（min/max を実測）
  3. 全て `YYYY/MM/DD` 形式 → date、全て `HH:mm(:ss)` → time
  4. 値の 30% 以上に `", "` を含み分割後の異なり数が減る → multiple（options = 分割後の異なり値。`ColumnOverride.options` があればそれで最長一致分割）
  5. 異なり数 ≤ 15 かつ 異なり/件数 ≤ 0.6 → single（options = 異なり値）
  6. 平均長 > 40 → long_text、それ以外 short_text
- 設問 ID は `gfc_<列番号>`（ヘッダーが変わっても列位置で安定）。`gf.header` を保存。`schema.gf_headers` に生ヘッダー。

### 5.3 回答取り込み
- Forms API: `GET /v1/forms/{formId}/responses?pageSize=5000&pageToken=`。`responses[]`: `responseId`→external、`lastSubmittedTime`→submitted_at、`respondentEmail`、`answers[questionId].textAnswers.answers[].value`（複数 → 配列 / グリッドは行 questionId ごと）、`fileUploadAnswers` → `FileAnswer{ path:'gdrive:'+fileId, name:fileName, size:0, type:mimeType, url:'https://drive.google.com/open?id='+fileId }`。scale/rating は Number。
- Sheets: 全行取得（`values.get`、`FORMATTED_VALUE`）。external_response_id = `sha1(タイムスタンプ + '|' + 行の全セル結合)` の先頭 24 文字（行の再取得で安定）。`respondent_name` はメール列があればメールのローカル部、なければ `回答 #<行番号>`。multiple は `ColumnOverride.options` による最長一致分割、無ければ `", "` 分割。
- 5,000 行を超える場合は末尾 5,000 行のみ取り込み、warnings に追記。

## 6. 通知契約

| イベント | 対象 | type | title / message | link |
|---|---|---|---|---|
| 公開（publish / Google 登録） | `target_type==='members'` → target_members − 作成者、それ以外 → 団体全メンバー − 作成者。**`settings.notify_on_publish === false` なら送らない** | `survey` | `新しいアンケート` / `「{title}」が公開されました` | `survey:<id>` |
| 新着回答（`notify_on_response`） | 作成者 ∪ result_viewers − 回答者 | `survey_response` | `新しい回答` / `「{title}」に回答がありました（{n}件）` | `survey-results:<id>` |

- `related_id = surveyId`。
- 公開のファンアウトはレスポンス前に `Promise.all`（8 並列に分割）で `createNotification` を await する。
- 新着回答は同一 `(user_id, type, related_id)` の未読が既にあれば message と created_at を更新して増やさない（直接 UPDATE）。
- Dashboard 側: `handleNotificationNavigation` に `survey-results:<id>` と bare `survey` を追加、`Notifications.tsx` の getIcon に `survey` / `survey_response` → ClipboardList。

## 7. サニタイズ / 制限

- `schema.sections` ≤ 50、items ≤ 200、options ≤ 100、rows/columns ≤ 30、文字列は 2000 文字で切る。
- `settings` は既知キーのみ採用（`defaultSettings()` にマージ）。`deadline` は ISO 文字列か null。
- `image_url` / `url` は保存前に除去（読み取り時に付与）。
- ファイル: `file_max_mb` ≤ 10、`file_max_count` ≤ 10。MIME 判定表: image(`image/*`)、pdf(`application/pdf`)、document(doc/docx/txt/odt)、spreadsheet(xls/xlsx/csv/ods)、presentation(ppt/pptx/odp)、video(`video/*`)、audio(`audio/*`)、any。

## 8. 団体削除 / アカウント削除

- `deleteOrganizationSurveys(supabase, organizationId)`: `survey-files/<org>/` 配下を list → remove（best effort）、`survey_forms` を `organization_id` で delete（CASCADE）。
- アカウント削除: `user_id` は `ON DELETE SET NULL` で自動。

## 9. Edge の型検査

- `npx -y deno@2 check supabase/functions/make-server-04680042/index.ts`（npm: 指定子の解決に時間がかかる場合あり）。
- デプロイ前に `git fetch origin` で index.ts が origin/main より古くないことを確認。
