# アンケート再構築 — UX 最終仕様

- 作成日: 2026-09-14
- 3 案（速度重視 / 洞察重視 / 一貫性重視）を 2 名の審査で採点し、最高得点の案を土台に他案の優れた点を統合したもの。審査で実現不可能・有害と判定された要素は除去済み。
- 関連: `docs/specs/survey-rebuild-api.md`（API 契約）、`docs/specs/survey-rebuild-frontend.md`（コンポーネント契約。props/API はこちらが優先、見た目と挙動は本書が優先）

---

# アンケート再構築 UX 最終仕様

- 対象: `src/components/survey/*`（`SurveyApp` / `SurveyList` / `SurveyBuilder` / `RespondFlow` / `SurveyResults` / `GoogleFormRegister`）、`src/components/SurveyResponse.tsx`、`Dashboard.tsx` 統合点
- 併読: `docs/specs/survey-rebuild-api.md`（API）、`docs/specs/survey-rebuild-frontend.md`（ファイル分担と props 契約）、`src/components/survey/schema.ts`（型）、`ui.tsx`（部品）
- 本書の位置づけ: 実装者が **UX を一切発明しなくてよい** 粒度。文言はここに書かれた文字列をそのまま使う。迷ったら本書が優先。

---

## 0. 全体

### 0.1 到達目標（設計判断の優先順位）

| 役 | 目標 | 実現手段（本書の該当） |
|---|---|---|
| 役員 | 5 問を **3 分以内・30 タップ以内** で公開 | §2.1 1 タップでビルダー / §2.3 「＋ 設問」は前回タイプで即追加 / §2.6 Enter 連投・一括ペースト / §2.11 「公開してリンクをコピー」1 ボタン |
| メンバー | 5 問に **30 秒以内** で回答 | §1.1 ホームカードから回答直行 / §3.2 44px 行タップ / §3.4 キーボード中もインライン「次へ」 |
| 役員 | 結果を **10 秒** で把握、**1 タップ** で深掘り | §4.3 質問ごとバーが初期表示 / §4.2 バー・セル・列タップでクロス集計 |

迷ったときの優先順位は **(1) 入力を失わない > (2) タップ数 > (3) 情報量**。

### 0.2 ビュー構成と履歴

```
Dashboard  … fixed inset-0 z-40 bg-gray-50 overflow-y-auto（= 唯一の背景スクローラ）
└ SurveyApp  <div ref={useScrollMemory(view)} key={`survey-${view}`}
              className="space-y-4 animate-view-enter"
              style={{ padding: '0 16px 32px', maxWidth: 720, margin: '0 auto' }}>
   ├ view='list'     一覧（非 fixed。背景スクローラに乗る）          … 履歴登録なし
   ├ view='results'  集計（非 fixed。同じくカードビュー）             … useBackButtonClose(view==='results', ()=>setView('list'))
   ├ view='builder'  ビルダー（FullScreenView 3 段）                 … useBackButtonClose(view==='builder', closeBuilder)
   ├ view='respond'  回答（FullScreenView 3 段）                     … useBackButtonClose(view==='respond', closeRespond)
   └ view='google'   Google 登録（FullScreenView 3 段）              … useBackButtonClose(view==='google', closeGoogle)
   シート = BottomSheet / CenterDialog（useAnimatedModal）、破壊操作 = ConfirmDialog
   <ToastHost />（SurveyApp のルート直下に 1 つだけ。既定 bottom=84）
```

- **ハードウェア戻るでは確認ダイアログを出さない。** どのビューも「戻る＝閉じる」。閉じても失われないよう、ビルダーは自動保存（§2.13）、回答は sessionStorage 退避（§3.7）で担保する。`useBackButtonClose` の `onClose` で ConfirmDialog を開く実装は禁止（マーカーは pop 済みのため、キャンセル後の次の戻るで Survey ごと閉じる）。
- `onBack()`（= Dashboard の `history.back()`）を呼ぶのは **一覧ヘッダーの戻るボタンだけ**。
- 結果ビューが非 fixed でもスクロールできることは確認済み（modalHistory のスクロール判定は overflow を position より先に見るため、Dashboard の `fixed + overflow-y-auto` オーバーレイがスクローラとして許可される）。

### 0.3 部品の使い分け（`ui.tsx` 対応表）

| 用途 | 使う部品 |
|---|---|
| 画面の主カード / 白カード | `<Card>`（`bg-white rounded-2xl shadow-lg p-4 sm:p-6`） |
| 一覧アイテム | `<div className="border border-gray-200 rounded-xl p-4 hover:bg-gray-50 transition-colors">`（`bg-white` は付けない。親が白カード） |
| ボタン | `<Button variant="primary｜secondary｜subtle｜ghost｜danger｜dangerSubtle" size="sm｜md｜lg">` |
| アイコンのみ | `<IconButton label="…">`（label は必須。ツールチップ兼 aria-label） |
| 状態表示 | `<Badge tone="…">` |
| フィルタ・選択ピル | `<Chip selected>` |
| ON/OFF | `<Toggle label hint>` |
| 入力 | `<TextInput> <TextArea> <SelectInput> <InlineInput> <Field label hint error>` |
| モード切替 | `<Segmented options value onChange>` |
| 進捗 | `<ProgressBar value>` |
| 読み込み / 空 / 帯 | `<Spinner> <EmptyState> <Banner tone>` |
| 全画面 3 段 | `<FullScreenView header={<ViewHeader …/>} footer={…}>` |
| シート | `<BottomSheet open onClose title footer>` / 中央 `<CenterDialog>` |
| 通知 | `toast('…', { tone, actionLabel, onAction })` |
| 確認 | `<ConfirmDialog isOpen title message confirmText cancelText onConfirm onCancel>` |
| 日時 | `formatDateJa` / `formatDateTimeJa` / `relativeTimeJa` / `deadlineLabel` |
| 外部リンク | `openExternal(url)` |

ui.tsx に無い見た目は原則足さない。足す場合はこの表と同じ粒度で `ui.tsx` に追加してから使う（グラフ部品は `results/Charts.tsx`）。

### 0.4 状態バッジ語彙（表示順もこの順）

| 条件 | 文言 | tone / アイコン |
|---|---|---|
| `status==='draft'` | 下書き | gray / `Pencil w-3 h-3` |
| 自分が未回答（受付中・対象） | 未回答 | red / `AlertCircle` |
| `deadlineLabel().urgent` | あと{n}時間 / 本日締切 | amber / `Clock` |
| 受付中 | 受付中 | green / `CircleDot` |
| `is_effectively_closed` | 受付終了 | gray / `Lock` |
| `source_type==='google_form'` | Google フォーム | purple / `FileSpreadsheet` |
| `is_foreign` | {団体名}から共有 | purple / `Share2` |
| 自分が回答済み | 回答済み | blue / `Check` |
| `settings.anonymous_results` | 匿名 | gray / `EyeOff` |

一覧カードでは **最大 3 個**まで（上から優先）。結果画面ヘッダーでは状態・Google・匿名のみ。

### 0.5 権限（表示の出し分け）

| 操作 | 作成者/管理者 `can_edit` | 結果閲覧者 `can_view_results` | 送信先メンバー | 対象外 |
|---|---|---|---|---|
| 一覧に出る | ○（下書き含む） | ○ | ○（draft 以外） | × |
| 回答する | ○（対象なら） | ○（対象なら） | ○ | × |
| 結果を見る | ○ | ○ | 「回答者に集計を公開」ON かつ回答済みで質問ごとのみ | × |
| 編集 / 設定 / 締切 / 再開 / 複製 / 削除 / 閲覧者変更 / リマインド / 回答削除 | ○ | × | × | × |
| リンクをコピー | ○ | ○ | ○（公開リンク ON のとき） | × |
| Google 同期 | ○ | ○ | × | × |

### 0.6 集計が依存するデータ規約（UI 側の約束）

- 回答は `answers[itemId]`。**選択系の値は「選択肢ラベル」そのもの**（Google フォームと同じ）。`id` は分岐・並べ替え・編集のためだけに使う。
- 選択肢に無い文字列は「その他（自由記述）」として `summarizeQuestion` が `other: true` の行で返す。結果画面はこれを **バーの末尾**にまとめ、見出しを「その他・選択肢にない回答」とする。
- **公開後に選択肢のラベルを変えると、それまでの回答は旧ラベルのまま残る。** ビルダーは回答が 1 件以上あるフォームでラベルを編集したとき、その行の下に 1 回だけ注意を出す（§2.6）。結果側では旧ラベルが「その他・選択肢にない回答」に現れるので、意味は失われない。
- 匿名フォームはサーバーが `respondent_name` を落として返す。UI 側で隠すだけの実装にしない（CSV・表からも自動的に消える）。

### 0.7 共通文言

トースト（`toast()`。`tone` 省略＝黒、成功は `tone:'success'`、失敗は `tone:'error'`）:

| 場面 | 文言 |
|---|---|
| 保存 | 保存しました |
| リンクコピー | リンクをコピーしました |
| 公開 | 公開しました |
| 公開＋コピー | 公開してリンクをコピーしました |
| 締切 | 締め切りました |
| 再開 | 受付を再開しました |
| 削除 | 削除しました |
| 複製 | 複製しました（下書き） |
| 設問削除 | 設問を削除しました（`actionLabel:'元に戻す'`） |
| 選択肢一括追加 | {n} 件の選択肢を追加しました（`actionLabel:'元に戻す'`） |
| テンプレ適用 | テンプレートを適用しました（`actionLabel:'元に戻す'`） |
| 回答送信 | 回答を送信しました |
| 回答更新 | 回答を更新しました |
| 回答済みにした | 回答済みにしました |
| 同期成功 | 同期しました（新着 {n} 件） |
| 同期で変化なし | 最新の状態です |
| 出力完了 | ファイルを書き出しました |
| リマインド | 未回答の {n} 人に通知しました |
| 閲覧者更新 | 閲覧者を更新しました |
| オフライン保存待ち | オフラインです。接続後に自動で保存します |
| 汎用失敗 | 通信できませんでした。しばらくしてからお試しください |

ConfirmDialog は `cancelText` を「キャンセル」で固定、`confirmText` は動詞（「削除する」「締め切る」「送る」）。

---

## 1. ホームカード / 一覧

### 1.1 ホーム「未回答アンケート」カード

Dashboard のサマリーグリッド（`grid grid-cols-2 gap-3`）内、支出伺いカードの直後。データは `getSurveySummary(orgId)` → `{ unansweredCount, items[] }`。`useEffect([organizationId, activeTab])` で取得し、`unansweredCount === 0` なら **カードごと非表示**。

```
┌──────────────────────┐ ┌──────────────────────┐
│ 📋 未回答アンケート    │ │ 👛 支出伺い           │
│ 2                    │ │ 1                    │
│ 締切 9/20「合宿の出欠」 │ │                      │
└──────────────────────┘ └──────────────────────┘
```

- マークアップは既存サマリーカードと**完全に同じ**にする（テーマが筐体を変えてしまうため `<button>` / `role="button"` にしない）:
  `<div onClick={…} className="bg-white rounded-xl p-4 shadow-sm cursor-pointer">` >
  `<div className="flex items-center gap-2 mb-1"><ClipboardList className="w-4 h-4 text-red-600" /><span className="text-xs text-gray-500">未回答アンケート</span></div>` >
  `<p className="text-2xl text-red-600" style={{ fontWeight: 700 }}>{unansweredCount}</p>` >
  3 行目 `<p className="text-xs text-gray-500 truncate">`。
- 3 行目の文言: 直近締切があれば「締切 {M/D}「{title}」」、無ければ「タップして回答」。
- タップ: `setActiveTabState('more'); setMoreSubView('survey')`。`unansweredCount === 1` のときは `initialSurveyId = items[0].id` / `initialSurveyView = 'respond'` を併せて渡し、**一覧を経由せず回答画面へ直行**（ホームから 2 タップで回答開始）。
- 「その他」タブのバッジとアンケート行のバッジに `unansweredCount` を加算。

### 1.2 一覧

```
┌──────────────────────────────────────────┐
│ ← ダッシュボードに戻る                      │
│ ┌──┐ アンケート              [⟳] [＋ 作成] │
│ │📋│ 学友会執行部                          │
│ └──┘                                      │
│ ────────────────────────────────────────  │
│ 既存の Google フォームを登録  →            │  ← text-sm の導線（作成権限者のみ）
└──────────────────────────────────────────┘
 (未回答 2)(受付中 4)(下書き 1)(終了 12)(すべて 19)   ← 横スクロールチップ
┌──────────────────────────────────────────┐
│ 合宿の出欠確認         [未回答][あと3時間]   │
│ 9/20 の合宿に参加できるか教えてください      │
│ 田中 太郎 · 締切 9/20 23:59 · 回答 12/34    │
│ ┌────────────────────────────┐ ┌────┐    │
│ │          回答する            │ │ ⋯  │    │
│ └────────────────────────────┘ └────┘    │
├──────────────────────────────────────────┤
│ 新歓アンケート     [Google フォーム][受付中] │
│ 佐藤 · 最終同期 12:34 · 回答 42            │
│ ┌──────────────────┐ ┌────────┐ ┌────┐  │
│ │  フォームを開く ↗  │ │ 集計    │ │ ⋯  │  │
│ └──────────────────┘ └────────┘ └────┘  │
├──────────────────────────────────────────┤
│ 無題のアンケート                [下書き]    │
│ 設問 3 · 9/13 14:20 編集                   │
│ ┌────────────────────────────┐ ┌────┐    │
│ │        編集を続ける          │ │ ⋯  │    │
│ └────────────────────────────┘ └────┘    │
└──────────────────────────────────────────┘
```

**ヘッダーカード**（`<Card>`）
- 戻る: `<button className="flex items-center gap-2 text-gray-600 hover:text-gray-900 mb-4 transition-colors text-sm">` + `ArrowLeft w-4 h-4` +「ダッシュボードに戻る」→ `onBack()`。
- タイル `w-10 h-10 bg-blue-50 rounded-lg flex items-center justify-center border border-blue-200` + `ClipboardList w-5 h-5 text-blue-500`、`<h2 className="text-gray-900" style={{fontSize:18,fontWeight:700}}>アンケート</h2>`、`<p className="text-gray-500 text-xs">{organizationName}</p>`。
- 右: `<IconButton label="更新">`（`RefreshCw w-5 h-5`、取得中 `animate-spin`）と `<Button variant="primary" icon={<Plus className="w-4 h-4"/>}>作成</Button>`。**更新ボタンは必須**（このオーバーレイが Dashboard のヘッダーと引き下げ更新を覆うため、ここが唯一の更新手段）。
- 「作成」は **中間シートを挟まず即ビルダー**（§2.1）。Google 登録はヘッダーカード下部のテキスト導線「既存の Google フォームを登録 →」（`text-sm text-blue-600`、`FileSpreadsheet w-4 h-4`）。

