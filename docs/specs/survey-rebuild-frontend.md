# アンケート再構築 — フロントエンド構成と契約

- 作成日: 2026-09-13
- 対象: `src/components/survey/*`、`src/components/Survey.tsx`、`src/components/SurveyResponse.tsx`、`src/components/Dashboard.tsx`（統合点）、`src/components/Notifications.tsx`、`src/App.tsx`
- 前提文書: `docs/specs/survey-rebuild-api.md`（API）、`docs/specs/survey-rebuild-ux.md`（UX 最終仕様）、共有スキーマ `src/components/survey/schema.ts`、共通 UI `src/components/survey/ui.tsx`、API クライアント `src/components/survey/api.ts`、集計 `aggregate.ts`、出力 `export.ts`

## 0. 絶対規則（実装者全員）

1. **クラスは収録済みのみ**。`node scripts/check-tailwind-classes.mjs src/components/survey` が OK になるまで完成としない。太字・サイズ・色（amber 等）・絶対位置・`.5` 系余白は inline style。`ui.tsx` の部品を優先して使う。
2. **戻るボタンは modalHistory 委譲**。全画面ビュー/シート/ダイアログは `useBackButtonClose` か `useAnimatedModal`（`ui.tsx` の BottomSheet / CenterDialog / FullScreenView + `useBackButtonClose`）を使う。`history.pushState` / `history.back()` を survey 配下で呼ばない。Dashboard から渡る `onBack` は **一覧ビューのヘッダーだけ** が呼ぶ。
3. **スクロールは window ではない**（Dashboard のオーバーレイがスクローラ）。`window.scrollTo` 禁止。一覧のスクロール位置復元は `useScrollMemory(viewKey)`。全画面ビュー内は `FullScreenView` の body がスクローラ。
4. **入力欄は 16px、タップターゲット 44px**。`ui.tsx` の TextInput/TextArea/SelectInput/Button を使えば満たす。
5. **通知は `toast()`（ui.tsx）**、確認は `ConfirmDialog`（既存）。`alert/confirm/prompt` は使わない。
6. **API 呼び出しは `api.ts` のみ**。fetch を直接書かない。エラーは `ApiError`（`message`, `status`, `fieldErrors`）。
7. **型**: `schema.ts` の型を使う。`any` は原則禁止（外部 JSON の境界のみ）。
8. **ファイルは自分の担当のみ編集**。共有ファイル（schema/ui/api/aggregate/export）に変更が必要なら報告に書く（統合担当が反映する）。
9. React のフック依存配列で「後で宣言する const」を参照しない（TDZ でホワイトアウトした前例あり）。`npm run build` が通ることと、`node scripts/typecheck-tdz.mjs`（tsconfig は scratchpad から一時コピー）で TDZ エラーが無いことを確認。

## 1. ファイル構成と担当

