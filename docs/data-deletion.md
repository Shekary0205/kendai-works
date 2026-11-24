# 団体削除時のデータ削除台帳

団体削除 (`POST /organizations/:organizationId/delete-execute`、実装は `purgeOrganizationData`) が削除するデータの一覧。
テーブル・Storage バケット・KV キーを追加したら、この台帳と `purgeOrganizationData` の両方を更新すること。
参照元: `supabase/schema/schema.sql` (本番スキーマのスナップショット), `supabase/schema/storage_buckets.txt`。

## 方針

- 会計の記録・領収書画像を含む団体のすべてのデータを削除する (オーナー決定)。
- 削除前に管理者へ会計データの控え保存を促す (Settings の削除確認 UI に警告とチェックボックス)。
- 削除順は 子テーブル → 親テーブル → Storage → KV → `organization_members` → `organizations`。
- 途中で 1 つでも失敗したら、メンバー行・団体本体・削除リクエストを残して 500 を返す (再実行できる)。成功を装わない。
- スキーマ上、`organization_id` 列 (text) には `organizations` への FK がなく、団体削除で自動的に消える行はない。FK の `ON DELETE CASCADE` は子→親の関係のみ。そのためコードで明示的に削除する (CASCADE は保険)。

## 1. DB テーブル

凡例: 直接 = 団体 ID の列を持つ。子 = 親テーブル経由で団体に紐づく。CASCADE = 親削除時に FK で連鎖削除されるが、コードでも明示削除する。

### 団体 ID (text) を持つテーブル (直接削除)

| テーブル | 列 | 備考 |
|---|---|---|
| todos / todo_categories / todo_comments | organization_id | todo_comments は todo_id 経由でも削除 |
| projects | organization_id | |
| events | organization_id | |
| event_minute_links | organization_id | |
| event_shared_organizations | shared_organization_id | 他団体のイベントがこの団体へ共有された行。event_id 経由でも削除 |
| meeting_minutes / meeting_minute_categories / meeting_minute_drafts | organization_id | |
| board_posts / board_reactions | organization_id | |
| organization_announcements / announcement_reactions / announcement_reads | organization_id | |
| equipment / equipment_categories / equipment_history | organization_id | |
| manuals / manual_categories | organization_id | |
| budget_items / expense_requests / expense_categories | organization_id | 会計 |
| expense_purchases / expense_receipts | organization_id | 会計 (領収書メタ。画像は Storage) |
| income_reports / income_receipts / income_receipt_settings | organization_id | 会計 |
| organization_fiscal_years | organization_id | 年度の一覧 (migration 044) |
| chat_messages / chat_groups | organization_id | |
| user_stamps | organization_id | |
| schedule_polls | organization_id | |
| survey_forms / survey_form_responses | organization_id | |
| shared_surveys | source_organization_id / target_organization_id | 共有元・共有先どちらの行も削除 |
<<<<<<< HEAD
| drive_uploads / google_login_records | organization_id | drive_uploads はアプリから Drive に追加したファイルの記録 (migration 051。drive_access_log は 051 で廃止) |
| organization_drive_pins / organization_drive_settings | organization_id | ピンは個人のもの (051 で user_id を追加)。アカウント削除でもその人のピンを消す |
=======
| drive_access_log / google_login_records | organization_id | |
| organization_drive_pins / organization_drive_settings | organization_id | |
>>>>>>> e871be78c5d6f7b794ca02063812a8e241fd3605
| organization_totp_secrets | organization_id | |
| organization_icons | organization_id | 団体アイコン (migration 046。画像は表の中の data URL) |
| notifications / push_subscriptions | organization_id | |
| organization_departments / organization_member_departments | organization_id | |
| organization_members | organization_id | 最後に削除 (トリガーで member_departments も削除される) |

### 団体 ID (uuid) を持つ旧テーブル (団体 ID が UUID 形式のときのみ削除)

| テーブル | 列 | FK |
|---|---|---|
| organizations | id | organizations 自体 (最後に削除) |
| members | org_id | organizations(id) ON DELETE CASCADE |
| chat_rooms | org_id | organizations(id) ON DELETE CASCADE |
| notification_recipients | org_id | organizations(id) ON DELETE CASCADE |

アプリのコードは現状これらを使っていない (旧スキーマの名残)。団体 ID が UUID でない場合は型エラーを避けるためスキップする。

### 子テーブル (親の ID を実クエリで解決してから `.in()` で削除)