**フィルタチップ**
`<div className="flex gap-2 overflow-x-auto" style={{ paddingBottom: 4 }}>` に `<Chip>`。並び: 未回答 / 受付中 / 下書き（自分の下書きが 1 件以上のときだけ）/ 終了 / すべて。件数を「未回答 2」のように文字列連結。
- 初期選択: `initialFilter` があればそれ、無ければ `unansweredCount > 0 ? '未回答' : '受付中'`。最後の選択は `localStorage['kw-survey-filter:<orgId>']` に記憶（try/catch）。

**並び順**: 未回答（締切が近い順、締切なしは後）→ 下書き（更新が新しい順）→ 受付中（締切が近い順）→ 終了（締切/更新が新しい順）。

### 1.3 カード

- 1 行目: タイトル `<h3 className="text-gray-900 truncate" style={{fontWeight:600}}>`（空なら `text-gray-400`「無題のアンケート」）＋ 右にバッジ群 `flex flex-wrap gap-1 flex-shrink-0`。
- 2 行目: 説明 `text-gray-500 text-sm line-clamp-2`（無ければ省略）。
- 3 行目メタ `<div className="text-xs text-gray-500 mt-2 flex flex-wrap gap-3">`（`gap-x-3` は使わない）:
  - native: 「{作成者名}」「締切 {M/D HH:mm}」「回答 {n}/{対象数}」
  - 対象数は「送信先＝全員」なら団体人数、指定メンバーならその人数。**公開リンク回答が混ざるフォームでは分母を出さず「回答 {n}」**とする。
  - 下書き: 「設問 {n} · {M/D HH:mm} 編集」
  - Google: 「{作成者名}」「最終同期 {HH:mm}」（未同期は「未同期」、`last_sync_error` があれば `text-red-600`「同期エラー」）「回答 {n}」
- 4 行目アクション `flex items-center gap-2 mt-3`: 主ボタン（`flex-1`）＋ 任意の副ボタン ＋ `<IconButton label="操作">`（`MoreHorizontal`）。**カード本体はタップ不可**（誤爆防止。押せる場所を明示する）。

| 条件 | 主ボタン | 副ボタン | 遷移 |
|---|---|---|---|
| draft（can_edit） | 編集を続ける（secondary, `Pencil`） | — | builder |
| 受付中・未回答・アプリ内回答可 | 回答する（primary, `Edit3`） | 結果が見られるなら `<IconButton label="結果を見る">`（`BarChart3`） | respond |
| 受付中・回答済み・編集可 | 回答を編集（secondary） | 同上 | respond（編集） |
| 受付中・回答済み・編集不可 | 結果を見る（subtle）／権限が無ければボタン無しでバッジのみ | — | results |
| Google・受付中 | フォームを開く ↗（primary, `ExternalLink`） | 集計（subtle, `BarChart3`）／未回答なら「回答済みにする」（§1.4） | 外部 |
| 受付終了・閲覧権限あり | 結果を見る（subtle, `BarChart3`） | — | results |
| 受付終了・権限なし | 表示のみ `<span className="text-xs text-gray-500">受付は終了しました</span>` | — | — |
| can_edit かつ受付中かつ回答済み | 結果を見る（subtle） | 編集（secondary, `Pencil`） | results / builder |

`⋯` → `<BottomSheet title={タイトル}>`。行は `<button className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-gray-50" style={{minHeight:44}}>` ＋ 左アイコン `w-5 h-5 text-gray-500`。権限で出し分け:

回答する / 回答を編集 / 結果を見る / プレビュー / 編集 / 設定 / 回答リンクをコピー / リンクを共有（`navigator.share` があるときだけ）/ 未回答者にリマインド / 締め切る / 受付を再開 / 結果の閲覧者 / 複製 / （Google）今すぐ同期・スプレッドシートを開く ↗・フォームを開く ↗・列と設問の設定 / 削除（`text-red-600`）

確認文言:

| 操作 | title | message | confirmText |
|---|---|---|---|
| 締め切る | アンケートを締め切りますか？ | 「{title}」への新しい回答を受け付けなくなります。集まった回答と閲覧設定はそのまま残り、あとから再開できます。 | 締め切る |
| 受付を再開（締切日時が過去） | 受付を再開しますか？ | 締切日時（{M/D HH:mm}）を過ぎています。締切を解除して受付を再開します。 | 締切を解除して再開 |
| 削除（native） | アンケートを削除しますか？ | 「{title}」と {n} 件の回答をすべて削除します。この操作は取り消せません。 | 削除する |
| 削除（Google） | 登録を削除しますか？ | 「{title}」のアプリ上の登録と取り込み済みの回答を削除します。Google フォームとスプレッドシートは削除されません。 | 削除する |
| リマインド | リマインドを送りますか？ | 未回答の {n} 人に「回答のお願い」を通知します（24 時間に 1 回まで）。 | 送る |

- 削除・締切・再開は楽観更新（`updateCachedData`）→ 失敗でロールバック＋`toast('通信できませんでした。しばらくしてからお試しください', {tone:'error'})`。
- 複製は `duplicateSurvey` → `toast('複製しました（下書き）')` → そのままビルダーを開く。
- リマインドは `remindNonRespondents`。429 のときは `nextAllowedAt` を使って `toast('リマインドは 24 時間に 1 回までです（次回 {M/D HH:mm} 以降）', {tone:'error'})`。

### 1.4 Google フォームの「回答済みにする」

自己申告の導線。Google 型は回答有無をアプリ側で判定できないため:
1. 「フォームを開く ↗」で `openExternal()`（`/edit` は `/viewform` に変換）。
2. アプリに戻った最初の `visibilitychange → visible` で、そのカードの直下に 1 回だけ `<Banner tone="info">`「Google フォームで回答しましたか？」＋ `<Button size="sm" variant="subtle">回答済みにする</Button>`。表示済みフラグは `sessionStorage['kw-gf-asked:<id>']`。
3. 押すと `has_responded` を楽観更新 → バッジ「回答済み」＋ `toast('回答済みにしました')`＋ `onSurveyResponded(id)`。
4. メール列が対応付いている Google フォーム（§5.4）は自動で回答済みになるため、このバナーは出さない。

### 1.5 状態

| 状態 | 表示 |
|---|---|
| 初回（キャッシュあり） | 即描画。ヘッダーの `RefreshCw` を回すだけ（スピナーを出さない） |
| 初回（キャッシュなし） | ヘッダーカードは出したまま、下に `<Spinner />` |
| 空・すべて | `<EmptyState icon={<ClipboardList className="w-16 h-16" />} title="アンケートはまだありません" text="「＋ 作成」でアプリ内アンケートを作るか、既存の Google フォームを登録して集計できます" action={<Button variant="primary">最初のアンケートを作成</Button>} />` |
| 空・未回答 | title「未回答のアンケートはありません」/ text「回答をありがとうございます」 |
| 空・受付中 | title「受付中のアンケートはありません」/ action「アンケートを作成」（作成権限者のみ） |
| 空・下書き / 終了 | 「下書きはありません」/「終了したアンケートはありません」 |
| 取得失敗 | 一覧の上に `<Banner tone="error" action={<Button size="sm" variant="secondary">再試行</Button>}>一覧を更新できませんでした。表示中の内容は前回取得時のものです。</Banner>`。キャッシュがあれば一覧は消さない |
| オフライン | `<Banner tone="warning">オフラインです。前回取得した一覧を表示しています。</Banner>` |

---

## 2. ビルダー

### 2.1 骨格

```
┌──────────────────────────────────────────┐
│ ‹ 戻る   合宿の出欠確認    [👁][⚙][ 公開 ] │  ← ViewHeader（subtitle = 保存状態）
│          保存済み                          │
├──────────────────────────────────────────┤
│ ┌────────────────────────────────────────┐│
│ │ 合宿の出欠確認_                          ││ ← タイトル（InlineInput, 18px/700）
│ │ 説明を追加（任意）                        ││
│ └────────────────────────────────────────┘│
│ ┌────────────────────────────────────────┐│
│ │ ラジオボタン ▾          必須 (●)   ⋮    ││ ← 展開中カード（左に青の縦線）
│ │ 参加しますか？_                          ││
│ │  ○ [参加する              ] ✕           ││
│ │  ○ [不参加                ] ✕           ││
│ │  ○ [選択肢を追加          ]             ││ ← 末尾に常時 1 本の空行
│ │  ＋「その他」を追加 ・ 定型から選ぶ        ││
│ │ ────────────────────────────────────   ││
│ │ [⧉][🗑]            [↑][↓] [＋ この下に] ││
│ └────────────────────────────────────────┘│
│ ┌────────────────────────────────────────┐│
│ │ Q2 · 段落 · 任意                  [↑][↓]││ ← 折りたたみ（要約 2 行）
│ │ 連絡事項があれば                          ││
│ └────────────────────────────────────────┘│
│ ─────── セクション 2 / 2「宿泊について」 ⋮ ──│
│ ┌ Q3 · チェックボックス · 必須 ───────────┐│
│ └────────────────────────────────────────┘│
│ [ ＋ 設問を追加 ]                          │ ← 破線。キーボード中でも押せる
├──────────────────────────────────────────┤
│ [ ＋ 設問 ][▾]  [ セクション ]  [ テンプレ ]│ ← フッター（キーボード中は非表示）
└──────────────────────────────────────────┘
```

- 一覧「＋ 作成」→ `createSurvey(orgId, { title: '' })` の**完了を待ってから**ビルダーを開く（押下中はボタンを `loading`）。ローカル仮 ID は作らない。
- **未編集の下書きは残さない**: ビルダーを閉じるとき、タイトル・説明・設問がすべて初期値のまま（= 一度も変更イベントが起きていない）なら `deleteSurvey` を投げて一覧に追加しない（トーストも出さない）。一覧に「無題のアンケート」が溜まるのを防ぐ。
- `ViewHeader`: `onBack`＝閉じる、`title`＝フォームタイトル（空なら「無題のアンケート」）、`subtitle`＝保存状態、`right`＝`[IconButton(Eye, "プレビュー")] [IconButton(Settings, "設定")] [Button primary size=sm]`。
  - 主ボタン: draft は「公開」、公開中は `<Badge tone="green">受付中</Badge>` をタップ可能にせず、代わりに `<Button size="sm" variant="subtle">共有</Button>`（§6）。
- 本文: `max-w-2xl mx-auto` 相当は `style={{ maxWidth: 720, margin: '0 auto' }}`、`px-4 py-4 space-y-3`。
- フッター（`flex gap-2 px-4 py-3`）:
  - 追加グループ `<div className="flex flex-1 gap-1">` の中に **兄弟の 2 ボタン**（ネスト禁止）:
    `<Button variant="primary" className="flex-1" icon={<Plus className="w-4 h-4"/>}>設問</Button>` と `<Button variant="primary" aria-label="設問のタイプを選ぶ" style={{ width: 44, padding: 0 }}><ChevronDown className="w-4 h-4"/></Button>`
  - 「設問」= **前回使ったタイプで即追加**（初回は `single`）。`▾` = タイプシート（§2.4）。
  - `<Button icon={<SeparatorHorizontal className="w-4 h-4"/>}>セクション</Button>`、設問 0 のときだけ `<Button icon={<LayoutTemplate className="w-4 h-4"/>}>テンプレ</Button>`。
- 本文末尾の破線追加ボタン: `<button className="w-full border-2 border-dashed border-gray-300 rounded-xl py-3 text-gray-500 hover:border-blue-500 transition-colors">` +「＋ 設問を追加」。キーボード表示でフッターが消えている間の追加導線。

**保存状態（`ViewHeader` の subtitle、`text-xs`）**

| 状態 | 文言 | 見せ方 |
|---|---|---|
| 保存済み | 保存済み | `Check w-3 h-3` 色 `#16a34a` |
| 保存中 | 保存中… | `Loader2 w-3 h-3 animate-spin` |
| 未保存（デバウンス待ち） | 未保存 | `text-gray-500` |
| オフライン | オフライン・接続後に保存します | `CloudOff w-3 h-3` 色 `#b45309` |
| 失敗 | 保存に失敗・タップで再試行 | `AlertCircle` 色 `#dc2626`、subtitle 全体を `<button>` にする |

### 2.2 タイトルカード

`<Card>` 内。
- タイトル: `<InlineInput placeholder="無題のアンケート" maxLength={100} enterKeyHint="next" style={{ fontSize: 18, fontWeight: 700 }} />`。新規作成直後は `autoFocus`（キーボードが即出る＝1 タップ節約）。Enter で説明へ。
- 説明: 空のときは `<button className="text-sm text-gray-400 text-left">説明を追加（任意）</button>`。タップで `<TextArea rows={2} placeholder="回答者に表示される説明（任意）" maxLength={1000}>` に置換（`onInput` で `scrollHeight` 自動伸長）。

### 2.3 設問カード

- **展開は同時に 1 つ**（フォーカスモード）。別のカードをタップすると入れ替わる。**外側タップでは折りたたまない**（編集中の誤クローズ防止）。新規追加した設問は自動展開＋質問文に `autoFocus`。
- 折りたたみ: `<div className="bg-white rounded-xl shadow-sm p-3">` の中を
  - 行 1: `<button className="w-full text-left min-w-0">`（展開トリガー。中にボタンを入れない）＋ 右に兄弟の `<IconButton label="上へ移動">` `<IconButton label="下へ移動">`。並べ方は `<div className="flex items-center gap-2">`。
  - ボタン内 1 段目 `text-xs text-gray-500`「Q{n} · {タイプ名} · {必須|任意}」（ブロックは番号なしで「タイトルと説明」等）。
  - 2 段目 `text-sm text-gray-900 truncate`（空なら `text-red-500`「質問文が未入力」）。
  - 3 段目（選択系のみ）`text-xs text-gray-400 truncate`「参加する / 不参加 / その他」。
  - 分岐・検証・シャッフルが設定されていれば 1 段目の右に `GitBranch` / `ShieldCheck` / `Shuffle` の `w-3 h-3 text-gray-400`。
