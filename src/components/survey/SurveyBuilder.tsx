/**
 * アンケート ビルダー（UX 仕様 §2 / フロント契約 §3）
 *
 * 構成: FullScreenView（ヘッダー = ViewHeader / 本文 = タイトル・セクション・設問 / フッター = 公開・設定・共有）
 *   - 設問 1 件の編集は builder/ItemEditor.tsx に委譲（展開は常に 1 つ = フォーカスモード）。
 *   - 自動保存 2.5 秒デバウンス、visibilitychange(hidden) / pagehide / アンマウントで keepalive flush。
 *   - オフラインは localStorage に退避し、'online' で再送。
 *
 * 絶対規則（必読）:
 *  - 収録済み Tailwind クラスのみ（太字・サイズ・amber・絶対位置・.5 系余白は inline style）。
 *  - history.pushState / history.back() を呼ばない。全画面/シートは useBackButtonClose / useAnimatedModal に委譲。
 *    ハードウェア戻るで ConfirmDialog を出さない（戻る＝閉じる。未保存は keepalive flush と退避で守る）。
 *  - window.scrollTo は無効（Dashboard のオーバーレイがスクローラ）。element.scrollIntoView を使う。
 *  - alert / confirm / prompt を使わない（toast / ConfirmDialog）。通信は api.ts のみ。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle, Check, ChevronDown, CircleDot, CloudOff, Copy, Eye, Heading, Loader2,
  MoreVertical, Plus, Settings as SettingsIcon, Share2, SquareStack, Trash2,
} from 'lucide-react';
import {
  Badge, Banner, BottomSheet, Button, COLORS, Card, Field, FullScreenView, IconButton, InlineInput,
  Segmented, SelectInput, TextArea, TextInput, ViewHeader, copyToClipboard, toast,
} from './ui';
import { ConfirmDialog } from '../ConfirmDialog';
import { useBackButtonClose } from '../../hooks/useBackButtonClose';
import {
  ApiError, buildPublicUrl, deleteSurvey, duplicateSurvey, getShareLink, publishSurvey, updateSurvey,
  updateViewers, type UpdateSurveyBody,
} from './api';
import {
  ITEM_TYPE_META, allItems, allQuestions, defaultItem, defaultOption, defaultSection, isBlockType,
  isQuestionType, newId, parseYouTubeId, questionNumbers,
  type ItemType, type Survey, type SurveyItem, type SurveySchema, type SurveySection, type SurveySettings,
} from './schema';
import { ItemEditor } from './builder/ItemEditor';
import { TypePickerSheet, loadRecentTypes, pushRecentType } from './builder/TypePickerSheet';
import { SettingsSheet } from './builder/SettingsSheet';
import { PublishSheet, type PublishIssue, type SettingsFocusGroup } from './builder/PublishSheet';
import { ShareSheet } from './builder/ShareSheet';
import { ViewersDialog } from './builder/ViewersDialog';
import { RespondFlow } from './RespondFlow';

// ============================================================
// props（フロント契約 §3）
// ============================================================
export interface SurveyBuilderProps {
  organizationId: string;
  organizationName: string;
  currentUserId: string;
  survey: Survey;
  members: { id: string; name: string }[];
  crossOrgMemberGroups: { organizationName: string; members: { id: string; name: string }[] }[];
  onClose: (latest: Survey) => void;
  onPublished: (survey: Survey) => void;
  onSaved?: (survey: Survey) => void;
  onDeleted?: (surveyId: string) => void;
}

// ============================================================
// 保存状態 / 退避（フックより前に置く＝ TDZ 対策）
// ============================================================
type SaveState = 'saved' | 'saving' | 'dirty' | 'offline' | 'error';
const BACKOFF = [2000, 4000, 8000];
const SAVE_DEBOUNCE = 2500;

const stashKey = (surveyId: string) => `kw-survey-builder-stash:${surveyId}`;

interface BuilderStash { at: string; body: UpdateSurveyBody }

function readStash(surveyId: string): BuilderStash | null {
  try {
    const raw = localStorage.getItem(stashKey(surveyId));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const s = parsed as BuilderStash;
    return s.body ? s : null;
  } catch { return null; }
}
function writeStash(surveyId: string, body: UpdateSurveyBody): void {
  try { localStorage.setItem(stashKey(surveyId), JSON.stringify({ at: new Date().toISOString(), body })); } catch { /* noop */ }
}
function clearStash(surveyId: string): void {
  try { localStorage.removeItem(stashKey(surveyId)); } catch { /* noop */ }
}

function isOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function payloadOf(s: Survey): UpdateSurveyBody {
  return { title: s.title, description: s.description, schema: s.schema, settings: s.settings };
}

/** サーバーの最新メタ（updated_at / status / response_count …）だけ取り込み、編集中の内容は手元を優先する */
function mergeServer(local: Survey, server: Survey): Survey {
  return { ...server, title: local.title, description: local.description, schema: local.schema, settings: local.settings };
}

function normalizeSurvey(s: Survey): Survey {
  const sections = (s.schema && s.schema.sections && s.schema.sections.length)
    ? s.schema.sections.map((sec) => ({ ...sec, items: sec.items || [] }))
    : [defaultSection(0)];
  return { ...s, description: s.description || '', schema: { ...(s.schema || { version: 2 }), version: 2, sections } };
}

function isUntouchedDraft(s: Survey): boolean {
  if (s.status !== 'draft') return false;
  if (s.title.trim() || (s.description || '').trim()) return false;
  return allItems(s.schema).length === 0;
}

// ============================================================
// スキーマ操作（純関数）
// ============================================================
interface ItemPos { sectionIndex: number; index: number }

function findPos(schema: SurveySchema, itemId: string): ItemPos | null {
  const sections = schema.sections || [];
  for (let si = 0; si < sections.length; si++) {
    const idx = (sections[si].items || []).findIndex((it) => it.id === itemId);
    if (idx >= 0) return { sectionIndex: si, index: idx };
  }
  return null;
}

function cloneSections(schema: SurveySchema): SurveySection[] {
  return (schema.sections || []).map((s) => ({ ...s, items: [...(s.items || [])] }));
}

function replaceItem(schema: SurveySchema, item: SurveyItem): SurveySchema {
  const pos = findPos(schema, item.id);
  if (!pos) return schema;
  const sections = cloneSections(schema);
  sections[pos.sectionIndex].items[pos.index] = item;
  return { ...schema, sections };
}