| ファイル | 役割 | 担当 |
|---|---|---|
| `src/components/Survey.tsx` | `export { Survey } from './survey/SurveyApp';` の 1 行（Dashboard の import パス維持） | app |
| `survey/SurveyApp.tsx` | ルート。一覧・ナビゲーション state・キャッシュ・appRefresh・initialSurveyId・共有/閲覧者/削除などのシート・ToastHost | app |
| `survey/SurveyList.tsx` | 一覧カード・フィルタ・空状態 | app |
| `survey/SurveyBuilder.tsx` | 全画面ビルダー（シェル、自動保存、セクション、アイテム一覧、並べ替え、追加、公開導線、プレビュー切替） | builder |
| `survey/builder/ItemEditor.tsx` | 1 アイテムの編集 UI（全タイプ）。選択肢/グリッド/目盛/評価/日付/時刻/ファイル/検証/分岐/ブロック | builder-item |
| `survey/builder/TypePickerSheet.tsx` | 設問タイプ選択シート | builder-item |
| `survey/builder/SettingsSheet.tsx` | フォーム設定シート（受付/締切/回答方法/表示先/閲覧者/匿名/通知/確認文…） | builder-sheets |
| `survey/builder/PublishSheet.tsx` | 公開シート（検証結果、送信先確認、公開＋リンクコピー） | builder-sheets |
| `survey/builder/ShareSheet.tsx` | 共有シート（リンクコピー、Google フォームは外部 URL、QR は無し） | builder-sheets |
| `survey/builder/ViewersDialog.tsx` | 結果閲覧者の選択（自団体＋接続団体メンバー、検索） | builder-sheets |
| `survey/QuestionInput.tsx` | 回答側の全タイプ入力 UI（回答・公開・プレビューで共用） | respond |
| `survey/RespondFlow.tsx` | 回答エンジン（セクション/分岐/進捗/検証/エラーへスクロール/途中保存/送信） | respond |
| `survey/SurveyRespond.tsx` | アプリ内回答の全画面ラッパー（取得・回答済み・編集・完了画面） | respond |
| `src/components/SurveyResponse.tsx` | 公開回答ページ（書き換え。props `{ token, onExit }` は維持） | respond |
| `survey/SurveyResults.tsx` | 結果画面シェル（取得・モード切替・フィルタ・出力・Google 同期・新着バナー・回答削除） | results |
| `survey/results/Charts.tsx` | BarList / Histogram / GridHeatmap / TextAnswers / FileList / DailyTrend | results-charts |
| `survey/results/RespondentView.tsx` | 回答者ごと（前後ナビ） | results-charts |
| `survey/results/TableView.tsx` | 表形式（固定列・横スクロール・セルタップ全文） | results-charts |
| `survey/GoogleFormRegister.tsx` | Google フォーム登録/編集フロー（URL → 取り込み結果 → 列/設問マッピング → 設定 → 登録） | google |
| `src/components/Dashboard.tsx` 等 | ホームカード・バッジ・通知リンク・role 受け渡し・Notifications アイコン・App のガード | integration |
| `src/__harness__/survey.tsx`, `harness-survey.html` | 検証ハーネス（Fake API・シード・公開ページモード）。**コミットしない** | harness |

## 2. SurveyApp（ルート）契約

```ts
export interface SurveyProps {
  organizationName: string;
  organizationId: string;
  currentUserId: string;
  currentUserName: string;
  currentUserRole?: 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager';
  onBack: () => void;                                   // 一覧ヘッダーのみ
  onSurveyResponded?: (surveyId: string) => void;       // 回答送信成功時
  onSurveyClosed?: (surveyId: string) => void;          // 締切成功時
  initialSurveyId?: string | null;                      // 通知ディープリンク
  initialSurveyView?: 'respond' | 'results' | null;     // 省略時: 回答可能なら respond、閲覧権限あれば results
  onInitialSurveyHandled?: () => void;                  // 消費したら必ず呼ぶ（見つからなくても）
  organizationMembers?: { id: string; name: string }[];
  crossOrgMemberGroups?: { organizationName: string; members: { id: string; name: string }[] }[];
}
```

- view: `'list' | 'builder' | 'respond' | 'results' | 'google'`。`useBackButtonClose(view === 'builder', closeBuilder)` のようにビューごとに独立した boolean で登録する（1 本にまとめない）。
- 一覧はキャッシュ即描画: `getCached<ListResult>(surveyListUrl(orgId))?.data` → `listSurveys` → `writeCache`。楽観更新（削除/締切/公開）は `updateCachedData`。`window 'appRefresh'` で再取得。
- ルート要素: `<div ref={scrollMemoryRef} key={`survey-${view}`} className="space-y-4 animate-view-enter" style={{ padding: '0 16px 32px', maxWidth: 720, margin: '0 auto' }}>`。一覧の上部に `ToastHost`。
- 一覧ヘッダー: 白カード。戻る（`onBack`）、タイトル「アンケート」、団体名、右に「＋ 作成」（プルダウン: 新規作成 / Google フォームを登録 / テンプレート）。
- 作成: `createSurvey(orgId, { title: '' })` → 返った draft で builder を開く（1 タップで下書き）。
- カードタップのスマートアクション（UX 仕様に従う）: 未回答→respond、作成者/閲覧者→results、下書き→builder、Google フォーム未回答→外部で開く。
- initialSurveyId: 一覧取得後に処理。`initialSurveyView` の既定は上記。処理後 `onInitialSurveyHandled()`。

## 3. Builder 契約

