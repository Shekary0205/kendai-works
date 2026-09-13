# Google フォーム連携 仕様書（アンケート機能への統合）

- 作成日: 2026-09-13
- 対象ブランチ: `claude/google-form-integration-5c6535`
- ステータス: ドラフト（実装前）

## 1. 目的

団体が Google フォームで集めている申込・アンケートを、KENDAI WORKS のアンケート機能の中で **一元管理** し、回答を **アプリ内で閲覧・集計** できるようにする。

解決したい課題:

- 新歓申込・出店申込など外部向けフォームは Google フォームで運用しており、アプリのアンケートと管理場所が分かれている
- 回答状況を見るには Google のスプレッドシートを開く必要があり、役員の間で共有しづらい

## 2. スコープ

### 含むもの

1. **フォームリンクの一元管理**: Google フォームを「アンケートの一種」として登録し、既存のアンケート一覧に並べて表示する
2. **回答のアプリ内閲覧・集計**: フォームの「回答先スプレッドシート」を Edge Function 経由で読み取り、既存の結果画面と同じ形式（質問ごと / 回答者ごと）で表示する
3. 既存アンケートと同じ管理操作（締め切り・削除・回答共有・送信先指定）

### 含まないもの（将来拡張）

- Google フォームの作成・編集（Forms API / OAuth が必要）
- アプリのアンケートを Google フォームとして書き出す
- 回答者と会員情報の突き合わせ（未回答者の自動抽出）
- 新着回答の Push 通知 / Apps Script Webhook
- 団体間共有（`sharedOrganizations`）の Google フォームへの適用

## 3. 前提・事前準備

### 3.1 インフラ側（一度だけ）

| 項目 | 内容 |
|---|---|
| サービスアカウント | 既存の `GOOGLE_SERVICE_ACCOUNT_JSON`（Drive 連携と共用）をそのまま使う |
| Google Cloud API | サービスアカウントが属する GCP プロジェクトで **Google Sheets API を有効化** する（Drive API は有効化済み） |
| OAuth スコープ | 既存トークン取得処理は `https://www.googleapis.com/auth/drive` スコープ。Sheets API はこのスコープを受け付けるためコード変更不要 |
| DB マイグレーション | 不要（アンケートと同様 KV に保存） |

### 3.2 団体側（フォームごと）

1. Google フォームの「回答」タブ → 「スプレッドシートにリンク」で回答先スプレッドシートを作る
2. そのスプレッドシートをサービスアカウントのメールアドレスに **閲覧者** として共有する
   - 団体の Drive 連携で設定済みの共有ドライブ内に作った場合は、共有操作は不要
3. アプリの「アンケート」→「作成」→「Google フォームを登録」で、フォーム URL とスプレッドシート URL を入力する

サービスアカウントのメールアドレスは登録画面に表示し、コピーボタンを付ける（Drive 連携画面と同じ UI）。

## 4. 用語

| 用語 | 意味 |
|---|---|
| アプリ内アンケート | 既存の `survey_type: 'general' \| 'schedule'` のアンケート |
| Google フォーム型アンケート | 本仕様で追加する `survey_type: 'google_form'` のアンケート |
| 回答シート | Google フォームの回答先スプレッドシート内の「フォームの回答 1」シート |
| 列設定 | 回答シートの各列（質問）を結果画面でどう扱うかの設定 |

## 5. ユーザーフロー

### 5.1 登録（作成者）

1. アンケート一覧の「作成」ボタンを押す
2. 作成画面上部のタブで「アプリで作成」「Google フォームを登録」を選ぶ（既定は「アプリで作成」）
3. 「Google フォームを登録」を選ぶと登録フォームが表示される
4. 必須項目を入力して「登録」を押す
5. サーバーがスプレッドシートへのアクセスを検証し、成功すれば一覧に追加される。失敗時は理由（共有されていない等）を表示し、登録は保存しない

### 5.2 回答（メンバー）