- 展開: `<div className="bg-white rounded-xl shadow-md p-4" style={{ borderLeft: '4px solid var(--color-blue-500)' }}>`
  1. 行 1: タイプ選択 `<button className="inline-flex items-center gap-2 px-3 py-2 bg-gray-100 rounded-lg text-sm" style={{minHeight:44}}>` = アイコン＋`ITEM_TYPE_META[type].label`＋`ChevronDown w-4 h-4`。右に `必須` ラベル＋`<Toggle>`、末尾に `<IconButton label="この設問の操作">`（`MoreVertical`）。
  2. 行 2: `<TextInput placeholder="質問を入力" maxLength={300} enterKeyHint="next">`（Enter → 最初の選択肢 or 次の入力へ）。
  3. 行 3（`⋮`→「説明を追加」のとき）: `<TextArea rows={1} placeholder="説明（任意）">`。
  4. 行 4: タイプ別エディタ（§2.5）。
  5. フッター `flex items-center justify-between gap-2` + `style={{ paddingTop: 12, borderTop: '1px solid var(--color-gray-100)', marginTop: 12 }}`（`pt-3` は無いので inline）:
     左 `<IconButton label="複製">Copy` `<IconButton label="削除" tone="red">Trash2`、右 `<IconButton label="上へ移動">` `<IconButton label="下へ移動">` `<Button size="sm" variant="ghost">＋ この下に追加</Button>`（前回タイプで即追加）。
- `⋮` シート項目: 説明を追加 / 説明を削除 / 入力を検証する（対象タイプのみ）/ 選択肢をシャッフル（Toggle）/ 選択数の制限（multiple）/ 回答に応じてセクションを移動（single・dropdown）/ 各行で回答を必須にする（grid）/ 列ごとに 1 回だけ（grid_single）/ 定型の選択肢を挿入（選択系）/ 複製 / 削除。
- **削除**: 回答 0 件（または draft）→ 即削除＋`toast('設問を削除しました', { actionLabel:'元に戻す', onAction })`（5 秒、同じ位置に戻す）。回答 1 件以上 → ConfirmDialog title「設問を削除しますか？」message「この設問への {n} 件の回答は集計に表示されなくなります（回答データ自体は残ります）。」confirm「削除する」。

### 2.4 タイプ選択シート

```
┌──────────────────────────────────────────┐
│ 設問のタイプ                            ✕ │
│ 最近使った                                │
│ (ラジオボタン)(段落)(チェックボックス)      │
│ 回答をもらう                              │
│ ┌──────┐┌──────┐┌──────┐                │
│ │ 記述式 ││ 段落  ││ラジオ  │                │
│ └──────┘└──────┘└──────┘                │
│ ┌──────┐┌──────┐┌──────┐                │
│ │チェック││プルダウン││均等目盛│                │
│ └──────┘└──────┘└──────┘                │
│ ┌──────┐┌──────┐┌──────┐                │
│ │ 評価  ││グリッド││チェックG│                │
│ └──────┘└──────┘└──────┘                │
│ ┌──────┐┌──────┐┌──────┐                │
│ │ 日付  ││ 時刻  ││ファイル│                │
│ └──────┘└──────┘└──────┘                │
│ 見せるだけ                                │
│ ┌──────┐┌──────┐┌──────┐                │
│ │タイトル││ 画像  ││ 動画  │                │
│ └──────┘└──────┘└──────┘                │
└──────────────────────────────────────────┘
```

- グリッドは `grid grid-cols-3 gap-2`。タイル `<button type="button" aria-pressed={current===t} className="flex flex-col items-center justify-center gap-1 p-3 border border-gray-200 rounded-xl text-xs hover:bg-blue-50 transition-colors" style={{ minHeight: 76 }}>` ＝ アイコン `w-5 h-5 text-blue-500` ＋ `ITEM_TYPE_META[t].label`。
- ラベル・アイコンは `ITEM_TYPE_META` をそのまま使う（重複定義しない）。`legacy_schedule` はここに出さない（読み取り専用）。
- 「最近使った」は `localStorage['kw-survey-recent-types']`（最大 3、`<Chip>` 横並び）。
- **タイプ変換規則**（速さの要。既存入力を捨てない）:
  | 変換 | 挙動 |
  |---|---|
  | single ↔ multiple ↔ dropdown | 選択肢をそのまま保持（`allow_other` は dropdown で落ちる） |
  | 選択系 → grid_single / grid_multiple | 選択肢を **列** に転記、行は空 1 行 |
  | grid_single ↔ grid_multiple | 行・列を保持 |
  | linear_scale ↔ rating | 最大値を引き継ぐ（rating は 3〜10 にクランプ） |
  | short_text ↔ long_text | 検証を保持（long_text は文字数のみ） |
  | 上記以外 | 固有設定は破棄 |
  回答が 1 件以上ある公開中フォームで固有設定が失われる変換のときだけ ConfirmDialog title「設問のタイプを変えますか？」message「選択肢と {n} 件の回答の対応が失われ、集計に「選択肢にない回答」として表示されます。」confirm「変更する」。

### 2.5 タイプ別エディタ

| タイプ | 編集 UI | 既定値 |
|---|---|---|
| short_text | ダミー `<div className="bg-gray-50 rounded-lg px-3 py-2 text-sm text-gray-400">短文の回答</div>` | 検証なし |
| long_text | 同「長文の回答」（2 行分の高さ） | 検証なし |
| single / multiple / dropdown | 選択肢エディタ（§2.6） | 選択肢 1＋空行 |
| linear_scale | `[開始 ▾]`（0/1）`〜` `[終了 ▾]`（2〜10）＋ ラベル 2 本（placeholder「1 のラベル（任意）」「5 のラベル（任意）」） | 1〜5 |
| rating | `星の数 [5 ▾]`（3〜10）＋ アイコン `<Segmented>`「★」「♥」「👍」（`Star`/`Heart`/`ThumbsUp`） | 5・star |
| grid_single / grid_multiple | 選択肢エディタを 2 本、見出し `text-xs text-gray-500`「行」「列」（placeholder「行 {n}」「列 {n}」）。`⋮` から「各行で回答を必須にする」「列ごとに 1 回だけ」 | 行 1・列 1 |
| date | `<Chip selected>` 2 つ「年を含む」「時刻を含む」 | 年あり・時刻なし |
| time | `<Segmented>`「時刻」「経過時間」 | 時刻 |
| file | 「許可する種類」`<Chip>` 複数選択（すべて / 画像 / PDF / 文書 / 表計算 / スライド / 動画 / 音声）、「最大ファイル数」`[1 ▾]`（1/3/5/10）、「1 ファイルの上限」`[10MB ▾]`（1/5/10）。注意 `text-xs text-gray-500`「ファイルは団体の保存領域に保管され、結果を見られる人だけがダウンロードできます」 | すべて・1 件・10MB |
| title_block | 「タイトル」`<TextInput style={{fontSize:16,fontWeight:700}}>` ＋「説明」`<TextArea>`（質問文行・必須トグルは非表示） | — |
| image_block | `<Button icon={<ImageIcon/>}>画像を選択</Button>`（`<input type="file" accept="image/*" className="hidden">` → `uploadSurveyMedia`）。アップロード中は `<ProgressBar>`、完了で `<img className="rounded-lg w-full" style={{maxHeight:200, objectFit:'cover'}}>` ＋「代替テキスト」入力 ＋ `<IconButton label="画像を削除">`。失敗 `<Banner tone="error" action={再試行}>画像をアップロードできませんでした</Banner>` | — |
| video_block | 「YouTube の URL」`<TextInput inputMode="url">`。ID を取れたら `https://img.youtube.com/vi/{id}/hqdefault.jpg` をサムネ表示（ビルダーでは `img` のみ）。取れないとき `text-xs text-red-600`「YouTube の URL を入力してください」 | — |

### 2.6 選択肢エディタ

- 行 `<div className="flex items-center gap-2">`（`minHeight:44`）: 記号（single `Circle w-4 h-4 text-gray-400` / multiple `Square` / dropdown `text-sm text-gray-500` の「{n}.」）＋ `<TextInput className="flex-1 min-w-0" placeholder="選択肢 {n}" enterKeyHint="next">` ＋ `<IconButton label="選択肢を削除">`（`X w-4 h-4`。実選択肢が 1 本のときは非表示）。
- **末尾に常時 1 本の空行**（placeholder「選択肢を追加」）。フォーカスまたは入力で実選択肢へ昇格し、新しい空行が下に生える。空ラベルの実選択肢は blur で自動削除（最後の 1 本は残す）。
- キーボード:
  - Enter（`isComposingEvent(e)` が true のときは無視）→ その行の直下に新規行を挿入してフォーカス。
  - 空行で Backspace → その行を削除して前行の末尾にキャレット。
- **複数行ペースト**: `onPaste` で `\n` / `、` / `,` / `/` 区切りが 2 件以上なら分割して一括生成。`toast('{n} 件の選択肢を追加しました', { actionLabel:'元に戻す' })`。確認ダイアログは出さない。
- 下部リンク `flex gap-3 text-sm`:
  - `<button className="text-blue-600">＋「その他」を追加</button>`（single / multiple のみ。追加後は固定行「その他…」＋削除ボタン）
  - `<button className="text-blue-600">定型から選ぶ</button>` → シート「定型の選択肢」: 学年（1年/2年/3年/4年）、学科（学内の並び順）、はい / いいえ、参加 / 不参加 / 未定、とても良い〜とても悪い（5 段階）。選ぶと既存の空行を置き換えて挿入。
- multiple の「選択数の制限」（`⋮` から）: `最小 [ ] 〜 最大 [ ] 個`（`inputMode="numeric"`、空＝制限なし）。最小＞最大は `border-red-500` ＋「最小は最大以下にしてください」。
- **重複ラベル**: 同じラベルが 2 つ以上あると、その行の下に `text-xs text-red-600`「同じ選択肢があります」（公開時エラー）。
- **公開後のラベル変更**: 回答が 1 件以上あるフォームで既存ラベルを編集して blur したとき、その行の下に 1 回だけ `text-xs` 色 `#b45309`「これまでの {n} 件の回答は古い名前のまま集計されます」。

### 2.7 入力の検証（`⋮`→「入力を検証する」）

カード内に `<div className="bg-gray-50 border border-gray-200 rounded-lg p-3 space-y-2">`:
- `検証 [なし ▾]`: なし / 文字数 / 数値 / メールアドレス / URL / 正規表現（`ValidationRule.kind` に対応）。
- 文字数・数値: `[最小][最大]`（`inputMode="numeric"`）。数値は `<Toggle label="整数のみ">`。
- 正規表現: 「パターン」入力 ＋ 「テスト入力」欄（打つと `Check`（`#16a34a`）/ `X`（`#dc2626`）で即判定）。
- 「エラーメッセージ（任意）」 placeholder「例: 学籍番号は 7 桁の数字です」。
- `<button className="text-sm text-red-600">検証を削除</button>`。

### 2.8 セクションと分岐

- セクションが 1 つだけのときは区切りも「このセクションの後」も**表示しない**（Google と同じく 1 ページに見せる）。2 つ目を作った瞬間にセクション 1 のバーが上端に現れる。
- 区切りバー: `<div className="flex items-center gap-2 py-2">` に `<div className="flex-1 border-t border-gray-300" />` `<button className="text-xs text-gray-500">セクション {i} / {n}「{title}」</button>` `<IconButton label="セクションの操作">` `<div className="flex-1 border-t border-gray-300" />`。
- タップで展開 → `<Card>`: 「セクション名」`<TextInput placeholder="セクション {i}">`、「説明（任意）」、「このセクションの後」`<SelectInput>`（次のセクションへ進む / セクション {i}:「{title}」へ移動 / フォームを送信）。最終セクションではこの行を出さない。
- セクション `⋮`: 上へ移動 / 下へ移動 / 複製（中の設問ごと）/ 前のセクションと結合 / 削除。削除は ConfirmDialog title「セクションを削除しますか？」message「中の {n} 個の設問は 1 つ前のセクションに移動します。」confirm「削除する」（設問 0 なら確認なし）。
- 追加（フッター「セクション」）: 展開中の設問の直後、無ければ末尾に挿入。
- 分岐（single / dropdown の `⋮`→「回答に応じてセクションを移動」ON）:
  - 各選択肢行の下に `<SelectInput className="text-sm">`「→ 次のセクションへ進む / → セクション {i}:「{title}」/ → フォームを送信」。
  - カード下に `text-xs text-gray-500`「分岐があるときは、進捗バーは目安の表示になります」。
  - セクションが 1 つしか無いときは `<Banner tone="info" action={<Button size="sm">セクションを追加</Button>}>分岐にはセクションが 2 つ以上必要です</Banner>`。

### 2.9 並べ替え

- **主手段は ↑ / ↓ ボタン**（折りたたみ行の右・展開カードのフッター。両端では `disabled`）。移動後に対象を `scrollIntoView({ block:'nearest' })`（本文スクローラ内）。
- 加点のドラッグ（任意実装）: 折りたたみ行の左に `<span className="flex-shrink-0" style={{ touchAction:'none', userSelect:'none' }}>`＋`GripVertical w-4 h-4 text-gray-400`。長押し 300ms で開始、`touchmove` は native リスナー（`{ passive:false }`）で、移動中カードは `transform: translateY()`、挿入位置に `<div className="rounded-full" style={{ height:4, backgroundColor:'var(--color-blue-500)' }} />`。本文端 40px で自動スクロール。**ハンドル以外に `touchAction` を付けない**。DnD が動かなくても ↑↓ で完結する。

### 2.10 プレビュー（`Eye`）

- `RespondFlow` を `mode='preview'` で `FullScreenView` に描画（`useBackButtonClose` で登録）。
- 本文最上部に `<Banner tone="warning">プレビュー — 回答は送信されません</Banner>`＋右に `<Segmented>`「アプリ内」「公開リンク」（公開リンク表示では名前・メール欄が出る）。
- **分岐テスターを兼ねる**: セクションが変わるたびにバナー下へ `text-xs text-gray-500`「経路: 1 → 3（Q2 の回答による分岐）」（`onSectionChange` の `path` を使う）。
- 「送信」を押すと検証だけ走り、成功時は完了画面のプレビューを表示し `<Button>編集に戻る</Button>`。ビルダーに戻ると展開状態は保持。