function insertItem(schema: SurveySchema, sectionIndex: number, index: number, item: SurveyItem): SurveySchema {
  const sections = cloneSections(schema);
  const si = Math.max(0, Math.min(sectionIndex, sections.length - 1));
  const target = sections[si];
  const at = Math.max(0, Math.min(index, target.items.length));
  target.items.splice(at, 0, item);
  return { ...schema, sections };
}

function removeItem(schema: SurveySchema, itemId: string): SurveySchema {
  const pos = findPos(schema, itemId);
  if (!pos) return schema;
  const sections = cloneSections(schema);
  sections[pos.sectionIndex].items.splice(pos.index, 1);
  return { ...schema, sections };
}

/** 上下移動。セクションの端では隣のセクションへ移る */
function moveItem(schema: SurveySchema, itemId: string, dir: -1 | 1): SurveySchema {
  const pos = findPos(schema, itemId);
  if (!pos) return schema;
  const sections = cloneSections(schema);
  const from = sections[pos.sectionIndex];
  const origLen = from.items.length;
  const [item] = from.items.splice(pos.index, 1);
  if (dir < 0 && pos.index === 0) {
    if (pos.sectionIndex === 0) { from.items.splice(0, 0, item); return { ...schema, sections }; }
    const prev = sections[pos.sectionIndex - 1];
    prev.items.push(item);
    return { ...schema, sections };
  }
  if (dir > 0 && pos.index === origLen - 1) {
    if (pos.sectionIndex === sections.length - 1) { from.items.push(item); return { ...schema, sections }; }
    sections[pos.sectionIndex + 1].items.splice(0, 0, item);
    return { ...schema, sections };
  }
  from.items.splice(pos.index + dir, 0, item);
  return { ...schema, sections };
}

function duplicateItemValue(item: SurveyItem): SurveyItem {
  return {
    ...item,
    id: newId('q'),
    options: item.options ? item.options.map((o) => ({ ...o, id: newId('opt') })) : undefined,
    rows: item.rows ? item.rows.map((r) => ({ ...r, id: newId('row') })) : undefined,
    columns: item.columns ? item.columns.map((c) => ({ ...c, id: newId('col') })) : undefined,
    gf: undefined,
  };
}

function sectionDisplayTitle(s: SurveySection, index: number): string {
  return s.title && s.title.trim() ? s.title : `セクション ${index + 1}`;
}

// ============================================================
// 公開前の検証（UX §2.11）
// ============================================================
function collectIssues(survey: Survey, saveBlocked: boolean): PublishIssue[] {
  const issues: PublishIssue[] = [];
  const sections = survey.schema.sections || [];
  const sectionIds = new Set(sections.map((s) => s.id));
  const nums = questionNumbers(survey.schema);
  const questions = allQuestions(survey.schema);

  if (!survey.title.trim()) issues.push({ message: 'タイトルを入力してください' });
  if (questions.length === 0) issues.push({ message: '設問を 1 つ以上追加してください' });

  for (const item of allItems(survey.schema)) {
    const n = nums[item.id];
    const label = n ? `Q${n}` : (ITEM_TYPE_META[item.type]?.label || '表示ブロック');
    if (isQuestionType(item.type) && !item.title.trim()) {
      issues.push({ itemId: item.id, message: `${label}: 質問文を入力してください` });
    }
    if (item.type === 'single' || item.type === 'multiple' || item.type === 'dropdown') {
      const labels = (item.options || []).map((o) => o.label.trim()).filter(Boolean);
      if (labels.length === 0) issues.push({ itemId: item.id, message: `${label}: 選択肢を 1 つ以上入力してください` });
      if (new Set(labels).size !== labels.length) issues.push({ itemId: item.id, message: `${label}: 同じ選択肢が重複しています` });
      for (const o of item.options || []) {
        if (o.goto && o.goto !== 'next' && o.goto !== 'submit' && !sectionIds.has(o.goto)) {
          issues.push({ itemId: item.id, message: `${label}: 移動先のセクションがありません` });
          break;
        }
      }
    }
    if (item.type === 'grid_single' || item.type === 'grid_multiple') {
      const rows = (item.rows || []).filter((r) => r.label.trim()).length;
      const cols = (item.columns || []).filter((c) => c.label.trim()).length;
      if (rows === 0 || cols === 0) issues.push({ itemId: item.id, message: `${label}: 行と列をそれぞれ 1 つ以上入力してください` });
    }
    if (item.type === 'multiple' && item.min_select !== undefined && item.max_select !== undefined && item.min_select > item.max_select) {
      issues.push({ itemId: item.id, message: `${label}: 最小選択数が最大選択数を超えています` });
    }
    if (item.type === 'linear_scale' && (item.scale_min ?? 1) >= (item.scale_max ?? 5)) {
      issues.push({ itemId: item.id, message: `${label}: 最小値が最大値以上です` });
    }
    if (item.type === 'video_block' && !parseYouTubeId(item.video_url || '')) {
      issues.push({ itemId: item.id, message: `${label}: YouTube の URL が正しくありません` });
    }
  }

  sections.forEach((s, i) => {
    if (s.next && s.next !== 'next' && s.next !== 'submit' && !sectionIds.has(s.next)) {
      issues.push({ message: `セクション ${i + 1}: 移動先のセクションがありません` });
    }
  });

  if (survey.settings.deadline && Date.parse(survey.settings.deadline) <= Date.now()) {
    issues.push({ message: '締切が過去の日時です' });
  }
  if (saveBlocked) issues.push({ message: '保存が完了してから公開できます' });

  return issues;
}

// ============================================================
// テンプレート（UX §2.14）
// ============================================================
type TemplateKey = 'attendance' | 'satisfaction' | 'opinion' | 'roster' | 'shift' | 'blank';

interface TemplateResult { items: SurveyItem[]; settings?: Partial<SurveySettings> }

function q(type: ItemType, title: string, patch: Partial<SurveyItem> = {}): SurveyItem {
  return { ...defaultItem(type), title, ...patch };
}
function opts(labels: string[]) {
  return labels.map((l) => defaultOption(l));
}