1. 一覧カードの「フォームを開く」で Google フォームが新しいタブで開く
2. 回答後、カードの「回答済みにする」を押すと、自分のカードが「回答済み」表示に変わる（自己申告。回答シートとは照合しない）

### 5.3 閲覧・集計（作成者・回答共有先）

1. 一覧カードの回答一覧アイコンを押す
2. サーバーが回答シートを読み取り（60 秒キャッシュ）、結果画面に表示する
3. 「質問ごと」「回答者ごと」を切り替えて閲覧する
4. 「更新」で最新を再取得、「スプレッドシートで開く」で Google 側を開く

### 5.4 管理（作成者）

- 締め切り: アプリ上の表示を「受付終了」にする。**Google フォーム側の受付は止まらない** ため、ボタン押下時に確認ダイアログで案内する
- 削除: 一覧から消す。Google 側のフォーム・スプレッドシートは削除しない
- 設定変更: タイトル・説明・URL・締切日・列設定を変更できる
- 回答共有: 既存の回答共有モーダルをそのまま使う

## 6. 画面仕様

### 6.1 アンケート一覧カード

既存カードに以下を追加・変更する（`survey_type === 'google_form'` のとき）。

| 要素 | 仕様 |
|---|---|
| バッジ | タイトル横に「Google フォーム」バッジ（紫系。`is_shared` の「〜から共有」と同じ位置） |
| 回答数 | `gf_response_count` を表示。未同期は「未取得」。横に「最終更新 ○分前」を小さく表示 |
| 締切日 | `deadline` があれば「締切 9/20」を表示。当日を過ぎたらグレー表示（自動で受付終了にはしない） |
| 回答ボタン | 「回答する」の代わりに「フォームを開く」（外部リンクアイコン、`target="_blank" rel="noopener"`） |
| 回答済み | `has_responded`（自己申告）が true なら「回答済み」表示。false なら「フォームを開く」の横に「回答済みにする」の小さなリンク |
| リンクコピー | 既存の「回答リンクをコピー」ボタンはフォーム URL をコピーする |
| 回答一覧 | 既存と同じ表示条件（作成者 or `result_viewers`） |
| 締め切り / 削除 | 既存と同じ |

受付終了（`is_active === false`）のときは「フォームを開く」を非表示にする。

### 6.2 登録・編集フォーム

作成画面のタブ「Google フォームを登録」で表示する。編集は一覧カードの設定アイコン（作成者のみ）から同じフォームを開く。

| 項目 | 必須 | 仕様 |
|---|---|---|
| タイトル | ○ | 100 文字以内 |
| 説明 | | 任意。カードと結果画面に表示 |
| フォーム URL | ○ | `forms.gle/...`、`docs.google.com/forms/d/e/.../viewform`、`docs.google.com/forms/d/.../edit` を受け付ける。`/edit` は `/viewform` に置換して保存 |
| 回答スプレッドシート URL | ○ | `docs.google.com/spreadsheets/d/{id}/...` を受け付ける。`#gid=` があればそのシートを使う |
| 締切日 | | 日付のみ。表示用 |
| 送信先 | ○ | 既存と同じ（全員 / メンバー指定） |
| 列設定 | | 登録後（検証成功後）のみ表示。ヘッダー行から取得した列ごとに「自動 / 記述式 / 単一選択 / 複数選択 / 非表示」を選ぶ |

フォーム下部に案内ブロックを置く:

- 「回答スプレッドシートを次のアドレスに閲覧者として共有してください」＋サービスアカウントのメール＋コピーボタン
- スプレッドシートの作り方（フォーム → 回答 → スプレッドシートにリンク）

サーバー検証エラー時の表示文言:

| 状況 | 文言 |
|---|---|
| SA 未設定 | Google サービスアカウントが設定されていません。管理者に連絡してください |
| Sheets 403 / 404 | 回答スプレッドシートにアクセスできません。`{SA メール}` に閲覧者として共有されているか確認してください |
| URL 形式不正 | Google フォーム / スプレッドシートの URL 形式が正しくありません |
| ヘッダー行なし | 回答シートにヘッダー行が見つかりません。フォームと連携したスプレッドシートを指定してください |