### 2.11 公開

**1) 押下時の即時検証**（失敗したら公開シートを開かない）。`<BottomSheet title="公開できません（{n} 件）">` に一覧を出し、各行 `<button className="w-full text-left px-4 py-3 hover:bg-gray-50">` タップでシートを閉じ、該当設問へ `scrollIntoView({ block:'center' })`＋展開＋`border-red-500`。

| 検証 | 文言 |
|---|---|
| タイトル空 | タイトルを入力してください |
| 設問 0 | 設問を 1 つ以上追加してください |
| 質問文空 | Q{n}: 質問文を入力してください |
| 選択肢 0 | Q{n}: 選択肢を 1 つ以上入力してください |
| 選択肢重複 | Q{n}: 同じ選択肢が重複しています |
| グリッド行/列 0 | Q{n}: 行と列をそれぞれ 1 つ以上入力してください |
| 選択数の矛盾 | Q{n}: 最小選択数が最大選択数を超えています |
| 目盛の矛盾 | Q{n}: 最小値が最大値以上です |
| 分岐先が無い | Q{n}: 移動先のセクションがありません |
| セクション遷移先が無い | セクション {i}: 移動先のセクションがありません |
| 動画 URL 不正 | Q{n}: YouTube の URL が正しくありません |
| 締切が過去 | 締切が過去の日時です |
| 保存未完了 | 保存が完了してから公開できます |

警告（公開はできる。`<Banner tone="warning">` で列挙し「このまま公開」ボタンを出す）: 「セクション {i} に設問がありません」「送信先が 0 人です（公開リンクだけで回答を集めます）」。

**2) 公開シート**

```
┌──────────────────────────────────────────┐
│ 公開しますか？                          ✕ │
│ 合宿の出欠確認                            │
│ 設問 5 · セクション 2                     │
│ ───────────────────────────────────────  │
│ 送信先     全員（32 人）           変更 →  │
│ 締切       未設定                 設定 →  │
│ 結果       あなた ＋ 閲覧者 2 人    変更 →  │
│ 回答方法   アプリ内・公開リンク      変更 →  │
│ ───────────────────────────────────────  │
│ 送信先に通知を送る                  (●)   │
│ ┌────────────────────────────────────┐  │
│ │      公開してリンクをコピー          │  │ ← primary
│ └────────────────────────────────────┘  │
│ ┌────────────────────────────────────┐  │
│ │            公開のみ                 │  │ ← secondary
│ └────────────────────────────────────┘  │
└──────────────────────────────────────────┘
```

- 「変更 →」は同じ tick で公開シートを閉じ、設定シート（§7）の該当グループを開く（戻ると公開シートに復帰）。
- 公開リンクが OFF の設定では主ボタンを「公開する」1 本にする。
- 処理中はボタン `loading` ＋「公開しています…」。
- 成功: `publishSurvey` → `onPublished` → ビルダーを閉じて一覧へ。フィルタを「受付中」に切替え、該当カードを `ring-2 ring-blue-500` で 1.5 秒ハイライト。`toast('公開してリンクをコピーしました')` または `toast('公開しました')`。
- クリップボードが使えない環境ではコピーせず、`<BottomSheet title="回答リンク">` にリンクを出す（§6 と同じ内容）。
- 失敗: シート内に `<Banner tone="error" action={再試行}>公開できませんでした</Banner>`。

### 2.12 公開後の編集

- ヘッダーの主ボタンは「共有」、`ViewHeader` の右に `<Badge tone="green">受付中</Badge>`。
- 回答が 1 件以上あるときは本文先頭に `<Banner tone="info">回答が {n} 件あります。変更は保存と同時に反映されます。設問の削除やタイプの変更は集計に影響します。</Banner>`。
- 設定変更も即時反映（自動保存に含める）。
- 終了後の編集も可能（再開前の修正のため）。その場合のバナーは「受付は終了しています。編集しても回答は再開しません。」。

### 2.13 自動保存・オフライン・競合

- 変更から **2.5 秒デバウンス**で `updateSurvey`。`visibilitychange(hidden)` / `pagehide` / アンマウントで `keepalive=true` の即時 flush。サーバー読込完了前は保存しない。
- 失敗時は 2 / 4 / 8 秒のバックオフで 3 回まで再送。その間は「保存に失敗・タップで再試行」。
- オフライン（`navigator.onLine === false` または送信失敗）: 最新 payload を `localStorage['kw-survey-editor:<id>']` に退避し、`online` イベントで再送。成功で `toast('保存しました', {tone:'success'})` ＋ 退避を削除。
- 再開: ビルダーを開いたとき退避が残っていれば `<Banner tone="warning">この端末に未送信の変更があります（{M/D HH:mm}）</Banner>` ＋ `[復元する][破棄]`。
- 競合（サーバーが 409 を返す場合のみ）: `<BottomSheet title="別の端末で更新されています">`「{name} が {HH:mm} に保存しました。どちらの内容を使いますか？」＋ `[サーバーの内容を読み込む]`（この端末の変更は破棄）`[この端末の内容で上書き]`。409 を返さない実装では表示されない（害がない）。
- **戻るは待たない**: 「保存中」「未保存」でも即 flush（keepalive）して閉じる。閉じたあとに失敗しても退避が残るので次回復元できる。

### 2.14 テンプレート（設問 0 のとき）

タイトルカードの下に `<div className="bg-white rounded-xl p-4 shadow-sm">` ＋ `text-sm text-gray-600`「テンプレートから始める」＋ `<Chip>` 横スクロール:

| テンプレ | 中身 |
|---|---|
| 出欠確認 | Q1 ラジオ「参加しますか？」参加する/不参加/未定（必須）、Q2 チェック「参加できる日」（選択肢は空 1 本）、Q3 段落「連絡事項があれば」 |
| 満足度アンケート | Q1 評価★5「全体の満足度」（必須）、Q2 均等目盛 1〜5「また参加したいですか」（両端「思わない」「思う」）、Q3 チェック「良かった点」内容/運営/時間/場所/交流、Q4 段落「改善してほしい点」。匿名 ON |
| 意見・要望 | Q1 プルダウン「カテゴリ」活動/会計/広報/その他、Q2 段落「内容」（必須）。匿名 ON |
| 名簿・連絡先 | Q1 記述式「氏名」（必須）、Q2 記述式「学籍番号」（検証: 数値）、Q3 記述式「メールアドレス」（検証: メール）、Q4 記述式「電話番号」。1 人 1 回 ON・送信後編集 ON |
| 持ち物・シフト希望 | Q1 選択式グリッド（行 9/20・9/21、列 午前・午後・終日）「参加できる時間帯」、Q2 チェック「持って来られる物」 |
| 白紙 | 何もしない（シートを閉じる） |

適用は即時（下書きなので確認なし）＋ `toast('テンプレートを適用しました', { actionLabel:'元に戻す' })`。

### 2.15 状態

| 状態 | 表示 |
|---|---|
| 既存フォームを開く | 一覧キャッシュの `Survey`（schema 込み）で即描画。無ければ本文に `<Spinner />` |
| 取得失敗 | 本文中央 `<EmptyState icon={<AlertCircle className="w-16 h-16"/>} title="アンケートを読み込めませんでした" action={<Button variant="primary">再試行</Button>} />` |
| 権限なし（403） | ビルダーを開かず `toast('編集できるのは作成者と管理者だけです', {tone:'error'})`（一覧でも編集導線を出さない） |

---

## 3. 回答（アプリ内 / 公開 / プレビュー共通）

### 3.1 骨格

```
┌──────────────────────────────────────────┐
│ ‹ 戻る    合宿の出欠確認           2 / 3  │
│ ████████████░░░░░░░░░░░░░░░░              │ ← 進捗バー（show_progress）
├──────────────────────────────────────────┤
│ 回答者: 山田 太郎（作成者に表示されます）    │ ← 透明性行（必ず出す）
│ ┌────────────────────────────────────────┐│
│ │ 宿泊について                            ││ ← セクション見出し（16px/700）
│ │ 参加できる日をすべて選んでください        ││
│ └────────────────────────────────────────┘│
│ ┌────────────────────────────────────────┐│
│ │ Q2 参加できる日 *            1〜2 個選択 ││
│ │ ┌────────────────────────────────────┐ ││
│ │ │ ☐ 9/20(土)                        │ ││ ← 各行 44px
│ │ ├────────────────────────────────────┤ ││
│ │ │ ☑ 9/21(日)                        │ ││
│ │ ├────────────────────────────────────┤ ││
│ │ │ ☐ その他 [__________________]      │ ││
│ │ └────────────────────────────────────┘ ││
│ │ あと 1 つ選べます                       ││
│ └────────────────────────────────────────┘│
│ ┌ Q3 全体の満足度 ──────────────────────┐│
│ │ ☆ ☆ ★ ★ ★            3 / 5            ││
│ └────────────────────────────────────────┘│
│ ( キーボード表示中のみ ) [ 次へ → ]         │
├──────────────────────────────────────────┤
│ [ ← 戻る ]              [    次へ →    ]  │
└──────────────────────────────────────────┘
```

- 1 セクション = 1 ページ。単一セクションならヘッダー右の「{i} / {n}」と進捗バーは出さず、フッターは「送信」1 本（`full`）。
- ヘッダーは `ViewHeader`（`onBack` = 閉じる）。右に `text-xs text-gray-500`「{i} / {n}」。
- **透明性行**（本文冒頭、`text-xs text-gray-500 flex items-center gap-1`）:
  - 記名: `User w-3 h-3`「回答者: {currentUserName}（作成者に表示されます）」
  - 匿名: `EyeOff w-3 h-3`「匿名で集計されます（名前は表示されません）」
  - 公開リンク: `User w-3 h-3`「入力したお名前が作成者に表示されます」
- 設問カード `<div className="bg-white rounded-2xl shadow-lg p-4">` ＋ `id={`item-${item.id}`}`。質問文 `style={{fontSize:15,fontWeight:600}}` ＋ 必須 `<span className="text-red-500">*</span>`（`ml-1` は無いので `gap-1` の flex で置く）。説明 `text-sm text-gray-500 whitespace-pre-wrap`。補足（「複数選択可」「1〜2 個選択」）は右上 `text-xs text-gray-500`。
- 進捗: `show_progress && sections.length > 1`。分岐があるフォームでは「訪問済み数 / 総セクション数」の目安。

### 3.2 タイプ別入力 UI

| タイプ | UI |
|---|---|
| short_text | `<TextInput>`。検証がメール→`type="email" inputMode="email" autoCapitalize="off"`、数値→`inputMode="decimal"`。最大文字数があれば右下 `text-xs text-gray-400`「{len} / {max}」 |
| long_text | `<TextArea rows={3}>`（`scrollHeight` で自動伸長、上限 40vh） |
| single | `<label className="flex items-center gap-3 px-3 py-3 border border-gray-200 rounded-lg cursor-pointer" style={{minHeight:44}}>` ＋ `<input type="radio" name={item.id} className="w-4 h-4">` ＋ ラベル `text-sm flex-1 min-w-0`。選択行は `border-blue-500 bg-blue-50`。「その他」行は選択時に同じ行の右へ `<input className="flex-1 min-w-0" placeholder="内容を入力">`（自動フォーカス、入力で自動選択）。任意設問なら選択済みラジオの再タップで解除 |
| multiple | 同構造の checkbox。上限に達したら未選択行を `opacity-50` にし、タップで `text-xs text-red-600`「{max} 個まで選択できます」を行下に 2 秒表示。下部ヒント「あと {n} つ選べます」 |
| dropdown | `<SelectInput>` ＋ 先頭 `<option value="">選択してください</option>` |
| linear_scale | `<div className="flex flex-wrap gap-2 justify-center">` に `<button type="button" aria-pressed className="rounded-full border border-gray-300 text-sm" style={{width:44,height:44}}>`。選択は `bg-blue-500 text-white border-blue-500`。**grid の等分割は使わない**（0〜10 で 44px を割り込むため）。下に両端ラベル `flex justify-between text-xs text-gray-500` |
| rating | `<div className="flex flex-wrap gap-1">` に `<button style={{width:44,height:44}}>` ＋ `Star w-6 h-6`（選択以下は `fill="var(--color-yellow-500)"` `color:'var(--color-yellow-500)'`、未選択 `text-gray-300`）。右に `text-sm text-gray-600`「{v} / {max}」。同じ星の再タップで解除。`rating_icon` により `Heart` / `ThumbsUp` |
| grid_single / grid_multiple | **行ブロック＋列ピル**（横スクロール表は使わない）: 行ごとに `<div style={{ borderTop:'1px solid var(--color-gray-100)', paddingTop:8, paddingBottom:8 }}>` ＞ 行ラベル `text-sm text-gray-900 mb-2` ＞ `<div className="flex flex-wrap gap-2">` に `<button aria-pressed className="px-3 py-2 rounded-full border border-gray-300 text-sm" style={{minHeight:44}}>`（選択 `bg-blue-500 text-white border-blue-500`）。`one_per_column` のとき他行で使用済みの列は `opacity-50`、タップで `toast('「{列}」は「{行}」で選択済みです')` |
| date | 年あり: `<input type="date">`（時刻を含むなら `datetime-local`）。年なし: `[月 ▾][日 ▾]` の 2 `<SelectInput>`（`flex gap-2`、日は月に応じて 28〜31）。右に `<IconButton label="日付をクリア">`（`X`） |
| time | 時刻: `<input type="time">`。経過時間: `[ ]時間 [ ]分`（`inputMode="numeric"`、幅 72px、全角→半角変換） |
| file | 破線ボックス `<button className="w-full border-2 border-dashed border-gray-300 rounded-xl p-4 text-sm text-gray-600 flex items-center justify-center gap-2">` ＋ `Upload w-5 h-5`「ファイルを選択（最大 {n} 個・{size}MB まで）」。画像が許可されていれば横に「カメラで撮影」（`capture="environment"`）。選択直後にアップロード開始 → 行 `flex items-center gap-2 text-sm`（画像はサムネ `w-10 h-10 rounded object-cover`、他は `Paperclip w-4 h-4`）＋ 名前 `truncate` ＋ サイズ ＋ `<IconButton label="削除">`。進行中は行内に `<ProgressBar>`、失敗は `text-red-600`「アップロードに失敗しました」＋「再試行」。**アップロード完了まで送信ボタンは `disabled`** |
| title_block | `style={{fontSize:16,fontWeight:700}}` ＋ 説明 `text-sm text-gray-600 whitespace-pre-wrap`（カードは `bg-gray-50 border border-gray-200 rounded-xl p-4`） |
| image_block | `<img className="rounded-lg w-full" alt={image_alt}>`。タップで全画面ビューア（`fixed inset-0` の黒背景、`useBackButtonClose` で登録） |
| video_block | `<div className="relative w-full" style={{ paddingTop:'56.25%' }}>` ＋ `<iframe className="absolute inset-0 w-full h-full rounded-lg" src="https://www.youtube-nocookie.com/embed/{id}" allowFullScreen>`。iframe が使えない環境はサムネ＋「YouTube で開く ↗」（`openExternal`） |
| legacy_schedule | 読み取り専用として grid_single と同じ行ブロック＋ピル（列は ○ / △ / ×）。新規作成では選べない |