```ts
export interface SurveyBuilderProps {
  organizationId: string;
  organizationName: string;
  currentUserId: string;
  survey: Survey;                          // 開いた時点の全体（schema 付き）
  members: { id: string; name: string }[];
  crossOrgMemberGroups: { organizationName: string; members: { id: string; name: string }[] }[];
  onClose: (latest: Survey) => void;       // 戻る（保存済み状態で閉じる。未保存があれば flush）
  onPublished: (survey: Survey) => void;   // 公開完了
  onSaved?: (survey: Survey) => void;      // 自動保存成功時（一覧の楽観更新用）
  onDeleted?: (surveyId: string) => void;
}
```
- 自動保存: `updateSurvey` を 2.5 秒デバウンス。`visibilitychange(hidden)` / `pagehide` / unmount で `keepalive` flush。ヘッダーに保存状態（保存済み / 保存中… / 未保存 / 保存に失敗 → 再試行）。
- 設問アイテムは `ItemEditor` に委譲。展開中アイテムは 1 つ（フォーカスモード）。
- 並べ替え: 上へ/下へボタン必須。ドラッグは任意（native touch）。
- 公開: `PublishSheet` → `publishSurvey` → `onPublished`。公開中の破壊的編集（回答あり設問の削除/種類変更）は ConfirmDialog。
- プレビュー: `RespondFlow` を `mode='preview'` で全画面表示（分岐経路の表示付き）。

```ts
export interface ItemEditorProps {
  item: SurveyItem;
  questionNumber: number | null;           // ブロックは null
  expanded: boolean;
  sections: { id: string; title: string }[]; // 分岐先の選択肢
  hasResponses: boolean;                   // 回答ありの公開中フォーム（破壊的変更の確認に使う）
  organizationId: string; surveyId: string; // 画像アップロード用
  onChange: (item: SurveyItem) => void;
  onExpand: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
  onMove: (dir: -1 | 1) => void;
  canMoveUp: boolean; canMoveDown: boolean;
}
export interface TypePickerSheetProps { open: boolean; onClose: () => void; onPick: (type: ItemType) => void; recent: ItemType[] }
export interface SettingsSheetProps { open: boolean; onClose: () => void; survey: Survey; settings: SurveySettings; onChange: (s: SurveySettings) => void; members: {id:string;name:string}[]; crossOrgMemberGroups: {organizationName:string;members:{id:string;name:string}[]}[]; onOpenViewers: () => void }
export interface PublishSheetProps { open: boolean; onClose: () => void; survey: Survey; issues: { itemId?: string; message: string }[]; publishing: boolean; onPublish: () => Promise<void>; onJumpToIssue: (itemId?: string) => void }
export interface ShareSheetProps { open: boolean; onClose: () => void; survey: Survey; organizationId: string }
export interface ViewersDialogProps { open: boolean; onClose: () => void; selected: string[]; onSave: (ids: string[]) => Promise<void>; members: {id:string;name:string}[]; crossOrgMemberGroups: {organizationName:string;members:{id:string;name:string}[]}[]; currentUserId: string }
```

## 4. 回答契約

```ts
export interface QuestionInputProps {
  item: SurveyItem;
  questionNumber: number | null;
  value: AnswerValue | undefined;
  onChange: (v: AnswerValue | undefined) => void;
  error?: string | null;
  disabled?: boolean;
  mode: 'app' | 'public' | 'preview';
  uploadFile?: (file: File) => Promise<FileAnswer>;   // file 設問
}
export interface RespondFlowProps {
  schema: SurveySchema;
  settings: Pick<SurveySettings, 'show_progress' | 'shuffle_questions' | 'confirmation_message'>;
  mode: 'app' | 'public' | 'preview';
  initialAnswers?: Answers;
  draftKey?: string;                       // sessionStorage への途中保存キー（省略で保存しない）
  respondent?: { name: string; email: string; askName: boolean; askEmail: boolean; onChange: (v: { name: string; email: string }) => void };
  submitting: boolean;
  submitLabel?: string;                    // 既定 '送信' / 編集時 '回答を更新'
  onSubmit: (answers: Answers) => Promise<void>;
  uploadFile?: (itemId: string, file: File) => Promise<FileAnswer>;
  onSectionChange?: (info: { index: number; total: number; path: string[] }) => void;  // プレビューの経路表示
  fieldErrors?: Record<string, string>;    // サーバー検証エラー
}
```
- セクション: `visibleSectionPath` で経路計算。1 セクション = 1 ページ。「次へ / 戻る / 送信」。進捗バー（`show_progress`）。
- 検証: 現在セクションの `validateAnswers`。エラー時は最初のエラー設問へスクロール（body 内 `scrollIntoView`）。
- シャッフル: `shuffle_questions` / `item.shuffle_options` は回答者ごとに固定シード（`draftKey` or sessionStorage の乱数）で並べ替える。
- ファイル: `uploadFile` を呼び `FileAnswer[]` を value に。
- 途中保存: `draftKey` があれば answers を sessionStorage に保存・復元。送信成功で削除。