| 子テーブル | 親 (FK 列) | CASCADE |
|---|---|---|
| todo_assignees / subtasks / todo_comments | todos (todo_id) | あり |
| project_tasks | projects (project_id) | あり |
| task_assignees / task_comments | project_tasks (task_id) | あり |
| project_assignees / project_comments / project_notes | projects (project_id) | あり |
| project_note_comments | project_notes (note_id) | あり |
| event_attendance / event_comments / event_hopefuls / event_participants / event_shared_organizations / event_minute_links | events (event_id) | あり |
| board_comments / board_reactions | board_posts (board_post_id / post_id) | あり |
| announcement_reactions / announcement_reads | organization_announcements (announcement_id) | あり |
| equipment_history | equipment (equipment_id) | あり |
| manual_shared_members | manuals (manual_id) | あり |
| expense_receipts | expense_requests (expense_id) | あり |
| expense_purchases | expense_requests (expense_id) | なし (FK 無し。明示削除が必須) |
| chat_message_reactions | chat_messages (message_id) | あり |
| chat_group_members / chat_group_messages | chat_groups (group_id) | あり |
| chat_group_message_reactions / chat_group_message_reads | chat_group_messages (message_id) | あり |
| schedule_poll_responses | schedule_polls (poll_id) | あり |
| survey_form_responses | survey_forms (survey_id) | あり |

### 削除しないもの

- 団体に属さないテーブル: accounts, cleared_departments, fully_cleared_users, survey_responses (学籍番号アンケート), festival_projects, festival_secrets, profiles, kv_store_04680042_survey_bak。
- `calendar_feed_tokens` (カレンダーの購読用URL、migration 048): 人ごとの行で団体に属さない。配信のたびに今の所属団体だけを読むので、団体を消せばその予定は次の更新で出なくなる。アカウントを消すと外部キーで一緒に消える。
- `survey_form_responses.respondent_organization_id` がこの団体の行 (他団体のアンケートへ、この団体として回答した行): 他団体の集計を変えないため残す。必要なら別途検討。
- `events.participating_organizations` (text) に他団体のイベントがこの団体名を含む記述: 他団体のデータなので触らない。
- `projects.drive_folder_id` 等が指す Google Drive 上のフォルダ・ファイル: 外部サービスのため削除しない (DB の参照のみ消える)。

## 2. Storage バケット

`storage_buckets.txt` の全バケットについて、団体 ID プレフィックス配下を再帰的に列挙して削除する (`list` → `remove`、100 件ずつ)。加えて DB に記録されたパス (領収書・議事録・マニュアル・チャット添付など) も、プレフィックス外に保存された古いデータ向けに削除する。

| バケット | 公開 | パス規約 | 削除方法 |
|---|---|---|---|
| receipts | 非公開 | `{orgId}/{expenseId}/{uuid}.{ext}` | プレフィックス + expense_receipts.file_path |
| meeting-minutes | 非公開 | `{orgId}/{deptCode}/{ts}_{rand}.pdf`, `{orgId}/{deptCode}/images/...`, `{orgId}/drafts/{userId}/...`, `{orgId}/external/...`, `{orgId}/board/...` (掲示板画像) | プレフィックス + meeting_minutes.pdf_path / image_paths + board_posts.image_paths |
| manuals | 非公開 | `{orgId}/{uuid}.pdf` | プレフィックス + manuals.file_path |
| equipment | 公開 | `{orgId}/{equipmentId}/{ts}.{ext}` | プレフィックス |
| chat-files | 非公開 | プロフィール画像は `profiles/{userId}/avatar.{ext}` (ユーザー単位なので削除しない)。チャット添付は chat_messages.file_path | プレフィックス (念のため) + chat_messages.file_path / user_stamps.file_path |
| survey-files | 非公開 | 現行コードでの使用なし | プレフィックス (念のため) |

## 3. KV (`kv_store_04680042`) のキー

| キー | 内容 | 削除方法 |
|---|---|---|
| `surveys:{orgId}` | 団体のアンケート一覧 | 直接 |
| `survey_responses:{surveyId}` | 各アンケートの回答 | surveys の id から導出 |
| `survey_response:{surveyId}:{responseId}` | 各アンケートの回答 (1 件 1 キー、2026-11 以降の新しい保存形式) | surveys の id から導出 (getByPrefix) |
| `survey_token:{publicToken}` | アンケート公開リンク | surveys の public_token から導出 |
| `org_invite_codes:{orgId}` / `invite_code:{code}` | 招待コード | リスト経由 |
| `org_invite_links:{orgId}` / `invite_link:{token}` | 招待リンク | リスト経由 |
| `org_connections:{orgId}` | 接続先団体 ID のリスト | 直接。相手側のリストからはこの団体を除去 |
| `org_connection:{orgId}:{targetId}` / `org_connection:{targetId}:{orgId}` | 団体間接続 | リスト経由で両方向 |
| `org_connection_code:{code}` | 接続コード (24 時間) | 全走査して value.organizationId が一致するもの |
| `task_history:{orgId}:{todoId}` | タスク履歴 | プレフィックス走査 |
| `org_delete_request:{orgId}` | 削除リクエスト | 全削除成功後に削除 |

ユーザー単位のキー (`notification_prefs:{userId}`, `fcm_token:{userId}`, `busyness:{userId}`) は団体ではなくユーザーに属するため削除しない。

## 4. Auth

各メンバーの `user_metadata.organizations` から団体 ID を除去する (団体データ削除の成功後に実行。失敗しても団体は削除済みのため、レスポンスの `warnings` に記録する)。