### 3.3 セクション遷移・分岐・戻る

- 「次へ」: 現セクションを検証 → 分岐解決（**同一セクション内で最後に出現する分岐設問の選択**＞セクションの `next`＞次のセクション）→ 遷移し、本文スクローラを `scrollTop = 0`。
- 「戻る」: 実際に辿った経路スタックを 1 つ戻る。最初のセクションでは非表示（代わりに `<div className="flex-shrink-0" style={{width:1}} />` で送信ボタンの位置を保つ）。
- 分岐でスキップされたセクションの回答は送信時に除外（入力自体はメモリに残し、戻って選び直せば復活）。
- **ハードウェア戻るはビュー全体を閉じる**（セクション単位では履歴を積まない）。入力は sessionStorage に残るので、次に開けば続きから再開できる（§3.7）。確認ダイアログは出さない。

### 3.4 フッターとキーボード

- フッター `px-4 py-3 flex gap-2`: `[← 戻る]`（secondary, `flex-shrink-0`）/ `[次へ →]` または `[送信]`（primary, `flex-1`）。
- `FullScreenView` が `keyboardOpen` のときフッターを `display:none` にするので、**本文の末尾に同じ主ボタンをインラインで描画**する（`keyboardOpen` のときだけ、`mt-4`）。Android で `visualViewport` が取れない端末の保険にもなる。
- `enterKeyHint`: 途中の入力は `"next"`（Enter で次の入力へフォーカス、IME 変換中は無視）、最後は `"done"`。

### 3.5 検証エラー

表示: 対象カードに `border border-red-500` を追加、入力直下に `<p className="text-xs text-red-600 mt-1 flex items-center gap-1"><AlertCircle className="w-3 h-3" />{msg}</p>`。タイミングは blur と「次へ / 送信」。「次へ」で落ちたら最初のエラー設問へ `scrollIntoView({ block:'center', behavior:'smooth' })` ＋ `toast('未入力の項目があります', {tone:'error'})`。入力を直すとその場でエラーが消える。

| 種別 | 文言 |
|---|---|
| 必須 | この質問は必須です |
| グリッド各行必須 | すべての行に回答してください |
| 列ごと 1 回 | 同じ列は 1 回しか選べません |
| 最小選択 | {min} 個以上選択してください |
| 最大選択 | {max} 個まで選択できます |
| その他未入力 | 「その他」の内容を入力してください |
| 文字数（下限/上限） | {min} 文字以上で入力してください / {max} 文字以内で入力してください |
| 数値 | 数値を入力してください / {min} 以上の数値を入力してください / {max} 以下の数値を入力してください / 整数で入力してください |
| メール | メールアドレスの形式で入力してください |
| URL | URL の形式で入力してください（https://…） |
| 正規表現 | （作成者の指定。無ければ）入力形式が正しくありません |
| 日付 / 時刻 | 日付を選択してください / 時刻を入力してください |
| ファイル | ファイルを選択してください / {name} は {size}MB を超えています / {name} は選択できない種類です / アップロードが完了するまでお待ちください |
| 公開ページの名前 | お名前を入力してください |
| 公開ページのメール | メールアドレスを入力してください |

### 3.6 送信・完了・失敗

- 送信中はボタン `loading` ＋「送信しています…」、二重送信を防ぐ。
- 完了（同じ全画面の本文を差し替え、フッターは出さない）:

```
┌──────────────────────────────────────────┐
│                  ✓                        │ ← CheckCircle2 w-16 h-16 色 #16a34a
│          回答を送信しました                 │
│  回答を送信しました。ありがとうございました。 │ ← settings.confirmation_message
│  ┌────────────────────────────────────┐  │
│  │            集計を見る                │  │ ← 権限 or 回答者公開 ON
│  └────────────────────────────────────┘  │
│  ┌────────────────────────────────────┐  │
│  │            回答を編集                │  │ ← allow_edit_after_submit
│  └────────────────────────────────────┘  │
│  ┌────────────────────────────────────┐  │
│  │             閉じる                  │  │
│  └────────────────────────────────────┘  │
└──────────────────────────────────────────┘
```

- 成功時: sessionStorage の下書きを削除、`onSurveyResponded(surveyId)` を呼び、一覧キャッシュの `has_responded` を楽観更新。閉じると一覧へ（「未回答」フィルタが空になったら「受付中」へ自動切替）。
- 失敗（本文上部に `<Banner tone="error">`、入力は保持）:
  | 事象 | 文言 | 復帰導線 |
  |---|---|---|
  | ネットワーク | 送信できませんでした。通信状況を確認してもう一度お試しください。入力内容はこの端末に保存されています | 再試行 |
  | 締切済み（403 / 410） | このアンケートは締め切られました | フッターを「一覧に戻る」に置換 |
  | 重複（409） | すでに回答済みです | 編集可なら「回答を編集」 |
  | サーバー検証（`fieldErrors`） | 各設問の下に該当メッセージを表示し、最初の設問へスクロール | — |
  | 編集不可（409） | 回答の編集は許可されていません | 閉じる |

### 3.7 途中保存と再開

- 入力のたびに 500ms デバウンスで `sessionStorage['kw-survey-answers:<surveyId>']`（公開は `<token>`）へ保存。
- 再入場時に復元し、透明性行の下に 1 回だけ `text-xs text-gray-500 text-center`「前回の続きから再開しました」＋ `<button className="text-blue-600">入力を消す</button>`。
- 送信成功で削除。

### 3.8 回答の編集

- 一覧「回答を編集」/ 完了画面「回答を編集」/ 公開ページの編集トークンから開く。既存回答で初期化。
- ヘッダー subtitle に `text-xs text-gray-500`「{M/D HH:mm} に回答」。送信ボタンは「回答を更新」。成功で `toast('回答を更新しました')`。
- 締切後は開かない（一覧に導線を出さない。公開ページは締切カード）。

### 3.9 公開ページ（`?survey=<token>`、ログイン不要）

- 骨格は既存を維持: `min-h-screen w-full bg-gradient-to-br from-blue-50 via-indigo-50 to-purple-50` ＞ `max-w-2xl mx-auto px-4 py-8 space-y-4`。**ここだけは body がスクローラ**なので 3 段 fixed にしない。
- ヘッダーカード: タイル＋`ClipboardList`、タイトル `style={{fontSize:20,fontWeight:700}}`、団体名 `text-xs text-gray-500`、説明、締切「締切 {M/D HH:mm}」、`text-xs text-gray-500`「* は必須項目です」。
- 回答者カード（最初のセクションの前に固定）: 「お名前 *」`<TextInput autoComplete="name">`、`collect_email` のとき「メールアドレス *」`<TextInput type="email" inputMode="email">`＋`text-xs text-gray-500`「回答の確認・編集と、重複回答の判定に使います」。前回の名前を `localStorage['kw-survey-name']` から補完。`viewer.loggedIn` なら名前欄は出さずアプリ回答として記録する旨 `text-xs text-gray-500`「{name} として回答します」。
- ボタンはカードの下（`flex gap-2`、`<Button full>`）。**sticky フッターにしない**（iOS のキーボードで入力欄が隠れるため）。
- 再訪（`loadStoredPublicResponse(token)` あり）:
  - 編集可: `<Banner tone="info" action={<Button size="sm" variant="subtle">回答を編集</Button>}>この端末から {M/D HH:mm} に回答済みです</Banner>`。1 人 1 回が OFF なら併せて `<Button size="sm">新しく回答する</Button>`。
  - 編集不可: 設問を出さず「この端末から回答済みです。ご協力ありがとうございました。」＋「アプリを開く」。
- 状態カード（`<Card className="text-center">`）:
  | 状態 | アイコン | 文言 |
  |---|---|---|
  | 読み込み中 | `Loader2 w-8 h-8 animate-spin text-indigo-600` | アンケートを読み込んでいます… |
  | 締切 | `Lock w-16 h-16 text-gray-300` | このアンケートは締め切られました（＋締切日時） |
  | 受付停止 | `Pause w-16 h-16 text-gray-300` | 現在このアンケートは回答を受け付けていません |
  | 公開リンク OFF（`publicDisabled`） | `Lock w-16 h-16 text-gray-300` | このリンクからの回答は受け付けていません。アプリから回答してください |
  | 無効トークン | `ClipboardList w-16 h-16 text-gray-300` | アンケートを開けませんでした／リンクが正しいか、送信者に確認してください |
  | Google 型 | `FileSpreadsheet w-16 h-16 text-gray-300` | このアンケートは Google フォームで回答します ＋「Google フォームを開く ↗」 |
  いずれも下に `<Button variant="secondary">アプリを開く</Button>`（`onExit`）。
- 送信後: `saveStoredPublicResponse(token, { responseId, editToken })`。完了カードは §3.6 と同じ（「閉じる」の代わりに「アプリを開く」）。`show_summary_to_respondents` なら「集計を見る」（`getPublicSummary`、質問ごとのみ・自由記述と名前は出さない）。

### 3.10 通知からの直行

- `survey:<id>` → 受付中かつ未回答なら回答画面を直接開く。回答済み / 終了なら一覧の該当カードへスクロール＋`ring-2 ring-blue-500` を 2 秒。Google 型は一覧カードをハイライトするだけ（外部遷移は必ず明示タップ）。
- `survey-results:<id>` → 結果画面（権限が無ければ §4.11 の権限なし表示）。
- 見つからなくても必ず `onInitialSurveyHandled()` を呼ぶ。

---

## 4. 集計 / 結果

### 4.1 骨格（一覧と同じカードビュー。非 fixed）

```
┌──────────────────────────────────────────┐
│ ← 一覧に戻る                               │
│ 合宿の出欠確認            [受付中][匿名]    │
│ 回答 24 / 30 (80%) · 最終回答 3 分前        │
│ [⟳ 更新][⤓ 出力][👤 閲覧者][🔗 共有][✎ 編集]│ ← 横スクロールの subtle ボタン行
└──────────────────────────────────────────┘
 [ 質問ごと ][ 回答者ごと ][    表    ]        ← Segmented
 [＋ 絞り込み][Q3 学年 = 1年 ✕][比較: 学年 ✕]  ← 条件チップ（横スクロール）
 24 件中 12 件を表示                     解除
┌──────────────────────────────────────────┐
│ 新しい回答が 3 件あります        [ 反映する ]│ ← sticky ピル（自動では差し替えない）
└──────────────────────────────────────────┘
┌──────────────────────────────────────────┐
│ Q1 参加しますか？          回答 24 · 未回答 0│
│ 参加する                        18 (75%)   │
│ ███████████████░░░░░                       │ ← 濃 = 絞り込み後 / 淡 = 全体
│ 不参加                           4 (17%)   │
│ ████░░░░░░░░░░░░░░░░                       │
│ 未定                             2 (8%)    │
│ ██░░░░░░░░░░░░░░░░░░                       │
│                              [ 件数順 ]    │
├──────────────────────────────────────────┤
│ Q2 全体の満足度            平均 4.2 / 5    │
│  中央値 4 · 回答 22                        │
│    ▁   ▂   ▅   █   ▆                      │
│    1   2   3   4   5                      │
│  不満 ←──────────────→ 満足                │
├──────────────────────────────────────────┤
│ Q3 各日程の都合                            │
│        │  ○  │  △  │  ×  │ 最多            │
│ 9/20   │ 12  │  6  │  4  │  ○              │
│ 9/21   │ 18  │  2  │  2  │  ○              │
├──────────────────────────────────────────┤
│ Q4 連絡事項                    回答 12     │
│ [🔍 回答を検索                    ]        │
│ 駅から送迎を希望します        田中 · 9/13   │
│ アレルギーがあります          佐藤 · 9/13   │
│           さらに表示（残り 2 件）            │
└──────────────────────────────────────────┘
```

**ヘッダーカード**（`<Card>`）
- 戻る「一覧に戻る」（`setView('list')`）。
- タイトル `style={{fontSize:18,fontWeight:700}}` ＋ バッジ（受付中 / 受付終了 / Google フォーム / 匿名）。
- 統計行 `text-sm text-gray-600`（1 行、`truncate`）:
  - 「回答 {n} 件」。分母が分かるとき「回答 {n} / {対象数} ({rate}%)」。公開リンク回答が混ざるときは「回答 {n} 件（うちリンク {m} 件）」。
  - 「最終回答 {relativeTimeJa}」。締切があれば「締切 {M/D HH:mm}」（`deadlineLabel().urgent` なら `text-red-600`）。
  - Google: 「Google フォーム · 最終同期 {HH:mm}」。
  - フィルタ中は「{N} 件中 {n} 件を表示」を条件チップ行の右に出す。
- アクション行 `flex gap-2 overflow-x-auto`（`<Button variant="subtle" size="sm">`、`flex-shrink-0`）: 更新（native）/ 同期（Google、`RefreshCw`）/ スプレッドシート ↗（Google）/ フォーム ↗（Google）/ 出力（`Download`）/ 閲覧者（`UserPlus`、can_edit）/ 共有（`Link`）/ 編集（`Pencil`、can_edit）/ `<IconButton label="その他の操作">`（`MoreHorizontal`）。
- `⋯` シート: 締め切る・受付を再開 / 未回答者にリマインド / 回答者に集計を公開（Toggle）/ 複製 / 列と設問の設定（Google）/ 削除（赤）。