### 6.3 結果画面

既存の結果画面（`view === 'results'`）を分岐し、Google フォーム型は新コンポーネント `GoogleFormResults` を描画する。

ヘッダー部:

- 「N 件の回答」（既存と同じ位置）
- 「最終取得 12:34」
- ボタン: 「更新」「スプレッドシートで開く」「フォームを開く」「回答共有」（作成者のみ、既存）

本文:

- 表示モード切替「質問ごと / 回答者ごと」（既存と同じ UI）
- **質問ごと**: 列設定で決まった型に従って表示
  - 記述式: 回答を全件列挙（既存の記述式表示と同じ）
  - 単一選択: 選択肢ごとの件数・割合の横棒（既存の単一選択表示と同じ）
  - 複数選択: 値を `", "` で分割して集計した横棒
  - 非表示: 表示しない
- **回答者ごと**: 1 行 1 回答のカード。先頭にタイムスタンプ、続けて各列の「質問: 回答」。アプリ内アンケートの回答者ごと表示に合わせるが、回答者名・アバターは無い（メールアドレス列があればそれを見出しに使う）

読み込み中はスケルトンではなく既存のスピナー。取得失敗時は 6.2 と同じ文言で赤いバナーを出し、前回取得分があればそれを表示し続ける。

### 6.4 ホーム画面の「未回答アンケート」カード

既存カードは通知（`type: 'survey'`）を元に描画している。Google フォーム型も登録時に同じ通知を送信先へ送る。カード上のボタンは「フォームを開く」とし、「回答済みにする」を押した時点で該当通知を既読化する（`onSurveyResponded` と同じ経路）。

## 7. データ構造

### 7.1 アンケートオブジェクト（KV `surveys:{organizationId}` の要素）

既存フィールドに加え、`survey_type: 'google_form'` のとき以下を持つ。

```ts
interface GoogleFormSurveyFields {
  survey_type: 'google_form';
  sections: [];                       // 既存 UI の互換のため空配列
  google_form: {
    form_url: string;                 // 正規化済みの回答用 URL
    spreadsheet_id: string;
    sheet_id: number | null;          // gid。null なら自動選択
    sheet_title: string;              // 検証時に確定したシート名
    spreadsheet_url: string;          // 表示用（入力値そのまま）
    headers: string[];                // 検証時に取得したヘッダー行（列順）
    column_settings: {
      [headerTitle: string]: {
        type: 'auto' | 'text' | 'single' | 'multiple' | 'hidden';
      };
    };
  };
  deadline?: string;                  // 'YYYY-MM-DD'
  gf_response_count?: number;         // 最終同期時の回答数
  gf_last_synced_at?: string;         // ISO
  self_responded?: string[];          // 「回答済みにする」を押した user_id
  allow_app_response: false;          // 常に false
  public_token: undefined;            // 公開回答リンクは発行しない
}
```

列設定のキーはヘッダー文字列にする。フォーム側で質問の順序が変わっても設定が追従するため。同名列が複数ある場合は 2 つ目以降に ` (2)` を付けたキーで扱う。

### 7.2 回答キャッシュ（KV `gf_responses:{surveyId}`）

```ts
interface GoogleFormResponseCache {
  fetched_at: string;     // ISO
  headers: string[];
  rows: string[][];       // ヘッダーを除いた行。各行は headers と同じ長さに右詰め補完
}
```

- サーバー側 TTL 60 秒。`force=1` で無視
- 削除時にアンケート本体と一緒に消す
- KV の 1 値サイズを抑えるため、行数上限 5,000 行。超える場合は末尾（新しい順に 5,000 件）を保持し、レスポンスに `truncated: true` を含める

## 8. API 仕様（Edge Function）

すべて `Authorization: Bearer {accessToken}` 必須。認証・団体所属チェックは既存アンケート API と同じ。