`SurveyRespond`（アプリ内）props: `{ organizationId, surveyId, currentUserId, currentUserName, onClose: () => void, onSubmitted: (surveyId: string) => void }`。`getSurvey` → `getMyResponse`（編集可能なら初期値）→ `submitResponse` / `updateMyResponse`。完了画面（確認メッセージ、「集計を見る」は権限があるとき、「閉じる」）。回答済み・締切・対象外の状態表示。

`SurveyResponse`（公開）props: `{ token: string; onExit?: () => void }`。`getPublicSurvey` → 名前/メール欄（`viewer.loggedIn` なら不要）→ `submitPublicResponse`（`getDeviceKey()`）→ `saveStoredPublicResponse`。再訪時に stored があれば「回答を編集」導線（`getPublicResponse`→`updatePublicResponse`）。`show_summary_to_respondents` なら「集計を見る」。ページ骨格は既存（`min-h-screen` グラデ背景 + `max-w-2xl mx-auto px-4 py-8`）。`onExit` は `'/'` へ。

## 5. 結果画面契約

```ts
export interface SurveyResultsProps {
  organizationId: string;        // 呼び出しユーザーの団体（他団体閲覧時も自団体 ID）
  survey: Survey;
  currentUserId: string;
  canEdit: boolean;
  onBack: () => void;
  onEdit?: () => void;           // ビルダーへ
  onShare?: () => void;
  onViewers?: () => void;
  onClosedChange?: (survey: Survey) => void;
}
```
- 取得: `listAllResponses(orgId, survey.id, survey.source_type === 'google_form')`。Google 型は同期バー（最終同期・「同期」ボタン・スプレッドシート/フォームを開く・警告）。
- モード: `summary`（質問ごと）| `individual`（回答者ごと）| `table`。
- フィルタ: `ResponseFilter[]`（AND）。チャートの要素タップで追加、上部にチップ表示（× で解除、「すべて解除」）。該当 m/n 件。
- 検索: `searchResponses`。
- 出力: CSV / Excel（`export.ts`）。「絞り込み結果のみ」トグル。
- 新着: 30 秒ポーリング（`listResponses(limit 1)` の `total` 比較）→ バナー「新しい回答が n 件あります [反映]」。自動では差し替えない。
- 回答削除（can_edit）: ConfirmDialog → `deleteResponse`。
- 匿名: `survey.settings.anonymous_results` かつ !canEdit のとき名前を出さない（サーバーも隠す）。

Charts の props（`results/Charts.tsx`）:
```ts
export interface BarListProps { counts: ChoiceCount[]; total: number; onSelect?: (label: string) => void; selected?: string | null; ghost?: ChoiceCount[] /* フィルタ前の全体 */ }
export interface HistogramProps { distribution: { value: number; count: number }[]; average: number | null; median?: number | null; minLabel?: string; maxLabel?: string; onSelect?: (value: number) => void; selected?: number | null; icon?: 'star' | 'heart' | 'thumb' | null }
export interface GridHeatmapProps { rows: GridRow[]; columns: GridColumn[]; grid: Record<string, Record<string, number>>; total: number; onSelect?: (rowId: string, columnLabel: string) => void; selected?: string | null /* `${rowId}::${col}` */ }
export interface TextAnswersProps { texts: string[]; total: number }
export interface FileListProps { files: (FileAnswer & { respondent: string })[] }
export interface DailyTrendProps { data: { date: string; count: number }[] }
```