function buildTemplate(key: TemplateKey): TemplateResult {
  switch (key) {
    case 'attendance':
      return {
        items: [
          q('single', '参加しますか？', { required: true, options: opts(['参加する', '不参加', '未定']) }),
          q('multiple', '参加できる日', { options: [defaultOption('')] }),
          q('long_text', '連絡事項があれば'),
        ],
      };
    case 'satisfaction':
      return {
        items: [
          q('rating', '全体の満足度', { required: true, rating_max: 5, rating_icon: 'star' }),
          q('linear_scale', 'また参加したいですか', { scale_min: 1, scale_max: 5, scale_min_label: '思わない', scale_max_label: '思う' }),
          q('multiple', '良かった点', { options: opts(['内容', '運営', '時間', '場所', '交流']) }),
          q('long_text', '改善してほしい点'),
        ],
        settings: { anonymous_results: true },
      };
    case 'opinion':
      return {
        items: [
          q('dropdown', 'カテゴリ', { options: opts(['活動', '会計', '広報', 'その他']) }),
          q('long_text', '内容', { required: true }),
        ],
        settings: { anonymous_results: true },
      };
    case 'roster':
      return {
        items: [
          q('short_text', '氏名', { required: true }),
          q('short_text', '学籍番号', { validation: { kind: 'number', integer: true } }),
          q('short_text', 'メールアドレス', { validation: { kind: 'email' } }),
          q('short_text', '電話番号'),
        ],
        settings: { limit_one_response: true, allow_edit_after_submit: true },
      };
    case 'shift':
      return {
        items: [
          q('grid_single', '参加できる時間帯', {
            rows: [{ id: newId('row'), label: '9/20' }, { id: newId('row'), label: '9/21' }],
            columns: [{ id: newId('col'), label: '午前' }, { id: newId('col'), label: '午後' }, { id: newId('col'), label: '終日' }],
          }),
          q('multiple', '持って来られる物', { options: [defaultOption('')] }),
        ],
      };
    default:
      return { items: [] };
  }
}

const TEMPLATES: { key: TemplateKey; label: string }[] = [
  { key: 'attendance', label: '出欠確認' },
  { key: 'satisfaction', label: '満足度アンケート' },
  { key: 'opinion', label: '意見・要望' },
  { key: 'roster', label: '名簿・連絡先' },
  { key: 'shift', label: '持ち物・シフト希望' },
  { key: 'blank', label: '白紙' },
];

// ============================================================
// 保存状態の表示（UX §2.1）
// ============================================================
function SaveStateView({ state, onRetry }: { state: SaveState; onRetry: () => void }) {
  if (state === 'error') {
    return (
      <button type="button" className="inline-flex items-center gap-1 text-xs" style={{ color: COLORS.danger }} onClick={onRetry}>
        <AlertCircle className="w-3 h-3" />
        保存に失敗・タップで再試行
      </button>
    );
  }
  if (state === 'saving') {
    return <span className="inline-flex items-center gap-1 text-xs text-gray-500"><Loader2 className="w-3 h-3 animate-spin" />保存中…</span>;
  }
  if (state === 'offline') {
    return <span className="inline-flex items-center gap-1 text-xs" style={{ color: COLORS.warning }}><CloudOff className="w-3 h-3" />オフライン・接続後に保存します</span>;
  }
  if (state === 'dirty') {
    return <span className="text-xs text-gray-500">未保存</span>;
  }
  return <span className="inline-flex items-center gap-1 text-xs text-gray-500"><Check className="w-3 h-3" style={{ color: COLORS.success }} />保存済み</span>;
}

function MenuRow({ icon, label, onClick, tone }: { icon?: React.ReactNode; label: string; onClick: () => void; tone?: 'red' }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`w-full text-left px-4 py-3 rounded-lg flex items-center gap-3 transition-colors ${tone === 'red' ? 'text-red-600 hover:bg-red-50' : 'text-gray-900 hover:bg-gray-50'}`}
      style={{ minHeight: 44 }}
    >
      {icon}
      <span className="text-sm">{label}</span>
    </button>
  );
}

// ============================================================
// プレビュー（UX §2.10）— 自前の useBackButtonClose を持つ 2 枚目の全画面
// ============================================================
function BuilderPreview({ survey, onClose }: { survey: Survey; onClose: () => void }) {
  useBackButtonClose(true, onClose);
  const [channel, setChannel] = useState<'app' | 'public'>('app');
  const [path, setPath] = useState<string[]>([]);
  const [done, setDone] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');

  const handleRespondentChange = useCallback((v: { name: string; email: string }) => {
    setName(v.name);
    setEmail(v.email);
  }, []);

  const handleSectionChange = useCallback((info: { index: number; total: number; path: string[] }) => {
    setPath(info.path);
  }, []);

  const handleSubmit = useCallback(async () => { setDone(true); }, []);

  return (
    <FullScreenView
      zIndex={60}
      viewKey={`preview-${channel}`}
      header={<ViewHeader onBack={onClose} backLabel="編集に戻る" title={survey.title || '無題のアンケート'} subtitle="プレビュー" />}
    >
      <div className="px-4 py-4 space-y-3" style={{ maxWidth: 720, margin: '0 auto', paddingBottom: 32 }}>
        <Banner tone="warning">プレビュー — 回答は送信されません</Banner>
        <Segmented
          value={channel}
          onChange={(v) => { setChannel(v); setDone(false); }}
          options={[{ value: 'app', label: 'アプリ内' }, { value: 'public', label: '公開リンク' }]}
        />
        {path.length > 1 && (
          <p className="text-xs text-gray-500">{`経路: ${path.join(' → ')}`}</p>
        )}

        {done ? (
          <Card>
            <div className="space-y-3 text-center">
              <Check className="w-16 h-16 text-green-600 mx-auto" />
              <p className="text-sm text-gray-900 whitespace-pre-wrap">{survey.settings.confirmation_message}</p>
              <Button variant="primary" onClick={() => setDone(false)}>編集に戻る</Button>
            </div>
          </Card>
        ) : (
          <RespondFlow
            key={channel}
            schema={survey.schema}
            settings={survey.settings}
            mode="preview"
            submitting={false}
            navPlacement="inline"
            onSubmit={handleSubmit}
            onSectionChange={handleSectionChange}
            respondent={channel === 'public' ? {
              name,
              email,
              askName: true,
              askEmail: !!survey.settings.collect_email,
              onChange: handleRespondentChange,
            } : undefined}
          />
        )}
      </div>
    </FullScreenView>
  );
}