### 8.1 登録 `POST /surveys/:organizationId/google-form`

リクエスト:

```json
{
  "title": "新歓 参加申込",
  "description": "任意",
  "formUrl": "https://forms.gle/xxxx",
  "spreadsheetUrl": "https://docs.google.com/spreadsheets/d/1AbC.../edit#gid=0",
  "deadline": "2026-09-30",
  "targetType": "all",
  "targetMembers": []
}
```

処理:

1. URL を解析（9.1）。不正なら 400
2. Sheets API `spreadsheets.get`（`fields=properties.title,sheets.properties`）でアクセス検証。失敗なら 403 / 404 をそのまま 400 に変換し、SA メールを含むメッセージを返す
3. シートを選択（9.2）
4. `values.get` で 1 行目を取得してヘッダーとする。空なら 400
5. アンケートオブジェクトを作成して `surveys:{organizationId}` の先頭に追加
6. 既存アンケートと同様に送信先へ通知を作成

レスポンス: `{ success: true, survey }`

### 8.2 設定変更 `PUT /surveys/:organizationId/:surveyId/google-form`

- 作成者のみ（403）
- 8.1 と同じボディに `columnSettings` を加えたもの。URL が変わった場合のみ再検証し、`headers` を更新。キャッシュを削除
- レスポンス: `{ success: true, survey }`

### 8.3 回答取得 `GET /surveys/:organizationId/:surveyId/google-form/responses?force=0|1`

- 作成者 or `result_viewers` のみ（403。既存 `/responses` と同じ判定）
- キャッシュが 60 秒以内なら返す。それ以外は Sheets API `values.get`（範囲 = シート名全体、`valueRenderOption=FORMATTED_VALUE`）で全行取得し、キャッシュとアンケートの `gf_response_count` / `gf_last_synced_at` を更新

レスポンス:

```json
{
  "success": true,
  "headers": ["タイムスタンプ", "メールアドレス", "学年", "参加希望日"],
  "rows": [["2026/09/10 12:34:56", "a@example.com", "1年", "9/20, 9/21"]],
  "column_settings": { "参加希望日": { "type": "multiple" } },
  "fetched_at": "2026-09-13T03:00:00.000Z",
  "cached": true,
  "truncated": false
}
```

### 8.4 件数同期 `POST /surveys/:organizationId/:surveyId/google-form/sync`

- 団体メンバーなら誰でも可（件数のみ）
- `values.get` で行数を数えて `gf_response_count` / `gf_last_synced_at` を更新。回答本体はキャッシュしない
- レスポンス: `{ success: true, response_count, synced_at }`

### 8.5 回答済み自己申告 `POST /surveys/:organizationId/:surveyId/google-form/mark-responded`

- 団体メンバー。`self_responded` に user_id を追加（重複不可）
- レスポンス: `{ success: true }`

### 8.6 既存 API の変更

| API | 変更 |
|---|---|
| `GET /surveys/:organizationId` | `google_form` 型は `response_count = gf_response_count ?? 0`、`has_responded = self_responded.includes(user.id)`。Sheets API は呼ばない |
| `POST .../respond` | `google_form` 型なら 400「Google フォームにはアプリ内から回答できません」 |
| `POST .../share-link` | `google_form` 型なら `{ url: google_form.form_url }` を返す |
| `DELETE .../:surveyId` | `gf_responses:{surveyId}` も削除 |
| `PATCH .../close` / `PUT .../viewers` | 変更なし |
| `GET /public-survey/:token` | `google_form` 型は `public_token` を持たないため到達しない |

### 8.7 エラーコード

| 状況 | HTTP | error |
|---|---|---|
| SA 未設定 | 500 | Google サービスアカウントが Edge Function に設定されていません |
| URL 不正 | 400 | Google フォーム / スプレッドシートの URL 形式が正しくありません |
| シート未共有 | 400 | 回答スプレッドシートにアクセスできません。{email} に閲覧者として共有してください |
| ヘッダーなし | 400 | 回答シートにヘッダー行が見つかりません |
| Sheets API 429 | 503 | Google API の利用制限に達しました。しばらくしてから再度お試しください |
| 権限なし | 403 | 既存文言 |