`<Segmented>`「質問ごと」「回答者ごと」「表」。既定は「質問ごと」、選択は `localStorage['kw-survey-resultmode']` に記憶。回答者向けモード（§4.10）では出さない。

### 4.2 クロスフィルタの意味論（重要）

- バー行・ヒストグラムの列・ヒートマップのセル・「その他」行はすべて `<button aria-pressed>`。タップで **その値のフィルタをトグル**。
- 条件の合成: **設問どうしは AND、同一設問内の複数値は OR**。
- **各カードは「自分自身の設問の条件を除いた」母集団で集計する**（自設問は常にフル分布を見せる。Google フォームと同じ振る舞い）。自設問に条件があるときはサブ行に `text-xs text-gray-400`「（この設問の条件は除いて表示）」。
- 絞り込み後のバーは濃い `bg-blue-500`、その背後に全体のゴーストバー `bg-gray-200` を重ねる（外側 `relative`、内側 2 本を `absolute inset-0`）。
- 初回のタップのみ `toast('「{値}」で絞り込み中 — {n} 件', { actionLabel:'元に戻す' })`。以後は条件チップの増減で分かるので出さない（セッション内 1 回）。
- 条件チップ: `<Chip selected>`「{質問文 10 文字} = {値}」＋`X`。複数値は「{値} +{k}」。右に `<button className="text-xs text-gray-500">解除</button>`（全解除）。
- 「＋ 絞り込み」シート: 1 段目に設問リスト（single/multiple/dropdown/linear_scale/rating/grid/date/time/text/file と、回答者の属性「団体」「回答経路」「回答日」）→ 2 段目に値のチェックリスト（件数付き。「未回答」「その他」も選べる）→ フッター「適用」。設定済みの設問行には `<Badge tone="blue">{k} 件選択</Badge>`。
- フィルタは 3 モード共通、出力にも適用できる（§4.8）。

### 4.3 質問ごと

カードは `<Card>`。ヘッダー `flex items-start gap-2`: `<Badge tone="blue">Q{n}</Badge>` ＋ タイプアイコン `w-4 h-4 text-gray-400` ＋ 質問文 `flex-1 min-w-0` `style={{fontSize:15,fontWeight:600}}` ＋ `<IconButton label="折りたたむ">`。サブ行 `text-xs text-gray-500 mt-1`「回答 {answered} · 未回答 {skipped}」＋ タイプ補足。

| タイプ | 表示 |
|---|---|
| single / dropdown / multiple | 選択肢ごとに `<button className="w-full text-left py-2" aria-pressed>`: 上段 `flex justify-between gap-2` ＝ ラベル `text-sm text-gray-900 line-clamp-2` ＋ 件数 `text-sm text-gray-700 whitespace-nowrap`「18 (75%)」、下段 バー（高さ 8、角丸 full、ゴースト重ね）。% の分母は **その設問に回答した人数**（multiple も人数分母）。0 件の選択肢も表示。`other:true` の行は末尾に小見出し `text-xs text-gray-500`「その他・選択肢にない回答」を挟んでから列挙。フッター `<button className="text-xs text-blue-600">件数順 / 選択肢順</button>` |
| linear_scale / rating | 統計 `grid grid-cols-3 gap-2`（各セル中央寄せ、値 `style={{fontSize:24,fontWeight:700}}`＋ラベル `text-xs text-gray-500`）「平均」「中央値」「回答」。下に縦ヒストグラム: 親 `flex items-end gap-1`（高さ 96）、列 `<button aria-pressed className="flex-1 flex flex-col items-center justify-end" style={{minWidth:28,minHeight:44}}>` ＋ 棒 `<div className="bg-blue-500 rounded w-full" style={{height: ratio*72}} />` ＋ 値 `text-xs text-gray-600`。下に両端ラベル。rating は列ラベルを「1★…5★」 |
| grid_single / grid_multiple / legacy_schedule | ヒートマップ表（`overflow-x-auto` ＞ `<table className="w-full">`）: `thead` の列ラベル `text-xs text-gray-600 px-2 py-2 text-center`、行ラベル列は `style={{ position:'sticky', left:0, zIndex:1, backgroundColor:'var(--color-white)' }}`。セル `<td className="p-1">` ＞ `<button aria-pressed className="relative w-full" style={{height:40}}>` ＞ 背景 `<div className="absolute inset-0 bg-blue-500 rounded" style={{ opacity: 0.08 + 0.72*ratio }} />` ＋ 数字 `<span className="relative text-sm" style={{ color: ratio>=0.5 ? '#fff' : 'var(--color-gray-900)' }}>`。行末に `text-xs text-gray-500`「最多 {列}」。凡例 `text-xs text-gray-400`「色が濃いほど回答が多い · セルをタップで絞り込み」。列が 6 以上なら 1 列 64px で横スクロール |
| short_text / long_text | 検索 `<TextInput placeholder="回答を検索">`（`Search w-4 h-4` を左に `absolute` 配置、`pl-10` の代わりに `style={{paddingLeft:36}}`）。件数「{n} 件の回答」（検索中「{k} / {n} 件が一致」）。行 `<button className="w-full text-left bg-gray-50 rounded-lg px-3 py-2">` ＝ 本文 `text-sm text-gray-900 whitespace-pre-wrap break-words`（long_text は `line-clamp-2`、タップで回答者詳細）＋ メタ `text-xs text-gray-400 mt-1 flex justify-between`（名前 · 日付。匿名は日付のみ）。一致部分は `<mark className="bg-yellow-100 text-gray-900">`。初期 10 件＋「さらに表示（残り {k} 件）」（毎回 +20）。並び替え `text-xs text-blue-600`「新しい順 / 長い順」 |
| date | サブ行「最も多い日: {M/D}（{n}）」。日別の横バー（昇順、上位 15＋さらに表示）。時刻を含むときは下に 4 区分（0-6/6-12/12-18/18-24）の縦ヒストグラム |
| time | 時刻: 24 列の縦ヒストグラム（目盛ラベルは 0/6/12/18 のみ）＋「最も多い時間帯 {h}〜{h+1} 時」。経過時間: 「平均 / 最短 / 最長」＋値リスト |
| file | 「{n} 件のファイル」。行 `flex items-center gap-3 py-2` ＋ 画像はサムネ、他は `Paperclip w-4 h-4 text-gray-400` ＋ 名前 `text-sm truncate` ＋ サイズ・回答者 `text-xs text-gray-400` ＋ `<Button size="sm" variant="subtle">開く</Button>`（`openExternal(file.url)`。Google 由来は「Drive で開く」） |
| ブロック（title/image/video） | 表示しない |

- 回答 0 件の設問は本文を出さず `text-sm text-gray-400`「回答なし」。
- セクションが 2 つ以上あるときは、カード群の前に `text-xs text-gray-500`「セクション {i}: {title}」。
- カードフッターの共通リンク（`flex gap-3 text-xs text-blue-600`）: 「件数順 / 選択肢順」「この設問に回答した人を見る」（回答者ごとへ切替＋一時フィルタ）「回答をコピー」（テキスト設問。改行区切りでクリップボードへ、`toast('コピーしました')`）。

### 4.4 比較軸（積み上げ）

- 「＋ 絞り込み」シートの最下部に「比較軸（バーを選択肢別に色分け）」`<SelectInput>`。候補は **1 回答＝1 値の設問のみ**（single / dropdown / linear_scale / rating / grid_single の指定行）。multiple・テキスト・ファイル・日付範囲は選べない（二重計上を防ぐ）。
- 選ぶと各バーが積み上げになり（内側 `flex`、各セグメント `style={{ width: pct+'%', backgroundColor: SERIES[i] }}`）、カード上部に凡例 `flex flex-wrap gap-2 text-xs`（`w-2 h-2 rounded-full` の色丸＋ラベル）。
- 系列色（トークンのみ）: `['var(--color-blue-500)','var(--color-indigo-600)','var(--color-purple-600)','var(--color-green-600)','var(--color-yellow-500)','var(--color-red-500)','var(--color-gray-500)']`。8 種を超えたら残りを「その他」にまとめる。
- linear_scale / rating のカードでは積み上げの代わりに **軸の値ごとの平均**を並べる（`text-xs` ＋ 目盛幅に対する横バー）「1年 3.5 / 2年 4.1 / …」。
- 条件チップ行に `<Chip selected>比較: {質問}</Chip>`（`X` で解除）。

### 4.5 回答者ごと

```
[🔍 名前で検索           ] [新しい順 ▾]   24 人
┌──────────────────────────────────────────┐
│ (山) 山田 太郎                 9/13 14:05 ›│
│      学友会 · アプリ                       │
│ (佐) 佐藤 花子      [他団体]   9/13 13:40 ›│
│ (#)  回答 #3        [リンク]   9/12 21:10 ›│
└──────────────────────────────────────────┘
 未回答 6 人                 [ リマインドを送る ]
 田中 · 鈴木 · 高橋 · 伊藤 · 渡辺 · 中村
```

- ツールバー: 検索（名前・メール・自由記述。`searchResponses`）、並び `<SelectInput>`（新しい順 / 古い順 / 名前順）、右に件数（フィルタ中は「{n} / {N} 人」）。匿名フォームでは検索欄を出さない。
- リストは `<div className="bg-white rounded-2xl shadow-lg overflow-hidden">`（`Card` は内側 padding を持つのでここでは使わない）＞ `divide-y divide-gray-200`、行 `<button className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-gray-50">` ＝ `<Avatar>` ＋ 名前 `text-sm text-gray-900`（匿名は「回答 #{i}」）＋ 2 行目 `text-xs text-gray-500`「{団体名} · {アプリ|公開リンク|Google フォーム}」＋ 右に日時 `text-xs text-gray-400` ＋ `ChevronRight w-4 h-4 text-gray-400`。バッジ: 他団体 purple「他団体」/ リンク gray「リンク」/ 更新あり blue「更新済み」。
- **未回答セクション**（非匿名 かつ can_edit/閲覧者 かつ受付中、`listNonRespondents`）: 見出し `flex items-center justify-between` 「未回答 {m} 人」＋ `<Button size="sm" variant="subtle" icon={<Bell className="w-4 h-4"/>}>リマインドを送る</Button>`。名前は `flex flex-wrap gap-1` の `<span className="bg-gray-100 text-gray-700 rounded-full px-2 py-0.5 text-xs">`。
  - 0 人: `text-sm` 色 `#16a34a`「全員が回答済みです」。
  - 24 時間以内に送信済み: ボタン `disabled` ＋ `text-xs text-gray-500`「次回は {M/D HH:mm} 以降に送れます」。
  - Google でメール列が未対応付け: `text-xs text-gray-500`「メールアドレスの列を対応付けると未回答者を表示できます」＋「列と設問の設定」リンク。
  - 受付終了後は非表示。
- 詳細（`<BottomSheet maxHeight="90vh">` ではなく `FullScreenView` の重ね、`useBackButtonClose(!!detailId)`）:

```
┌──────────────────────────────────────────┐
│ ‹ 戻る        山田 太郎          3 / 24   │
├──────────────────────────────────────────┤
│ 9/13 14:05 · 学友会 · アプリ · 更新 1 回   │
│ Q1 参加しますか？                          │
│    参加する                                │
│ Q2 参加できる日                            │
│    9/20(土)、9/21(日)                     │
│ Q3 各日程の都合                            │
│    9/20: ○ ／ 9/21: △                     │
│ Q4 連絡事項                                │
│    （未回答）                              │
├──────────────────────────────────────────┤
│ [ ← 前の回答者 ]        [ 次の回答者 → ]  │
└──────────────────────────────────────────┘
```
  - 並び・フィルタは一覧と同じ順序。端では `disabled`。
  - 各ブロック: `text-xs text-gray-500`「Q{n} {質問文}」＋ 値 `text-sm text-gray-900 whitespace-pre-wrap`（配列は「、」結合、グリッドは「行: 列」を改行、目盛は「4 / 5」、ファイルは §4.3 の行、未回答は `text-gray-400`「（未回答）」）。
  - `can_edit` のときヘッダー右に `<IconButton label="この回答を削除" tone="red">` → ConfirmDialog title「回答を削除しますか？」message「{name} の回答を削除します。この操作は取り消せません。」confirm「削除する」。Google 由来は削除させず `text-xs text-gray-500`「Google 側で編集・削除してください」。

### 4.6 表

- ツールバー `flex gap-2 items-center`: `<Button size="sm" variant="secondary" icon={<Columns className="w-4 h-4"/>}>列を選ぶ</Button>`、検索 `<TextInput placeholder="表の中を検索">`、右に `text-xs text-gray-500`「{n} 行」。
- `<div className="bg-white rounded-2xl shadow-lg overflow-hidden">` ＞ `<div className="overflow-x-auto">` ＞ `<table className="w-full">`:
  - `<thead className="bg-gray-50 border-b border-gray-200">`、`<th className="px-3 py-2 text-left text-xs text-gray-600 whitespace-nowrap" style={{maxWidth:200}}>`（長い見出しは 20 文字で省略し `title` に全文）。日時列だけ昇降ソート可（`ArrowUpDown w-3 h-3`）。
  - 先頭列（回答者 / 匿名は「No.」）は `style={{ position:'sticky', left:0, zIndex:1, backgroundColor:'var(--color-white)' }}`。**`thead` に `sticky top-0` は付けない**（横スクロール容器の中では効かないため）。
  - 列順: 回答者 / 送信日時 / 団体（他団体の回答が 1 件でもあるとき）/ 経路 / Q1…。
  - `<td className="px-3 py-2 text-sm text-gray-900" style={{ maxWidth:220, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap', verticalAlign:'top' }}>`。セルタップで `<BottomSheet>` に全文（`whitespace-pre-wrap`）＋「この回答者を見る」。
  - 値の表現: multiple「A、B」/ グリッド「9/20: ○; 9/21: △」/ 目盛「4」/ 評価「4★」/ 日付 そのまま / ファイル「{n} 件」/ 未回答 空欄。
- 100 行ずつ描画、末尾「さらに 100 件を表示」。行タップで回答者詳細。
- 「列を選ぶ」シート: 列ごとの `<Toggle>` ＋「すべて表示」「設問のみ」。選択は `localStorage['kw-survey-cols:<surveyId>']`。
- 表の上に `text-xs text-gray-500`「横にスクロールできます」。

### 4.7 新着回答の検知