// ============================================================
// 本体
// ============================================================
export function SurveyBuilder({
  organizationId, organizationName, currentUserId, survey, members, crossOrgMemberGroups,
  onClose, onPublished, onSaved, onDeleted,
}: SurveyBuilderProps) {
  const surveyId = survey.id;

  // ---- props のコールバックは ref 経由（依存配列を安定させる）
  const onCloseRef = useRef(onClose); onCloseRef.current = onClose;
  const onPublishedRef = useRef(onPublished); onPublishedRef.current = onPublished;
  const onSavedRef = useRef(onSaved); onSavedRef.current = onSaved;
  const onDeletedRef = useRef(onDeleted); onDeletedRef.current = onDeleted;

  // ---- 編集中の内容
  const [draft, setDraft] = useState<Survey>(() => normalizeSurvey(survey));
  const draftRef = useRef(draft); draftRef.current = draft;

  // ---- 保存
  const [saveState, setSaveState] = useState<SaveState>('saved');
  const dirtyRef = useRef(false);
  const revRef = useRef(0);
  const retryRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  const touchedRef = useRef(false);
  const finalizedRef = useRef(false);
  const doSaveRef = useRef<(keepalive: boolean) => void>(() => { /* 初期化前は何もしない */ });

  // ---- 画面状態
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const expandedIdRef = useRef<string | null>(null); expandedIdRef.current = expandedId;
  const [openSectionId, setOpenSectionId] = useState<string | null>(null);
  const [sectionMenuId, setSectionMenuId] = useState<string | null>(null);
  const [errorItemId, setErrorItemId] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [typePickerOpen, setTypePickerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsFocus, setSettingsFocus] = useState<SettingsFocusGroup | null>(null);
  const [publishOpen, setPublishOpen] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [issues, setIssues] = useState<PublishIssue[]>([]);
  const [shareOpen, setShareOpen] = useState(false);
  const [viewersOpen, setViewersOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [pendingItemDelete, setPendingItemDelete] = useState<string | null>(null);
  const [pendingSectionDelete, setPendingSectionDelete] = useState<string | null>(null);
  const [confirmSurveyDelete, setConfirmSurveyDelete] = useState(false);
  const [descOpen, setDescOpen] = useState(false);
  const [hideTemplates, setHideTemplates] = useState(false);
  const [stashInfo, setStashInfo] = useState<BuilderStash | null>(() => readStash(survey.id));
  const [lastType, setLastType] = useState<ItemType>(() => {
    const recent = loadRecentTypes().filter((t) => !isBlockType(t));
    return recent[0] || 'single';
  });
  const lastTypeRef = useRef<ItemType>(lastType); lastTypeRef.current = lastType;

  const itemRefs = useRef<Record<string, HTMLDivElement | null>>({});

  // ============================================================
  // 保存エンジン
  // ============================================================
  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) { window.clearTimeout(timerRef.current); timerRef.current = null; }
  }, []);

  const scheduleSave = useCallback((delay: number = SAVE_DEBOUNCE) => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => { doSaveRef.current(false); }, delay);
  }, []);

  const doSave = useCallback(async (keepalive: boolean) => {
    if (!dirtyRef.current) return;
    clearTimer();
    const rev = revRef.current;
    const body = payloadOf(draftRef.current);
    if (isOffline()) { writeStash(surveyId, body); setSaveState('offline'); return; }
    setSaveState('saving');
    try {
      const res = await updateSurvey(organizationId, surveyId, body, keepalive);
      retryRef.current = 0;
      clearStash(surveyId);
      setStashInfo(null);
      const merged = mergeServer(draftRef.current, res.survey);
      draftRef.current = merged;
      setDraft(merged);
      if (onSavedRef.current) onSavedRef.current(merged);
      if (rev === revRef.current) {
        dirtyRef.current = false;
        setSaveState('saved');
      } else {
        setSaveState('dirty');
        scheduleSave();
      }
    } catch {
      writeStash(surveyId, body);
      if (isOffline()) { setSaveState('offline'); return; }
      setSaveState('error');
      const attempt = retryRef.current;
      if (attempt < BACKOFF.length) {
        retryRef.current = attempt + 1;
        scheduleSave(BACKOFF[attempt]);
      }
    }
  }, [organizationId, surveyId, clearTimer, scheduleSave]);

  doSaveRef.current = (keepalive: boolean) => { void doSave(keepalive); };

  const retrySave = useCallback(() => {
    retryRef.current = 0;
    dirtyRef.current = true;
    doSaveRef.current(false);
  }, []);

  /** 変更を反映して自動保存を予約する（すべての編集はここを通す） */
  const applyChange = useCallback((updater: (s: Survey) => Survey) => {
    touchedRef.current = true;
    const next = updater(draftRef.current);
    draftRef.current = next;
    setDraft(next);
    dirtyRef.current = true;
    revRef.current += 1;
    retryRef.current = 0;
    if (isOffline()) {
      clearTimer();
      writeStash(surveyId, payloadOf(next));
      setSaveState('offline');
      return;
    }
    setSaveState('dirty');
    scheduleSave();
  }, [surveyId, clearTimer, scheduleSave]);

  const patchSchema = useCallback((fn: (schema: SurveySchema) => SurveySchema) => {
    applyChange((s) => ({ ...s, schema: fn(s.schema) }));
  }, [applyChange]);

  const patchSettings = useCallback((next: SurveySettings) => {
    applyChange((s) => ({ ...s, settings: next }));
  }, [applyChange]);

  // ---- 退避の再送 / keepalive flush
  useEffect(() => {
    const onVisibility = () => { if (document.visibilityState === 'hidden') doSaveRef.current(true); };
    const onPageHide = () => { doSaveRef.current(true); };
    const onOnline = () => {
      if (dirtyRef.current || readStash(surveyId)) {
        dirtyRef.current = true;
        retryRef.current = 0;
        doSaveRef.current(false);
      }
    };
    const onOffline = () => {
      if (dirtyRef.current) { writeStash(surveyId, payloadOf(draftRef.current)); setSaveState('offline'); }
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [surveyId]);

  // ---- 閉じるときの後始末（未編集の下書きは削除 / 未保存は keepalive flush）
  const finalize = useCallback(() => {
    if (finalizedRef.current) return;
    finalizedRef.current = true;
    clearTimer();
    const s = draftRef.current;
    if (!touchedRef.current && isUntouchedDraft(s)) {
      dirtyRef.current = false;
      clearStash(surveyId);
      void deleteSurvey(organizationId, surveyId).catch(() => { /* 残っても一覧で消せる */ });
      if (onDeletedRef.current) onDeletedRef.current(surveyId);
      return;
    }
    doSaveRef.current(true);
    dirtyRef.current = false;
  }, [organizationId, surveyId, clearTimer]);

  const finalizeRef = useRef(finalize); finalizeRef.current = finalize;
  useEffect(() => () => { finalizeRef.current(); }, []);

  const handleClose = useCallback(() => {
    finalizeRef.current();
    onCloseRef.current(draftRef.current);
  }, []);

  // ============================================================
  // 設問の操作
  // ============================================================
  const scrollToItem = useCallback((itemId: string, block: ScrollLogicalPosition = 'nearest') => {
    window.setTimeout(() => {
      const el = itemRefs.current[itemId];
      if (el) el.scrollIntoView({ block });
    }, 80);
  }, []);

  const addItem = useCallback((type: ItemType, at?: ItemPos) => {
    const item = defaultItem(type);
    pushRecentType(type);
    if (!isBlockType(type)) setLastType(type);
    patchSchema((schema) => {
      if (at) return insertItem(schema, at.sectionIndex, at.index, item);
      const expanded = expandedIdRef.current;
      const pos = expanded ? findPos(schema, expanded) : null;
      if (pos) return insertItem(schema, pos.sectionIndex, pos.index + 1, item);
      const sections = schema.sections || [];
      const si = Math.max(0, sections.length - 1);
      return insertItem(schema, si, (sections[si]?.items || []).length, item);
    });
    setExpandedId(item.id);
    setOpenSectionId(null);
    scrollToItem(item.id);
  }, [patchSchema, scrollToItem]);

  const handleItemChange = useCallback((item: SurveyItem) => {
    patchSchema((schema) => replaceItem(schema, item));
  }, [patchSchema]);

  const handleDuplicateItem = useCallback((itemId: string) => {
    const schema = draftRef.current.schema;
    const pos = findPos(schema, itemId);
    if (!pos) return;
    const src = schema.sections[pos.sectionIndex].items[pos.index];
    const copy = duplicateItemValue(src);
    patchSchema((s) => insertItem(s, pos.sectionIndex, pos.index + 1, copy));
    setExpandedId(copy.id);
    scrollToItem(copy.id);
  }, [patchSchema, scrollToItem]);

  const removeItemNow = useCallback((itemId: string) => {
    const schema = draftRef.current.schema;
    const pos = findPos(schema, itemId);
    if (!pos) return;
    const item = schema.sections[pos.sectionIndex].items[pos.index];
    patchSchema((s) => removeItem(s, itemId));
    setExpandedId((prev) => (prev === itemId ? null : prev));
    toast('設問を削除しました', {
      actionLabel: '元に戻す',
      onAction: () => {
        patchSchema((s) => insertItem(s, pos.sectionIndex, pos.index, item));
        setExpandedId(item.id);
        scrollToItem(item.id);
      },
    });
  }, [patchSchema, scrollToItem]);

  const requestDeleteItem = useCallback((itemId: string) => {
    const s = draftRef.current;
    const hasResponses = (s.response_count || 0) > 0 && s.status !== 'draft';
    if (hasResponses) setPendingItemDelete(itemId);
    else removeItemNow(itemId);
  }, [removeItemNow]);

  const handleMoveItem = useCallback((itemId: string, dir: -1 | 1) => {
    patchSchema((schema) => moveItem(schema, itemId, dir));
    scrollToItem(itemId);
  }, [patchSchema, scrollToItem]);

  // ============================================================
  // セクションの操作
  // ============================================================
  const addSection = useCallback(() => {
    patchSchema((schema) => {
      const sections = cloneSections(schema);
      const expanded = expandedIdRef.current;
      const pos = expanded ? findPos(schema, expanded) : null;
      const at = pos ? pos.sectionIndex + 1 : sections.length;
      sections.splice(at, 0, defaultSection(sections.length));
      return { ...schema, sections };
    });
  }, [patchSchema]);

  const patchSection = useCallback((sectionId: string, patch: Partial<SurveySection>) => {
    patchSchema((schema) => ({
      ...schema,
      sections: (schema.sections || []).map((s) => (s.id === sectionId ? { ...s, ...patch } : s)),
    }));
  }, [patchSchema]);

  const moveSection = useCallback((sectionId: string, dir: -1 | 1) => {
    patchSchema((schema) => {
      const sections = cloneSections(schema);
      const i = sections.findIndex((s) => s.id === sectionId);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= sections.length) return schema;
      const tmp = sections[i];
      sections[i] = sections[j];
      sections[j] = tmp;
      return { ...schema, sections };
    });
  }, [patchSchema]);

  const duplicateSection = useCallback((sectionId: string) => {
    patchSchema((schema) => {
      const sections = cloneSections(schema);
      const i = sections.findIndex((s) => s.id === sectionId);
      if (i < 0) return schema;
      const src = sections[i];
      const copy: SurveySection = {
        ...src,
        id: newId('sec'),
        title: `${sectionDisplayTitle(src, i)}のコピー`,
        items: src.items.map((it) => duplicateItemValue(it)),
      };
      sections.splice(i + 1, 0, copy);
      return { ...schema, sections };
    });
  }, [patchSchema]);

  const mergeSectionWithPrevious = useCallback((sectionId: string) => {
    patchSchema((schema) => {
      const sections = cloneSections(schema);
      const i = sections.findIndex((s) => s.id === sectionId);
      if (i <= 0) return schema;
      sections[i - 1].items = [...sections[i - 1].items, ...sections[i].items];
      sections.splice(i, 1);
      return { ...schema, sections };
    });
    setOpenSectionId(null);
  }, [patchSchema]);

  const removeSectionNow = useCallback((sectionId: string) => {
    patchSchema((schema) => {
      const sections = cloneSections(schema);
      if (sections.length <= 1) return schema;
      const i = sections.findIndex((s) => s.id === sectionId);
      if (i < 0) return schema;
      const moved = sections[i].items;
      const into = i === 0 ? 1 : i - 1;
      sections[into].items = i === 0 ? [...moved, ...sections[into].items] : [...sections[into].items, ...moved];
      sections.splice(i, 1);
      return { ...schema, sections };
    });
    setOpenSectionId(null);
  }, [patchSchema]);

  const requestDeleteSection = useCallback((sectionId: string) => {
    const sections = draftRef.current.schema.sections || [];
    if (sections.length <= 1) { toast('セクションは 1 つ以上必要です', { tone: 'error' }); return; }
    const target = sections.find((s) => s.id === sectionId);
    if (target && target.items.length > 0) setPendingSectionDelete(sectionId);
    else removeSectionNow(sectionId);
  }, [removeSectionNow]);

  // ============================================================
  // テンプレート
  // ============================================================
  const applyTemplate = useCallback((key: TemplateKey) => {
    if (key === 'blank') { setHideTemplates(true); return; }
    const { items, settings } = buildTemplate(key);
    const before = draftRef.current;
    applyChange((s) => {
      const sections = cloneSections(s.schema);
      sections[0] = { ...sections[0], items: [...sections[0].items, ...items] };
      return { ...s, schema: { ...s.schema, sections }, settings: { ...s.settings, ...(settings || {}) } };
    });
    setHideTemplates(true);
    toast('テンプレートを適用しました', {
      actionLabel: '元に戻す',
      onAction: () => {
        applyChange((s) => ({ ...s, schema: before.schema, settings: before.settings }));
        setHideTemplates(false);
      },
    });
  }, [applyChange]);

  // ============================================================
  // 公開 / 共有 / 複製 / 削除
  // ============================================================
  const openPublish = useCallback(async () => {
    if (dirtyRef.current) await doSave(false);
    const blocked = dirtyRef.current;
    setIssues(collectIssues(draftRef.current, blocked));
    setPublishOpen(true);
  }, [doSave]);

  const runPublish = useCallback(async (copy: boolean) => {
    setPublishing(true);
    try {
      const res = await publishSurvey(organizationId, surveyId);
      const merged = mergeServer(draftRef.current, res.survey);
      draftRef.current = merged;
      setDraft(merged);
      let copied = false;
      if (copy) {
        let token = merged.public_token;
        if (!token) {
          try { token = (await getShareLink(organizationId, surveyId)).token; } catch { token = ''; }
        }
        if (token) copied = await copyToClipboard(buildPublicUrl(token));
      }
      setPublishOpen(false);
      toast(copied ? '公開してリンクをコピーしました' : '公開しました', { tone: 'success' });
      // finalize 済みにはしない: 親が閉じないケース（公開後も編集を続ける）でも
      // アンマウント時の keepalive flush が必ず走るようにする（未保存の取りこぼし防止）
      onPublishedRef.current(merged);
    } finally {
      setPublishing(false);
    }
  }, [organizationId, surveyId]);

  const handleDuplicateSurvey = useCallback(async () => {
    setMenuOpen(false);
    try {
      await duplicateSurvey(organizationId, surveyId);
      toast('複製しました（下書き）', { tone: 'success' });
      window.dispatchEvent(new Event('appRefresh'));
    } catch (e) {
      toast(e instanceof ApiError ? e.message : '通信できませんでした。しばらくしてからお試しください', { tone: 'error' });
    }
  }, [organizationId, surveyId]);

  const handleDeleteSurvey = useCallback(async () => {
    setConfirmSurveyDelete(false);
    try {
      await deleteSurvey(organizationId, surveyId);
      clearStash(surveyId);
      finalizedRef.current = true;
      dirtyRef.current = false;
      toast('削除しました', { tone: 'success' });
      if (onDeletedRef.current) onDeletedRef.current(surveyId);
      onCloseRef.current(draftRef.current);
    } catch (e) {
      toast(e instanceof ApiError ? e.message : '通信できませんでした。しばらくしてからお試しください', { tone: 'error' });
    }
  }, [organizationId, surveyId]);

  const handleSaveViewers = useCallback(async (ids: string[]) => {
    await updateViewers(organizationId, surveyId, ids);
    applyChange((s) => ({ ...s, settings: { ...s.settings, result_viewers: ids } }));
    toast('閲覧者を更新しました', { tone: 'success' });
  }, [organizationId, surveyId, applyChange]);

  const jumpToIssue = useCallback((itemId?: string) => {
    if (!itemId) { setSettingsFocus(null); setSettingsOpen(true); return; }
    setExpandedId(itemId);
    setErrorItemId(itemId);
    scrollToItem(itemId, 'center');
    window.setTimeout(() => setErrorItemId((prev) => (prev === itemId ? null : prev)), 4000);
  }, [scrollToItem]);

  const openSettingsGroup = useCallback((group: SettingsFocusGroup | null) => {
    setPublishOpen(false);
    setMenuOpen(false);
    setSettingsFocus(group);
    setSettingsOpen(true);
  }, []);

  // ============================================================
  // 派生値
  // ============================================================
  const sections = draft.schema.sections || [];
  const qNums = useMemo(() => questionNumbers(draft.schema), [draft.schema]);
  const sectionOptions = useMemo(
    () => sections.map((s, i) => ({ id: s.id, title: sectionDisplayTitle(s, i) })),
    [sections],
  );
  const totalItems = useMemo(() => allItems(draft.schema).length, [draft.schema]);
  const hasResponses = (draft.response_count || 0) > 0 && draft.status !== 'draft';
  const showTemplates = draft.status === 'draft' && totalItems === 0 && !hideTemplates;
  const isDraft = draft.status === 'draft';
  const isClosed = draft.status === 'closed';
  const pendingDeleteItemTitle = pendingItemDelete ? (allItems(draft.schema).find((it) => it.id === pendingItemDelete)?.title || '') : '';
  const pendingDeleteSection = pendingSectionDelete ? sections.find((s) => s.id === pendingSectionDelete) : undefined;

  return (
    <>
      <FullScreenView
        viewKey={`builder-${surveyId}`}
        header={
          <ViewHeader
            onBack={handleClose}
            title={draft.title.trim() || '無題のアンケート'}
            subtitle={<SaveStateView state={saveState} onRetry={retrySave} />}
            right={
              <>
                <IconButton label="プレビュー" onClick={() => setPreviewOpen(true)}><Eye className="w-5 h-5" /></IconButton>
                <IconButton label="その他の操作" onClick={() => setMenuOpen(true)}><MoreVertical className="w-5 h-5" /></IconButton>
              </>
            }
          />
        }
        footer={
          <div className="px-4 py-3 flex items-center gap-2">
            {isDraft || isClosed ? (
              <Button variant="primary" style={{ flex: 1 }} onClick={() => { void openPublish(); }}>公開</Button>
            ) : (
              <div className="flex-1 min-w-0 flex items-center gap-2">
                <Badge tone="green" icon={<CircleDot className="w-3 h-3" />}>受付中</Badge>
                {(draft.response_count || 0) > 0 && <span className="text-xs text-gray-500 truncate">{`回答 ${draft.response_count} 件`}</span>}
              </div>
            )}
            <Button variant="secondary" icon={<SettingsIcon className="w-4 h-4" />} onClick={() => openSettingsGroup(null)}>設定</Button>
            <Button variant="secondary" icon={<Share2 className="w-4 h-4" />} onClick={() => setShareOpen(true)}>共有</Button>
          </div>
        }
      >
        <div className="px-4 py-4 space-y-3" style={{ maxWidth: 720, margin: '0 auto', paddingBottom: 32 }}>
          {/* 端末に残っている未送信の変更 */}
          {stashInfo && (
            <Banner
              tone="warning"
              action={
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={() => {
                      const body = stashInfo.body;
                      applyChange((s) => ({
                        ...s,
                        title: body.title !== undefined ? body.title : s.title,
                        description: body.description !== undefined ? body.description : s.description,
                        schema: body.schema ? { ...body.schema, sections: body.schema.sections || s.schema.sections } : s.schema,
                        settings: body.settings ? { ...s.settings, ...body.settings } : s.settings,
                      }));
                      setStashInfo(null);
                    }}
                  >
                    復元する
                  </Button>
                  <Button size="sm" variant="subtle" onClick={() => { clearStash(surveyId); setStashInfo(null); }}>破棄</Button>
                </div>
              }
            >
              {`この端末に未送信の変更があります（${new Date(stashInfo.at).getMonth() + 1}/${new Date(stashInfo.at).getDate()} ${String(new Date(stashInfo.at).getHours()).padStart(2, '0')}:${String(new Date(stashInfo.at).getMinutes()).padStart(2, '0')}）`}
            </Banner>
          )}

          {/* 公開後の編集に関する注意（UX §2.12） */}
          {isClosed && <Banner tone="info">受付は終了しています。編集しても回答は再開しません。</Banner>}
          {!isDraft && !isClosed && hasResponses && (
            <Banner tone="info">{`回答が ${draft.response_count} 件あります。変更は保存と同時に反映されます。設問の削除やタイプの変更は集計に影響します。`}</Banner>
          )}

          {/* タイトルカード */}
          <Card>
            <div className="space-y-2">
              <InlineInput
                value={draft.title}
                placeholder="無題のアンケート"
                maxLength={100}
                enterKeyHint="next"
                autoFocus={isDraft && !draft.title.trim() && totalItems === 0}
                style={{ fontSize: 18, fontWeight: 700 }}
                onChange={(e) => applyChange((s) => ({ ...s, title: e.target.value }))}
              />
              {descOpen || draft.description ? (
                <TextArea
                  rows={2}
                  value={draft.description}
                  placeholder="回答者に表示される説明（任意）"
                  maxLength={1000}
                  onChange={(e) => applyChange((s) => ({ ...s, description: e.target.value }))}
                />
              ) : (
                <button type="button" className="text-sm text-gray-400 text-left" style={{ minHeight: 44 }} onClick={() => setDescOpen(true)}>
                  説明を追加（任意）
                </button>
              )}
            </div>
          </Card>

          {/* テンプレート */}
          {showTemplates && (
            <div className="bg-white rounded-xl p-4 shadow-sm space-y-2">
              <p className="text-sm text-gray-600">テンプレートから始める</p>
              <div className="flex gap-2 overflow-x-auto">
                {TEMPLATES.map((t) => (
                  <button
                    key={t.key}
                    type="button"
                    onClick={() => applyTemplate(t.key)}
                    className="inline-flex items-center gap-1 rounded-full border bg-white text-gray-700 border-gray-300 hover:bg-gray-50 transition-colors flex-shrink-0"
                    style={{ minHeight: 44, padding: '0 14px', fontSize: 13, fontWeight: 600 }}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* セクションと設問 */}
          {sections.map((section, si) => (
            <div key={section.id} className="space-y-3">
              {sections.length > 1 && (
                <div className="flex items-center gap-2 py-2">
                  <div className="flex-1 border-t border-gray-300" />
                  <button
                    type="button"
                    className="text-xs text-gray-500 truncate"
                    style={{ minHeight: 44, padding: '0 8px', maxWidth: 200 }}
                    onClick={() => setOpenSectionId((prev) => (prev === section.id ? null : section.id))}
                  >
                    {`セクション ${si + 1} / ${sections.length}「${sectionDisplayTitle(section, si)}」`}
                  </button>
                  <IconButton label="セクションの操作" onClick={() => setSectionMenuId(section.id)}><MoreVertical className="w-5 h-5" /></IconButton>
                  <div className="flex-1 border-t border-gray-300" />
                </div>
              )}

              {openSectionId === section.id && (
                <Card>
                  <div className="space-y-3">
                    <Field label="セクション名">
                      <TextInput
                        value={section.title}
                        placeholder={`セクション ${si + 1}`}
                        maxLength={100}
                        onChange={(e) => patchSection(section.id, { title: e.target.value })}
                      />
                    </Field>
                    <Field label="説明（任意）">
                      <TextArea
                        rows={2}
                        value={section.description || ''}
                        maxLength={1000}
                        onChange={(e) => patchSection(section.id, { description: e.target.value })}
                      />
                    </Field>
                    {si < sections.length - 1 && (
                      <Field label="このセクションの後">
                        <SelectInput
                          value={section.next || 'next'}
                          onChange={(e) => patchSection(section.id, { next: e.target.value })}
                        >
                          <option value="next">次のセクションへ進む</option>
                          {sections.map((s2, i2) => (i2 === si ? null : (
                            <option key={s2.id} value={s2.id}>{`セクション ${i2 + 1}:「${sectionDisplayTitle(s2, i2)}」へ移動`}</option>
                          )))}
                          <option value="submit">フォームを送信</option>
                        </SelectInput>
                      </Field>
                    )}
                  </div>
                </Card>
              )}

              {section.items.map((item, ii) => (
                <div
                  key={item.id}
                  ref={(el) => { itemRefs.current[item.id] = el; }}
                  style={errorItemId === item.id ? { borderRadius: 12, boxShadow: `0 0 0 2px ${COLORS.danger}` } : undefined}
                >
                  <ItemEditor
                    item={item}
                    questionNumber={qNums[item.id] ?? null}
                    expanded={expandedId === item.id}
                    sections={sectionOptions}
                    hasResponses={hasResponses}
                    organizationId={organizationId}
                    surveyId={surveyId}
                    responseCount={draft.response_count}
                    onChange={handleItemChange}
                    onExpand={() => setExpandedId(item.id)}
                    onCollapse={() => setExpandedId(null)}
                    onDuplicate={() => handleDuplicateItem(item.id)}
                    onDelete={() => requestDeleteItem(item.id)}
                    onMove={(dir) => handleMoveItem(item.id, dir)}
                    canMoveUp={!(si === 0 && ii === 0)}
                    canMoveDown={!(si === sections.length - 1 && ii === section.items.length - 1)}
                    onAddBelow={() => addItem(lastTypeRef.current, { sectionIndex: si, index: ii + 1 })}
                    onAddSection={addSection}
                  />
                </div>
              ))}

              {section.items.length === 0 && sections.length > 1 && (
                <p className="text-sm text-gray-400 text-center py-4">このセクションには設問がありません</p>
              )}
            </div>
          ))}

          {/* 追加 */}
          <div className="flex items-center gap-2 flex-wrap">
            <div className="flex items-center">
              <Button
                variant="primary"
                icon={<Plus className="w-4 h-4" />}
                style={{ borderTopRightRadius: 0, borderBottomRightRadius: 0 }}
                onClick={() => addItem(lastTypeRef.current)}
              >
                設問
              </Button>
              <Button
                variant="primary"
                aria-label="設問のタイプを選ぶ"
                title="設問のタイプを選ぶ"
                style={{ borderTopLeftRadius: 0, borderBottomLeftRadius: 0, paddingLeft: 10, paddingRight: 10, borderLeft: '1px solid rgba(255,255,255,0.35)' }}
                onClick={() => setTypePickerOpen(true)}
              >
                <ChevronDown className="w-4 h-4" />
              </Button>
            </div>
            <Button variant="secondary" icon={<Heading className="w-4 h-4" />} onClick={() => addItem('title_block')}>ブロック</Button>
            <Button variant="secondary" icon={<SquareStack className="w-4 h-4" />} onClick={addSection}>セクション</Button>
          </div>
        </div>
      </FullScreenView>

      {/* 設問タイプ選択（＋設問 の ▾） */}
      <TypePickerSheet
        open={typePickerOpen}
        onClose={() => setTypePickerOpen(false)}
        recent={loadRecentTypes()}
        onPick={(type) => { setTypePickerOpen(false); addItem(type); }}
      />

      {/* ⋯ メニュー */}
      <BottomSheet open={menuOpen} onClose={() => setMenuOpen(false)} title="アンケートの操作">
        <div className="space-y-1">
          <MenuRow icon={<SettingsIcon className="w-4 h-4 text-gray-500" />} label="設定" onClick={() => openSettingsGroup(null)} />
          <MenuRow icon={<Share2 className="w-4 h-4 text-gray-500" />} label="共有" onClick={() => { setMenuOpen(false); setShareOpen(true); }} />
          <MenuRow icon={<Copy className="w-4 h-4 text-gray-500" />} label="複製" onClick={() => { void handleDuplicateSurvey(); }} />
          <MenuRow icon={<Trash2 className="w-4 h-4" />} tone="red" label="削除" onClick={() => { setMenuOpen(false); setConfirmSurveyDelete(true); }} />
        </div>
      </BottomSheet>

      {/* セクションの操作 */}
      <BottomSheet open={sectionMenuId !== null} onClose={() => setSectionMenuId(null)} title="セクションの操作">
        <div className="space-y-1">
          <MenuRow label="上へ移動" onClick={() => { const id = sectionMenuId; setSectionMenuId(null); if (id) moveSection(id, -1); }} />
          <MenuRow label="下へ移動" onClick={() => { const id = sectionMenuId; setSectionMenuId(null); if (id) moveSection(id, 1); }} />
          <MenuRow label="複製（中の設問ごと）" onClick={() => { const id = sectionMenuId; setSectionMenuId(null); if (id) duplicateSection(id); }} />
          <MenuRow label="前のセクションと結合" onClick={() => { const id = sectionMenuId; setSectionMenuId(null); if (id) mergeSectionWithPrevious(id); }} />
          <MenuRow tone="red" label="削除" onClick={() => { const id = sectionMenuId; setSectionMenuId(null); if (id) requestDeleteSection(id); }} />
        </div>
      </BottomSheet>

      {/* 設定 */}
      <SettingsSheet
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        survey={draft}
        settings={draft.settings}
        onChange={patchSettings}
        members={members}
        crossOrgMemberGroups={crossOrgMemberGroups}
        onOpenViewers={() => setViewersOpen(true)}
        focusGroup={settingsFocus}
      />

      {/* 公開 */}
      <PublishSheet
        open={publishOpen}
        onClose={() => setPublishOpen(false)}
        survey={draft}
        issues={issues}
        publishing={publishing}
        onPublish={() => runPublish(false)}
        onPublishAndCopy={() => runPublish(true)}
        onJumpToIssue={jumpToIssue}
        onOpenSettings={openSettingsGroup}
        onChangeSettings={patchSettings}
      />

      {/* 共有 */}
      <ShareSheet
        open={shareOpen}
        onClose={() => setShareOpen(false)}
        survey={draft}
        organizationId={organizationId}
        onEnablePublicLink={() => patchSettings({ ...draft.settings, allow_public_response: true })}
        onPublish={() => { setShareOpen(false); void openPublish(); }}
      />

      {/* 閲覧者 */}
      <ViewersDialog
        open={viewersOpen}
        onClose={() => setViewersOpen(false)}
        selected={draft.settings.result_viewers}
        onSave={handleSaveViewers}
        members={members}
        crossOrgMemberGroups={crossOrgMemberGroups}
        currentUserId={currentUserId}
      />

      {/* プレビュー */}
      {previewOpen && <BuilderPreview survey={draft} onClose={() => setPreviewOpen(false)} />}

      {/* 設問の削除（回答あり） */}
      <ConfirmDialog
        isOpen={pendingItemDelete !== null}
        title="設問を削除しますか？"
        message={`「${pendingDeleteItemTitle || '無題の設問'}」への ${draft.response_count} 件の回答は集計に表示されなくなります（回答データ自体は残ります）。`}
        confirmText="削除する"
        cancelText="キャンセル"
        onConfirm={() => { const id = pendingItemDelete; setPendingItemDelete(null); if (id) removeItemNow(id); }}
        onCancel={() => setPendingItemDelete(null)}
      />

      {/* セクションの削除 */}
      <ConfirmDialog
        isOpen={pendingSectionDelete !== null}
        title="セクションを削除しますか？"
        message={`中の ${pendingDeleteSection ? pendingDeleteSection.items.length : 0} 個の設問は 1 つ前のセクションに移動します。`}
        confirmText="削除する"
        cancelText="キャンセル"
        onConfirm={() => { const id = pendingSectionDelete; setPendingSectionDelete(null); if (id) removeSectionNow(id); }}
        onCancel={() => setPendingSectionDelete(null)}
      />

      {/* アンケートの削除 */}
      <ConfirmDialog
        isOpen={confirmSurveyDelete}
        title="アンケートを削除しますか？"
        message={`「${draft.title.trim() || '無題のアンケート'}」と ${draft.response_count || 0} 件の回答をすべて削除します。元に戻せません。`}
        confirmText="削除する"
        cancelText="キャンセル"
        onConfirm={() => { void handleDeleteSurvey(); }}
        onCancel={() => setConfirmSurveyDelete(false)}
      />
    </>
  );
}

export default SurveyBuilder;