## 9. Google API 連携の詳細

### 9.1 URL 解析

```ts
// フォーム
/forms\.gle\/([A-Za-z0-9_-]+)/                              → そのまま保存
/docs\.google\.com\/forms\/d\/e\/([A-Za-z0-9_-]+)\/viewform/  → そのまま保存
/docs\.google\.com\/forms\/d\/([A-Za-z0-9_-]+)\/(edit|viewform)/ → `/edit` を `/viewform` に置換
// スプレッドシート
/docs\.google\.com\/spreadsheets\/d\/([A-Za-z0-9_-]+)/       → spreadsheet_id
/[#&?]gid=(\d+)/                                            → sheet_id（任意）
```

クエリ文字列（`?usp=sharing` 等）は保存前に除去する。

### 9.2 シート選択

1. `sheet_id` が指定されていればその `sheetId` を持つシート
2. なければタイトルが「フォームの回答」または「Form Responses」で始まる最初のシート
3. それもなければ先頭シート

選択したシート名を `sheet_title` に保存し、以降の `values.get` の範囲に使う（`'シート名'` をシングルクォートで囲み URL エンコード）。

### 9.3 Sheets API 呼び出し

既存の `getGoogleAccessToken()` を使い、`https://sheets.googleapis.com/v4/...` を呼ぶ `sheetsFetch(path)` ヘルパーを `driveFetch` の隣に追加する。

- タイムアウト 15 秒（`AbortController`）
- 429 / 5xx は 1 回だけ 1 秒後に再試行

### 9.4 行の整形

- 1 行目をヘッダー、2 行目以降を回答とする
- 全セルが空の行は除外
- 各行を `headers.length` に合わせて末尾を `''` で補完（Sheets API は末尾の空セルを省略するため）
- 列 A（タイムスタンプ）は文字列のまま返し、表示側で `new Date()` は使わない（ロケール依存のため）

### 9.5 列型の自動判定（フロント側、`type: 'auto'` のとき）

非空の値を対象に、上から順に判定する。

1. ヘッダーが「タイムスタンプ」または「Timestamp」→ 回答者ごと表示のみ
2. 非空が 3 件未満 → 記述式
3. 値の 30% 以上に `", "` を含み、分割後の異なり数が分割前より少ない → 複数選択
4. 異なり数 ≤ 15 かつ 異なり数 / 件数 ≤ 0.6 → 単一選択
5. それ以外 → 記述式

判定結果は結果画面の各質問見出しの横に「自動: 単一選択」と表示し、作成者はそこから列設定に直接飛べる。

### 9.6 レート制限

Sheets API は 1 プロジェクトあたり 300 リクエスト / 分。60 秒キャッシュと件数同期の手動化で十分収まる。一覧表示では Sheets API を呼ばない。

## 10. 権限マトリクス

| 操作 | 作成者 | 回答共有先 | 一般メンバー |
|---|---|---|---|
| 登録 | ○（全メンバー） | ○ | ○ |
| 設定変更 | ○ | × | × |
| 回答閲覧・集計 | ○ | ○ | × |
| 件数同期 | ○ | ○ | ○ |
| フォームを開く / 回答済みにする | ○ | ○ | ○ |
| 締め切り・削除・回答共有 | ○ | × | × |

既存アンケートと同じく役割（admin 等）による制限は設けない。

## 11. セキュリティ・個人情報