- 結果画面を表示中かつ `document.visibilityState === 'visible'` の間、**30 秒ごとに `listResponses(orgId, id, { limit: 1 })` の `total` を比較**するだけ（差分 API は使わない）。
- 増えていたら本文最上部に sticky のピル（`sticky top-0 z-10`）:
  `<button className="w-full bg-blue-50 border border-blue-200 rounded-lg px-3 py-2 text-sm text-blue-700 flex items-center justify-between">`「新しい回答が {k} 件あります」「反映する」。
- **自動では差し替えない**（閲覧中の表やバーが動かないように）。押したときだけ `listAllResponses` して再集計、ピルを消す。
- Google 型は同期でしか増えないので、画面を開いた時点で最終同期から 60 秒以上経っていれば 1 回だけ自動同期する（それ以外の自動同期はしない）。

### 4.8 出力

`<BottomSheet title="出力">`:

```
形式     [ CSV ][ Excel ]
対象     ( ) すべての回答（24 件）
         (●) 絞り込み結果のみ（12 件）      ← 条件があるときだけ。既定 ON
含める   [✓] 回答者名・メール                ← 匿名フォームでは非表示
         [✓] 集計シート（Excel のみ）
         [✓] 未回答者シート（Excel のみ）
[            ダウンロード            ]
```

- CSV: UTF-8 BOM 付き。列 = 回答ID / 送信日時 / 回答者 / メール / 団体 / 経路 / Q1…（multiple は「; 」結合、グリッドは「{質問} [{行}]」列に展開、ファイルはファイル名）。
- Excel（ExcelJS を動的 import）: シート「回答」（同じ列、ヘッダーは太字＋固定行）、「集計」（設問ごとに 選択肢 / 件数 / % の小表、目盛は平均・中央値、グリッドはクロス表）、「未回答者」。**`fitToPage` は使わない**。
- ファイル名 `アンケート_{safeTitle}_{yyyyMMdd}.csv|xlsx`（`safeTitle` は `/[\\/:*?"<>|]/g → '_'`、30 文字で切る）。
- Web は `<a download>`、ネイティブは `Filesystem.writeFile(Directory.Cache)` ＋ `Share.share({ dialogTitle:'ファイルを共有 / 保存' })`。
- 実行中はボタン `loading`「作成しています…」。完了で `toast('ファイルを書き出しました')`（ネイティブは共有シートが出るのでトーストなし）。失敗は `<Banner tone="error" action={再試行}>ファイルを作成できませんでした</Banner>`。
- 回答者向けモードでは出力ボタンを出さない。

### 4.9 Google フォーム由来の差分

- 統計行の右に `<Button size="sm" variant="subtle" icon={<RefreshCw className="w-4 h-4"/>}>同期</Button>`。押下中は `animate-spin`＋「同期中…」、完了後 5 秒はクールダウン（`disabled`）。
- 成功で `toast('同期しました（新着 {imported} 件）')`、増分 0 なら `toast('最新の状態です')`。`warnings` があれば `<Banner tone="warning">` に列挙。
- 取得方法の表示 `text-xs text-gray-400`:「取得方法: Forms API（設問定義あり）」/「取得方法: 回答スプレッドシート（列から推定）」＋「列と設問の設定」リンク。
- 推定タイプの設問カードの見出し横に `<Badge tone="gray">自動: {タイプ名}</Badge>`（can_edit のときタップで列設定へ）。
- 同期エラー: 統計行に `text-red-600`「同期エラー」、本文先頭に `<Banner tone="warning">` 1 行目「Google から回答を取得できませんでした」2 行目 `text-xs`「前回の同期（{HH:mm}）の内容を表示しています」＋「詳細」→ シートに `whitespace-pre-wrap` でサーバー文言（§5.6）＋「もう一度同期」「設定を開く」。**前回のデータは消さない**。
- 初回同期中で回答 0 件のとき: 本文中央にスピナー＋「Google から回答を取得しています…（最大 15 秒）」。
- 回答者ごとの名前はメール列の対応付けがあればメンバー名、無ければ「回答 #{i}」。

### 4.10 回答者向けモード（`show_summary_to_respondents`）

- `<Segmented>`・フィルタ行・出力・`⋯`・未回答者を出さない。「質問ごと」のみ。
- 自由記述カードは件数だけ（「{n} 件の回答」）。ファイルカードは出さない。名前はどこにも出さない。
- 本文先頭に `<Banner tone="info">質問ごとの集計のみ表示しています</Banner>`。

### 4.11 状態

| 状態 | 表示 |
|---|---|
| 読み込み中 | ヘッダーカードは出したまま、統計行を「読み込み中…」、本文に `<Spinner />` |
| 回答 0 件 | `<EmptyState icon={<BarChart3 className="w-16 h-16"/>} title="まだ回答がありません" text="リンクを共有して回答を集めましょう" action={<Button variant="subtle">回答リンクをコピー</Button>} />`。Google は text「フォームに回答が入ると、同期で反映されます」＋ action「同期」 |
| フィルタで 0 件 | カードは残したまま本文先頭に `<Banner tone="info" action={<Button size="sm" variant="secondary">絞り込みを解除</Button>}>条件に一致する回答はありません</Banner>` |
| 取得失敗 | `<Banner tone="error" action={再試行}>集計を読み込めませんでした</Banner>`（メモリ上のデータは残す） |
| 権限なし（403） | `<EmptyState icon={<Lock className="w-16 h-16"/>} title="この結果を見る権限がありません" action={<Button variant="secondary">一覧に戻る</Button>} />` |
| 回答が非常に多い | 5,000 件を超えたら `<Banner tone="warning">回答が多いため、新しい順に 5,000 件を表示しています。全件は出力またはスプレッドシートでご確認ください。</Banner>` |

---

## 5. Google フォームの登録・同期

### 5.1 1 画面（ウィザードにしない）

```
┌──────────────────────────────────────────┐
│ ‹ 戻る   Google フォームを登録   [ 登録 ]  │ ← 検証 OK まで disabled
├──────────────────────────────────────────┤
│ ┌ 1 フォームの URL ───────────────────┐  │
│ │ [https://docs.google.com/forms/d/…  ]│  │
│ │ [📋 貼り付け]                  [確認] │  │
│ │ forms.gle / viewform / edit のどれでも  │  │
│ │ OK。回答スプレッドシートの URL も可      │  │
│ │ ▸ 回答スプレッドシートの URL（任意）    │  │
│ └──────────────────────────────────────┘  │
│ ┌ 2 KENDAI WORKS に共有 ────────────────┐  │
│ │ フォーム右上「⋮」→「共同編集者を追加」  │  │
│ │ で次のアドレスを追加してください         │  │
│ │ [kendai@….iam.gserviceaccount.com][📋]│  │
│ │ 共有直後は反映まで数分かかることがあります│  │
│ └──────────────────────────────────────┘  │
│ ┌ ✓ フォームに接続しました（Forms API） ─┐  │
│ │ 設問 8 · 回答 42 ·「新歓アンケート」   │  │
│ └──────────────────────────────────────┘  │
│ ┌ 3 設問の確認 ────────────────────────┐  │
│ │ タイムスタンプ        回答日時（固定）  │  │
│ │ メールアドレス        回答者（メール）  │  │
│ │ 学年                 [ラジオボタン ▾] │  │
│ │  例: 1年 / 2年 / 2年                  │  │
│ │ 参加希望日            [チェック ▾]     │  │
│ │ 各日程の都合          [グリッド ▾] 結合 │  │
│ │ 備考                 [表示しない ▾]   │  │
│ └──────────────────────────────────────┘  │
│ ┌ 4 アプリでの扱い ────────────────────┐  │
│ │ タイトル [新歓アンケート            ] │  │
│ │ 説明     [                         ] │  │
│ │ 締切（表示用） [ 未設定 ▾ ]           │  │
│ │ 送信先   ( 全員 )( 指定メンバー )      │  │
│ │ 結果の閲覧者  あなた ＋ 0 人   変更 →  │  │
│ │ 回答済み判定  ( 自己申告 )( メール一致 )│  │
│ │ 匿名で集計            ( )             │  │
│ │ 新着回答を通知         (●)            │  │
│ │ 登録時に送信先へ通知    (●)            │  │
│ └──────────────────────────────────────┘  │
├──────────────────────────────────────────┤
│ [              登録する               ]   │
└──────────────────────────────────────────┘
```

- 番号付きのブロックを 1 画面に縦並び（戻る操作が要らない）。2〜4 は URL 検証が済むまで `opacity-50 pointer-events-none`。
- URL 入力: `type="url" inputMode="url" autoCapitalize="off" autoCorrect="off" spellCheck={false} enterKeyHint="go"`。貼り付け直後・Enter・「確認」で自動的に `previewGoogleForm`。
- 「貼り付け」ボタンは `navigator.clipboard.readText` が使える環境だけ表示（失敗したら入力にフォーカスするだけ）。
- 受理する URL: `forms.gle/…` / `/forms/d/e/…/viewform` / `/forms/d/…/edit` / `/spreadsheets/d/…`（スプレッドシートを貼ったらシート方式に直行）。形式が違えば `text-xs text-red-600`「Google フォームまたはスプレッドシートの URL を入力してください」。
- 折りたたみ「回答スプレッドシートの URL（任意）」の中: 「フォームの「回答」タブ → スプレッドシートに表示 → 共有 → 上のアドレスを閲覧者で追加。設問の種類は列から推定します（あとで変更できます）。」
- SA メールは `getGoogleConfig(orgId)`。未設定なら 2 のカードを `<Banner tone="error">Google 連携が設定されていません。管理者に連絡してください。</Banner>` に置き換え、「登録する」を `disabled`。
- コピーは `Copy` → `Check`（`#16a34a`）に 1.5 秒だけ変える。

### 5.2 検証結果カード

| 状態 | 表示 |
|---|---|
| 検証中 | `<Banner tone="info">` ＋ `Loader2 animate-spin`「確認しています…（数秒かかります）」。入力は `disabled` |
| 成功（Forms API） | `<Banner tone="success">` `CheckCircle2`「フォームに接続しました（Forms API）」＋ `text-xs`「設問 {q} · 回答 {r} ·「{formTitle}」」 |
| 成功（シート推定） | `<Banner tone="warning">` `AlertTriangle`「回答スプレッドシートから読み込みました」＋「列 {c} · 行 {r} · 設問の種類は推定です。3 で確認してください」＋ 小リンク「フォーム本体も共有すると、設問と選択肢を正確に取り込めます」 |
| 失敗 | `<Banner tone="error">` ＋ `whitespace-pre-wrap` の文言（§5.6）＋ `<Button size="sm" variant="secondary">もう一度確認</Button>` |

### 5.3 設問の確認（マッピング）

- 行 `flex items-start gap-2 py-2` ＋ `style={{ borderBottom:'1px solid var(--color-gray-100)' }}`: 左は見出し（Forms API 由来は設問文、シート由来は列見出し）`text-sm truncate flex-1 min-w-0`、右は `<SelectInput style={{ width: 136 }}>`。
- select の選択肢: 自動 / 記述式 / 段落 / ラジオボタン / チェックボックス / プルダウン / 均等目盛 / 評価 / 選択式グリッド / チェックボックスグリッド / 日付 / 時刻 / ファイル / 回答者名として使う / 表示しない（= `ColumnOverride`）。
- Forms API 由来は種類が確定しているので select は `disabled`（`text-gray-500`）。変えられるのは「表示しない」だけ。
- シート推定は「自動」＋ `text-xs text-gray-400` に推定根拠とサンプル: 「例: 1年 / 2年 / 2年」「異なり値 3 · 選択肢として扱います」「「, 」を含む値が 60% · 複数選択」「数値 1〜5」「日付形式」「Drive の URL」。
- タイムスタンプ列・メール列は select を出さず `<Badge tone="gray">回答日時</Badge>` /「回答者（メール）」。メール列が無ければ `text-xs text-gray-500`「メールアドレスの列がないため、回答者は「回答 #n」と表示されます」。
- グリッド自動結合: 見出しが `{質問} [{行}]` の列群は 1 行にまとめ、右に `<Chip selected>結合 {k} 列</Chip>`（タップで分解＝個別の単一選択に戻す）。
- 複数選択の注意（該当時）`text-xs` 色 `#b45309`「選択肢そのものに「, 」が含まれていると正しく分割できません。ラジオボタンに変えるか、フォーム本体を共有して Forms API で取り込んでください。」
- 設問が 5 件以上なら初期は折りたたみ `<button className="text-sm text-blue-600">{n} 件の設問を確認 ▾</button>`。
- 種類を変えるたびに `previewGoogleForm`（`columnOverrides` 付き）を再実行し、サンプルを更新する（500ms デバウンス）。

### 5.4 アプリでの扱い

- タイトル（必須・100 文字・フォーム名で自動入力）、説明、締切（表示と締切間近判定にのみ使う。`text-xs text-gray-500`「Google フォーム側の受付は自動では止まりません」）、送信先、結果の閲覧者、匿名で集計（`text-xs text-gray-500`「Google 側にはメールが残ります」）、新着回答を通知（同期で増えたときに検知）、登録時に送信先へ通知。
- 「回答済み判定」`<Segmented>`:
  - 自己申告 —「メンバーが「回答済みにする」を押したときに回答済みになります」
  - メール一致 —「回答のメールアドレスとメンバーのメールが一致したら回答済みにします」（メール列があるときだけ選べる）

### 5.5 登録・編集・再同期

- 「登録する」→ `registerGoogleForm` → 一覧へ（受付中フィルタ、該当カードをハイライト）＋ `toast('登録しました。送信先に通知を送りました')`（通知 OFF なら「登録しました」）。失敗は `<Banner tone="error">登録できませんでした</Banner>` ＋ `whitespace-pre-wrap` の詳細。
- 編集（一覧 `⋯`「列と設問の設定」/ 結果 `⋯`）: 同じ画面をプリフィルで開き、ヘッダー右は「保存」。URL を変えたときだけ再検証する。保存後 `toast('保存しました。次の同期から反映されます')`。
- 列が消えた / 見つからない設問は行頭に `AlertTriangle w-4 h-4` 色 `#b45309` ＋ `text-xs`「シートに見つかりません（集計には残ります）」。
- 「設問を再取得」（Forms API のみ）: 定義を取り直し、`gf.forms_question_id` 一致で設定を引き継ぐ。差分を `toast('設問を {a} 件追加、{b} 件削除しました')`。