## 6. Google フォーム登録契約

```ts
export interface GoogleFormRegisterProps {
  organizationId: string;
  currentUserId: string;
  existing?: Survey | null;                // 編集モード（リンク/マッピング変更）
  members: { id: string; name: string }[];
  crossOrgMemberGroups: { organizationName: string; members: { id: string; name: string }[] }[];
  onClose: () => void;
  onDone: (survey: Survey, sync?: SyncResult) => void;
}
```
- ステップ: (1) URL 入力（フォーム URL 必須、スプレッドシート URL 任意）＋ SA メール案内（`getGoogleConfig`、コピー） → (2) `previewGoogleForm` の結果: 取得方法バッジ（Forms API / シート推定）、警告、設問一覧（タイプバッジ、推定は「自動」表示、タップで種類/非表示/選択肢を上書き → `columnOverrides`、再プレビュー） → (3) タイトル・説明・送信先・閲覧者・通知 → (4) 登録 `registerGoogleForm` → `onDone`。
- エラーは `Banner tone=error` に `<pre>` 風（whitespace-pre-wrap）で SA メール入りの文言を表示。

## 7. Dashboard 統合（integration 担当）

1. `Survey` に `currentUserRole={currentUserRole}` と `initialSurveyView={initialSurveyView}` を渡す。`initialSurveyView` state を追加。
2. `handleNotificationNavigation`: `survey:<id>` → `initialSurveyView='respond'`; `survey-results:<id>` → `'results'`; bare `survey` → 一覧。
3. ホームのサマリーグリッド（未処理タスク/支出伺いの後）に「未回答アンケート」カード（`getSurveySummary` を `[organizationId, activeTab]` で取得、0 件なら非表示）。タップで `setActiveTabState('more'); setMoreSubView('survey')`（1 件なら `initialSurveyId` + `'respond'`）。
4. `moreMenuItems` の survey `badge` と `moreBadgeCount` に未回答数を加算。
5. `Notifications.tsx`: `type` union に `'survey_response'`、`getIcon` で `survey`/`survey_response` → `ClipboardList`。
6. `App.tsx`: `onAuthStateChange` の `SIGNED_IN` で `currentScreen` が `surveyResponse`/`scheduleResponse` のときは画面遷移しない。`SurveyResponse` の `onExit` は `window.location.href = '/'`。

## 8. 検証ハーネス（harness 担当。コミットしない）

- `harness-survey.html`（ルート直下）: `<script type="module" src="/src/__harness__/survey.tsx">` と CSS 読み込みは `main.tsx` と同順。
- `src/__harness__/survey.tsx`:
  - `window.fetch` を差し替え、`API_BASE` 宛ての呼び出しを **Fake API**（`docs/specs/survey-rebuild-api.md` の契約をメモリ上で実装。シード: 全タイプを含む native アンケート（回答 12 件、うち公開 3 件）、Google フォーム型（同期済み回答 20 件、warnings 1 件）、下書き 1 件、締切済み 1 件）に流す。他は素通し。
  - `createClient().auth.getSession` をスタブ（固定ユーザー `u-me`、名前「テスト太郎」）。
  - Dashboard と同じラッパ（`fixed inset-0 z-40 bg-gray-50 overflow-y-auto` + safe-area padding）で `SurveyApp` をマウント。URL `?public=<token>` なら `SurveyResponse` を、`?theme=kira8bit|win98` なら `data-theme` を付ける。
  - `window.onerror` / unhandledrejection を画面右下に赤帯で表示。
- 使い方: `npx vite --port 5199` → `http://localhost:5199/harness-survey.html`。プレビューでスクリーンショットを撮って確認する。

## 9. 完了条件（各担当共通）

- `npm run build` 成功、`node scripts/check-tailwind-classes.mjs src/components/survey src/components/SurveyResponse.tsx` OK、`node scripts/check-survey-schema-sync.mjs` OK。
- ハーネスで担当画面が描画・操作できる（スクリーンショットを報告に添付する場所を書く）。
- 契約（props / API）からの逸脱があれば報告に明記。