- 回答シートには外部回答者の氏名・メールアドレスが含まれうる。閲覧は作成者と回答共有先に限定し、サーバー側で必ず判定する（フロントの表示制御に頼らない）
- フォーム URL / スプレッドシート URL はサーバーで正規表現検証し、`docs.google.com` / `forms.gle` 以外のホストは拒否する（フィッシングリンク混入防止）
- 外部リンクは `rel="noopener noreferrer"` を付ける
- キャッシュに個人情報が載るため、削除時にキャッシュも確実に消す
- サービスアカウントの鍵は既存どおり Edge Function の環境変数のみ。フロントには `client_email` だけ渡す

## 12. 実装タスク

### 12.1 Edge Function（`supabase/functions/make-server-04680042/index.ts`）

1. `parseGoogleFormUrl` / `parseSpreadsheetUrl` / `sheetsFetch` / `selectResponseSheet` / `readSheetRows` ヘルパーを Drive ヘルパー群の隣に追加
2. 8.1〜8.5 の 5 ルートを既存アンケートルートの直後に追加
3. 8.6 の既存ルート変更

### 12.2 フロントエンド

| ファイル | 変更 |
|---|---|
| `src/components/Survey.tsx` | `Survey` 型に 7.1 のフィールド追加。作成画面にタブ追加。一覧カードの分岐（6.1）。結果画面の分岐（6.3）。設定アイコン追加 |
| `src/components/GoogleFormRegisterForm.tsx`（新規） | 登録・編集フォーム（6.2）。SA メール表示は `drive-settings` GET の `serviceAccountEmail` を使う |
| `src/components/GoogleFormResults.tsx`（新規） | 結果画面（6.3）と列型自動判定（9.5） |
| `src/components/Dashboard.tsx` | ホームの未回答カードで `google_form` 型のボタンを「フォームを開く」に（6.4） |

### 12.3 設定・運用

- GCP で Sheets API を有効化（Drive 連携と同じプロジェクト）
- Edge Function デプロイ: `npx supabase functions deploy make-server-04680042 --project-ref kbqsdmladecqxgejlriq --no-verify-jwt`
- デプロイ前に `git fetch origin` で `index.ts` が `origin/main` より古くないことを確認する

### 12.4 実装順

1. Edge: ヘルパー + 登録 + 回答取得（手動 curl で検証）
2. Front: 登録フォーム + 一覧カード
3. Front: 結果画面
4. Edge/Front: 件数同期・自己申告・ホームカード
5. 既存ルートの分岐（respond / share-link / delete）

## 13. 受け入れ条件

- [ ] 共有済みスプレッドシートの URL で登録でき、一覧に「Google フォーム」バッジ付きで表示される
- [ ] 未共有のスプレッドシートで登録すると、SA メールを含むエラーが出て登録されない
- [ ] `forms.gle` / `viewform` / `edit` の 3 形式のフォーム URL がすべて登録でき、`edit` は `viewform` に正規化される
- [ ] 「フォームを開く」で新しいタブにフォームが開く
- [ ] 「回答済みにする」で自分のカードだけ「回答済み」になり、他メンバーには影響しない
- [ ] 作成者と回答共有先だけが結果画面を開ける。一般メンバーの直接 API 呼び出しは 403
- [ ] 結果画面で単一選択・複数選択（`", "` 区切り）・記述式がそれぞれ集計される
- [ ] 列設定で「非表示」にした列が結果画面に出ない
- [ ] 60 秒以内の再表示は Sheets API を呼ばず（`cached: true`）、「更新」で強制取得できる
- [ ] 締め切り時に「Google フォーム側は閉じない」旨の確認が出る
- [ ] 削除後に `gf_responses:{surveyId}` が KV に残らない
- [ ] アプリ内アンケートの既存動作（作成・回答・集計・公開リンク・締め切り）に変化がない
- [ ] iOS Safari / Android Chrome の PWA で登録〜集計まで操作できる

## 14. 将来拡張の候補

- 回答のメールアドレスと会員情報の突き合わせ（未回答者一覧、出席簿への反映）
- 定期同期と新着回答の Push 通知、または Apps Script からの Webhook
- Forms API 連携によるフォーム作成・質問型の自動取得（列型の自動判定が不要になる）
- 団体間共有への対応