### 5.6 エラー文言（`previewGoogleForm` / `syncGoogleForm` 共通。`{email}` は SA アドレス）

| 事象 | 文言 |
|---|---|
| URL 形式 | Google フォーム / スプレッドシートの URL の形式が正しくありません |
| SA 未設定 | Google 連携が設定されていません。管理者に連絡してください |
| Forms 403（シート未指定） | フォームにアクセスできません。\n"{email}" を共同編集者として追加してください。\n共有直後は反映まで数分かかることがあります。\n\n代わりに回答スプレッドシートを共有することもできます |
| Sheets 403 | 回答スプレッドシートにアクセスできません。\n"{email}" に閲覧者として共有してください。\n共有直後は反映まで数分かかることがあります |
| Sheets 404 | 回答スプレッドシートが見つかりません。\nURL の "/spreadsheets/d/" 以降の ID を確認し、"{email}" に閲覧者として共有してください |
| シート名不一致 | 回答シート「{sheet_title}」が見つかりません。シート名を変えた場合は URL を登録し直してください |
| gid 不一致 | URL の gid に対応するシートがありません。gid を外すと「フォームの回答」シートを自動で選びます |
| ヘッダー無し | 回答シートにヘッダー行が見つかりません。フォームと連携したスプレッドシートを指定してください |
| API 無効 / スコープ不足 / 認証失敗 | Google 連携の設定に問題があります（{理由}）。管理者に連絡してください |
| 429 | Google API の利用制限に達しました。しばらくしてから再度お試しください |
| 5xx | Google のサーバーが一時的に応答しません。しばらくしてから再度お試しください |
| タイムアウト | Google への接続がタイムアウトしました（15 秒）。回答数が多い場合は時間をおいて再度お試しください |

### 5.7 状態

| 状態 | 表示 |
|---|---|
| URL 未入力 | 2〜4 を `opacity-50 pointer-events-none`、「登録する」`disabled` |
| 検証中 | 入力 `disabled`、「確認しています…」 |
| オフライン | `<Banner tone="warning" action={再試行}>オフラインのため確認できません</Banner>` |
| 中断（戻る） | 確認を出さずに閉じる（入力は保存しない。Google 登録は数十秒の作業なので確認の摩擦の方が大きい） |

---

## 6. 共有 / リンク

`<BottomSheet title="共有">`（ビルダーの「共有」、一覧・結果の「リンクをコピー」、公開直後の導線から開く）:

```
┌──────────────────────────────────────────┐
│ 共有                                   ✕ │
│ 回答リンク（ログイン不要）                  │
│ ┌────────────────────────────────────┐   │
│ │ https://…/?survey=abc123           │⧉ │
│ └────────────────────────────────────┘   │
│ [ リンクをコピー ]  [ 共有… ]              │
│ このリンクを知っている人なら誰でも回答できます │
│ 回答時にお名前の入力をお願いします           │
└──────────────────────────────────────────┘
```

- リンクは `buildPublicUrl(survey.public_token)`。未発行なら `getShareLink` を呼んでから表示（取得中は `<Spinner />`）。
- 「共有…」は `navigator.share` がある環境だけ表示。無い環境では出さない。
- コピー成功 `toast('リンクをコピーしました')`。`navigator.clipboard` が使えない環境ではリンク欄を選択状態にし、`text-xs text-gray-500`「長押ししてコピーしてください」。
- `allow_public_response` が OFF: リンク欄の代わりに `<Banner tone="info" action={<Button size="sm" variant="subtle">公開リンクを有効にする</Button>}>公開リンクでの回答は OFF です。アプリ内のメンバーだけが回答できます。</Banner>`（can_edit のときだけ action を出す）。
- Google 型: 「Google フォームの回答リンク」を表示し、コピー対象は `google_form.form_url`（`/edit` は `/viewform` に変換）。併せて `<Button variant="secondary" icon={<ExternalLink className="w-4 h-4"/>}>フォームを開く</Button>`。
- 下書きのとき: `<Banner tone="warning">まだ公開していません。公開するとリンクから回答できるようになります。</Banner>` ＋「公開する」ボタン。

---

## 7. 設定シート

ビルダーヘッダーの `Settings`、一覧 `⋯`「設定」から。`<BottomSheet title="設定" maxHeight="90vh">`。グループ見出し `text-xs text-gray-500`、行は `<Toggle label hint>` か `<Field label hint>`。**フッターは無し**（変更は即自動保存。ヘッダーの保存状態に反映）。

| グループ | 行 | 既定 | 補足文言 |
|---|---|---|---|
| 回答の受付 | 回答を受け付ける（Toggle → `accepting_responses`） | ON | OFF にすると一覧では「受付終了」と表示されます |
| | 締切日時（`<input type="datetime-local">` ＋ `<IconButton label="締切を消す">`） | なし | 締切を過ぎると自動で受付を終了します。過去の日時を入れると `text-xs text-red-600`「過去の日時です。公開するとすぐに受付終了になります」 |
| 回答方法 | アプリ内で回答を受け付ける（`allow_app_response`） | ON | 送信先のメンバーがアプリから回答できます |
| | 公開リンクで回答を受け付ける（`allow_public_response`） | ON | ログイン不要のリンクで団体外の人も回答できます |
| | メールアドレスも入力してもらう（`collect_email`） | OFF | 公開リンクの回答で、同じメールアドレスからの重複を防げます |
| 回答者 | 1 人 1 回まで（`limit_one_response`） | ON | アプリ内はアカウント、公開リンクは端末（とメールアドレス）で判定します |
| | 送信後の編集を許可（`allow_edit_after_submit`） | ON | 締切まで自分の回答を直せます |
| | 送信先（`<Segmented>`「全員」「指定メンバー」→ メンバー選択シート §7.1） | 全員 | 一覧に表示する相手と、未回答者の集計対象になります |
| 表示 | 進捗バーを表示（`show_progress`） | ON | セクションが 2 つ以上のときに表示されます |
| | 設問の順番をシャッフル（`shuffle_questions`） | OFF | セクション内の順番をランダムにします（分岐のある設問は固定されます） |
| | 送信後のメッセージ（`<TextArea>`、`confirmation_message`） | 回答を送信しました。ありがとうございました。 | — |
| 結果 | 結果の閲覧者（「あなた ＋ {n} 人」→ 閲覧者シート §7.2） | 自分のみ | 団体の管理者はいつでも見られます |
| | 匿名で集計する（`anonymous_results`） | OFF | 結果・表・出力に回答者名を出しません（重複の判定にだけ使います）。回答が 1 件以上あるときは `disabled` ＋「回答が集まった後は変更できません」 |
| | 回答者に集計を公開（`show_summary_to_respondents`） | OFF | 回答した人が「質問ごと」の集計を見られます（名前と自由記述は表示しません） |
| 通知 | 新着回答を通知（`notify_on_response`） | OFF | 作成者と閲覧者に通知します（1 時間に 1 回にまとめます） |
| Google 連携（google_form のみ） | フォーム URL / スプレッドシート URL の表示＋「変更」、「列と設問の設定」、「今すぐ同期」 | — | — |

### 7.1 メンバー選択シート（送信先）

`<BottomSheet title="送信先を選ぶ">`。右上に `<button className="text-sm text-blue-600">全選択 / 全解除</button>`。検索 `<TextInput placeholder="名前で検索">`。既存の学科・役割フィルタ（`useMemberFilter`）があればその下に。行 `<label className="flex items-center gap-3 px-4 py-3" style={{minHeight:44, borderBottom:'1px solid var(--color-gray-100)'}}>` ＋ `<input type="checkbox" className="w-5 h-5">` ＋ `<Avatar>` ＋ 名前。フッター `<Button variant="primary" full>決定（{n} 人）</Button>`。0 人で決定したら送信先を「全員」に戻し `toast('全員に送信します')`。

### 7.2 閲覧者シート

`<BottomSheet title="結果の閲覧者">`。自団体メンバーの後に、接続団体を `<div className="bg-gray-50 px-4 py-2 text-xs text-gray-500 flex items-center gap-1">` ＋ `Building2 w-3 h-3 text-purple-500` ＋ 団体名 の見出しでグループ化。作成者自身は常に含まれるため一覧に出さない。フッター「保存（{n} 人）」→ `updateViewers` → `toast('閲覧者を更新しました')`。

---

## 8. 通知文言

| 契機 | type | タイトル | 本文 | link |
|---|---|---|---|---|
| 公開・Google 登録（送信先 − 作成者） | `survey` | 新しいアンケート | 「{title}」が公開されました{締切あり: ・締切 {M/D HH:mm}} | `survey:<id>` |
| リマインド（未回答者） | `survey` | 回答のお願い | 「{title}」の回答がまだです{締切あり: ・締切 {M/D HH:mm}} | `survey:<id>` |
| 締切 24 時間前の自動リマインド（未回答者。締切があるフォームのみ） | `survey` | 締切が近づいています | 「{title}」の締切は {M/D HH:mm} です | `survey:<id>` |
| 新着回答（`notify_on_response` ON。作成者＋閲覧者、1 時間集約） | `survey_response` | 新しい回答 | 「{title}」に新しい回答が {n} 件あります | `survey-results:<id>` |
| 締切（作成者） | `survey_response` | 受付を終了しました | 「{title}」の受付が締切時刻になりました（回答 {n} 件） | `survey-results:<id>` |

- `Notifications.tsx` の `getIcon` は `survey` / `survey_response` とも `ClipboardList`。
- 回答を送信したら、その アンケートの未読 `survey` 通知を既読にする（既存の `onSurveyResponded` 経路）。

---

## 9. 実装メモ（共有ファイルへ必要な差分）

1. `aggregate.applyFilters` は現在すべての条件を AND で評価する。§4.2 の「同一設問内は OR」を満たすため、`itemId` でグループ化し **グループ内は `some`、グループ間は `every`** に変更する。
2. 各設問カードの集計は `applyFilters(schema, responses, filters.filter(f => f.itemId !== item.id))` を使う（自設問はフル分布）。ゴーストバーは `filters` なしの集計を同時に計算して渡す。
3. `summarizeQuestion` の `counts` のうち `other === true` の行は、結果画面で「その他・選択肢にない回答」の小見出しの下にまとめる（Google 由来の未知ラベル・公開後に改名された旧ラベルがここに入る）。
4. 新着検知は `listResponses(..., { limit: 1 })` の `total` 比較で行う（差分取得 API は作らない）。
5. `font-bold` は既定テーマでは効かない（themes.css にしか定義がない）。太字は必ず inline `fontWeight`。
6. `ToastHost` は `SurveyApp` のルート直下に 1 つだけ置く（シートやモーダルのパネル内に置かない）。

### 9.1 実装時に確定した仕様変更（2026-09-14）

1. **「回答済み判定」の選択（自己申告 / メール一致）は廃止**。Google フォーム型の `has_responded` は、
   回答の `respondent_email` と団体メンバーの email が一致するかで**自動判定**する（Edge が実施）。
   メールを収集していないフォームでは誰も「回答済み」にならず、その場合は一覧・ホームカードとも
   「未回答」バッジを出さない（全員が未回答扱いで表示される誤解を避ける）。
   自己申告ボタンは、押した本人以外には意味が無く、回答の実体とも結び付かないため採用しない。
2. **「登録時に送信先へ通知」は `settings.notify_on_publish`（既定 true）として追加**。
   公開（publish）と Google フォーム登録の両方に効く。API は `notified`（通知した人数）を返すので、
   トーストは `notified > 0` なら「登録しました。送信先 {n} 人に通知を送りました」、
   0 なら「登録しました」とする（§5.5）。
3. **`legacy_schedule` の列（○△×）は `effectiveColumns()` で補う**。旧 KV 移行以外の経路で作られた
   場合に `columns` が空になるため、描画・集計・書き出しは必ずこのヘルパーを通す。
4. **書き出しは `ExportOptions`**（`includeNames` / `includeSummarySheet` / `nonRespondents`）を受ける。
   匿名アンケートでは `includeNames` の指定に関わらず氏名・メールを出さず、「回答 1」「回答 2」に置き換える。

## 10. 段階リリース

| 段階 | 含むもの |
|---|---|
| P1（最初のリリース） | §1 一覧・ホームカード / §2 ビルダー（テンプレ・分岐・自動保存・公開）/ §3 回答（アプリ内・公開・編集）/ §4.1〜4.3・4.5・4.6・4.8・4.11 の結果（質問ごと・回答者ごと・表・出力・クロスフィルタ）/ §5 Google 登録と同期 / §6 共有 / §7 設定 / §8 通知 |
| P2（P1 の安定後） | §4.4 比較軸 / §4.7 新着ピルの自動ポーリング / §2.9 のドラッグ並べ替え / §4.3 のヒートマップ以外のグラフ改良（日別・時間帯ヒストグラム）/ §2.13 の 409 競合シート |

P2 を落としても機能は完結する（比較軸なし＝絞り込みで代替、ポーリングなし＝「更新」ボタンで代替、DnD なし＝↑↓ で代替）。

## 11. 要件トレーサビリティ

| ブリーフ要件 | 本書の該当 |
|---|---|
| native / google_form を同じ画面で一元管理・集計 | §1.3 同一一覧・§4 同一結果画面・§4.9 差分・§5 |
| 12 設問タイプ ＋ 非設問 3 種 | §2.4 / §2.5 / §3.2 / §4.3 |
| セクションと分岐（次へ / 指定 / 送信） | §2.8 / §3.3 / §2.10 経路表示 |
| 必須・説明・シャッフル・検証・グリッド各行必須・列ごと 1 回 | §2.3 / §2.6 / §2.7 / §3.2 / §3.5 |
| 受付・締切・1 人 1 回・送信後編集・進捗・設問シャッフル・確認文・送信先・閲覧者（他団体可）・匿名・回答者へ公開・新着通知 | §7（全項目） |
| アプリ内・公開リンクの 2 経路（名前必須・端末で編集トークン） | §3.1 / §3.9 |
| 質問ごと / 回答者ごと / 表 / クロス集計 / CSV・Excel / 同期・シートを開く | §4.2〜§4.9 |
| 自動保存・公開・締切・削除・複製 | §2.13 / §2.11 / §1.3 |
| 通知・ホームの未回答カード | §8 / §1.1 |
| 共有 / リンク | §6 |