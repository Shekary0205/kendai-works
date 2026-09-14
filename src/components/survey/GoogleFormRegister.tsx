/**
 * Google フォームの登録 / 編集（UX 仕様 §5、フロント契約 §6）
 *
 *  - ウィザードにしない。1 枚の全画面ビューに番号付きカードを縦に並べる。
 *  - URL を貼った時点（貼り付け / Enter / blur / 「確認」）で previewGoogleForm を自動実行し、
 *    取り込み方法（Forms API / シート推定）・設問一覧・警告をその場に出す。
 *  - 設問の種類を変えると columnOverrides を付けて再プレビュー（500ms デバウンス）。
 *  - 戻るは useBackButtonClose に委譲（確認は出さない。UX §5.7「中断」）。history は直接触らない。
 *  - 収録済み Tailwind クラスのみ。太字・サイズ・amber 系の色・絶対位置・.5 余白は inline style。
 *  - 通信は api.ts のみ。エラーは ApiError.message をそのまま Banner(tone=error) に出す
 *    （サービスアカウントのアドレスを含む複数行文言を保つため whitespace-pre-wrap）。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, Bell, Building2, Check, CheckCircle2, ChevronDown, ChevronRight,
  ClipboardList, Copy, ExternalLink, Eye, FileSpreadsheet, Loader2, Search, Users, X,
} from 'lucide-react';
import {
  Avatar, Badge, Banner, BottomSheet, Button, Card, Field, FullScreenView, IconButton,
  SectionTitle, Segmented, SelectInput, TextArea, TextInput, Toggle, ViewHeader,
  COLORS, copyToClipboard, isComposingEvent, openExternal, toast,
} from './ui';
import {
  ApiError, getGoogleConfig, previewGoogleForm, registerGoogleForm, updateGoogleForm, updateSurvey,
  type GooglePreview, type SyncResult,
} from './api';
import {
  CREATABLE_QUESTION_TYPES, ITEM_TYPE_META, isQuestionType, parseGoogleFormUrl, parseSpreadsheetUrl,
  type ColumnOverride, type QuestionType, type Survey, type SurveyItem, type SurveySettings,
} from './schema';
import { useBackButtonClose } from '../../hooks/useBackButtonClose';

// ============================================================
// 定数・純関数（モジュール先頭に置く = フックの依存で TDZ を作らない）
// ============================================================

const AUTO_VALUE = '__auto__';
const TIMESTAMP_RE = /^(タイムスタンプ|timestamp)$/i;
const EMAIL_RE = /^(メール\s?アドレス|email\s?address)$/i;
const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

/** columnOverrides のキー。シート由来はヘッダー、Forms API 由来は questionId で安定させる */
function overrideKeyOf(item: SurveyItem): string {
  return item.gf?.header || item.gf?.forms_question_id || item.gf?.forms_item_id || item.id;
}

/** 推定根拠・サンプル（preview の schema から読み取れる範囲で出す） */
function sampleHint(item: SurveyItem): string | null {
  switch (item.type) {
    case 'single':
    case 'dropdown':
    case 'multiple': {
      const labels = (item.options || []).map((o) => o.label).filter(Boolean);
      if (!labels.length) return null;
      const head = labels.slice(0, 3).join(' / ');
      const more = labels.length > 3 ? ` ほか${labels.length - 3}件` : '';
      const kind = item.type === 'multiple' ? '「, 」で分割 · 複数選択' : `異なり値 ${labels.length} · 選択肢として扱います`;
      return `例: ${head}${more}・${kind}`;
    }
    case 'linear_scale':
      return `数値 ${item.scale_min ?? 1}〜${item.scale_max ?? 5}`;
    case 'rating':
      return `評価 1〜${item.rating_max ?? 5}`;
    case 'grid_single':
    case 'grid_multiple':
      return `行 ${(item.rows || []).length} · 列 ${(item.columns || []).length}`;
    case 'date':
      return '日付形式';
    case 'time':
      return '時刻形式';
    case 'file':
      return 'Drive の URL';
    case 'long_text':
      return '平均文字数が多いため段落として扱います';
    default:
      return null;
  }
}

function toLocalInput(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fromLocalInput(v: string): string | null {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function errorMessage(e: unknown, fallback: string): string {
  if (e instanceof ApiError) return e.message || fallback;
  if (e instanceof Error && e.message) return e.message;
  return fallback;
}

function sameIds(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}

/** 設問数（表示ブロックは数えない） */
function countQuestions(preview: GooglePreview | null): number {
  if (!preview) return 0;
  let n = 0;
  for (const s of preview.schema.sections) for (const it of s.items) if (isQuestionType(it.type)) n += 1;
  return n;
}

// ============================================================
// マッピング行
// ============================================================

interface MapRow {
  key: string;
  label: string;
  type: QuestionType;
  /** シート推定（手動指定でない） */
  auto: boolean;
  /** Forms API から取れた設問（種類は変更不可） */
  fromForms: boolean;
  options: string[];
  hint: string | null;
  /** グリッドとして結合された列数（0 = 結合なし） */
  gridColumns: number;
}

// ============================================================
// メンバー選択シート（送信先 / 結果の閲覧者。ViewersDialog が未実装のため内蔵）
// ============================================================

interface PickGroup { label: string | null; members: { id: string; name: string }[] }

function MemberPickSheet({
  open, onClose, title, subtitle, groups, selected, saveLabel, onSave,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  groups: PickGroup[];
  selected: string[];
  saveLabel: string;
  onSave: (ids: string[]) => void;
}) {
  const [sel, setSel] = useState<string[]>(selected);
  const [q, setQ] = useState('');

  useEffect(() => {
    if (open) {
      setSel(selected);
      setQ('');
    }
  }, [open, selected]);

  const needle = q.trim();
  const filtered = groups
    .map((g) => ({ label: g.label, members: needle ? g.members.filter((m) => m.name.includes(needle)) : g.members }))
    .filter((g) => g.members.length > 0);
  const allIds = filtered.flatMap((g) => g.members.map((m) => m.id));
  const allSelected = allIds.length > 0 && allIds.every((id) => sel.includes(id));

  const toggle = (id: string) => setSel((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title={title}
      subtitle={subtitle}
      maxHeight="90vh"
      footer={<Button variant="primary" full size="lg" onClick={() => { onSave(sel); onClose(); }}>{saveLabel}（{sel.length} 人）</Button>}
    >
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <div className="flex-1 min-w-0 relative">
            <Search className="w-4 h-4 text-gray-400 absolute" style={{ left: 10, top: '50%', transform: 'translateY(-50%)' }} />
            <TextInput
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="名前で検索"
              style={{ paddingLeft: 34 }}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
            />
          </div>
          <button
            type="button"
            className="text-sm text-blue-600"
            style={{ minHeight: 44, padding: '0 8px', fontWeight: 600 }}
            onClick={() => setSel(allSelected ? sel.filter((id) => !allIds.includes(id)) : Array.from(new Set([...sel, ...allIds])))}
          >
            {allSelected ? '全解除' : '全選択'}
          </button>
        </div>

        {filtered.length === 0 && <p className="text-sm text-gray-500 text-center py-4">該当するメンバーがいません</p>}

        {filtered.map((g, gi) => (
          <div key={g.label || `g${gi}`}>
            {g.label && (
              <div className="bg-gray-50 px-4 py-2 text-xs text-gray-500 flex items-center gap-1">
                <Building2 className="w-3 h-3 text-purple-500" />
                {g.label}
              </div>
            )}
            {g.members.map((m) => (
              <label
                key={m.id}
                className="flex items-center gap-3 px-4 py-3"
                style={{ minHeight: 44, borderBottom: '1px solid var(--color-gray-100)' }}
              >
                <input type="checkbox" className="w-5 h-5" checked={sel.includes(m.id)} onChange={() => toggle(m.id)} />
                <Avatar name={m.name} size={32} />
                <span className="text-sm text-gray-900 flex-1 min-w-0 truncate">{m.name}</span>
              </label>
            ))}
          </div>
        ))}
      </div>
    </BottomSheet>
  );
}

// ============================================================
// 本体
// ============================================================

export interface GoogleFormRegisterProps {
  organizationId: string;
  currentUserId: string;
  /** 編集モード（リンク・マッピングの変更） */
  existing?: Survey | null;
  members: { id: string; name: string }[];
  crossOrgMemberGroups: { organizationName: string; members: { id: string; name: string }[] }[];
  onClose: () => void;
  onDone: (survey: Survey, sync?: SyncResult) => void;
}

export function GoogleFormRegister({
  organizationId, currentUserId, existing, members, crossOrgMemberGroups, onClose, onDone,
}: GoogleFormRegisterProps) {
  const isEdit = !!existing;
  const link = existing?.google_form || null;

  // ---- 入力 ------------------------------------------------
  const [formUrl, setFormUrl] = useState(link?.form_url || '');
  const [sheetUrl, setSheetUrl] = useState(link?.spreadsheet_url || '');
  const [sheetFieldOpen, setSheetFieldOpen] = useState(!!link?.spreadsheet_url);
  const [overrides, setOverrides] = useState<Record<string, ColumnOverride>>(() => ({ ...(link?.column_overrides || {}) }));

  // ---- 検証 ------------------------------------------------
  const [config, setConfig] = useState<{ configured: boolean; serviceAccountEmail: string | null } | null>(null);
  const [preview, setPreview] = useState<GooglePreview | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [stage, setStage] = useState<'forms' | 'sheets'>('forms');
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [copied, setCopied] = useState(false);

  // ---- アプリでの扱い --------------------------------------
  const [title, setTitle] = useState(existing?.title || '');
  const [description, setDescription] = useState(existing?.description || '');
  const [deadline, setDeadline] = useState(toLocalInput(existing?.settings.deadline));
  const [targetType, setTargetType] = useState<'all' | 'members'>(existing?.settings.target_type || 'all');
  const [targetMembers, setTargetMembers] = useState<string[]>(existing?.settings.target_members || []);
  const [viewers, setViewers] = useState<string[]>(existing?.settings.result_viewers || []);
  const [anonymous, setAnonymous] = useState(!!existing?.settings.anonymous_results);
  const [notify, setNotify] = useState(existing ? !!existing.settings.notify_on_response : true);

  // ---- UI 状態 ---------------------------------------------
  const [mapExpanded, setMapExpanded] = useState(false);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [draft, setDraft] = useState<ColumnOverride>({});
  const [picker, setPicker] = useState<null | 'target' | 'viewers'>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const urlFieldRef = useRef<HTMLDivElement | null>(null);
  const previewSeq = useRef(0);
  const debounceRef = useRef<number | null>(null);
  const stageTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const titleTouched = useRef(isEdit);
  const descTouched = useRef(isEdit);
  const didInitial = useRef(false);
  const labelMemo = useRef<Record<string, string>>({});
  /** 直近で成功したプレビューの入力内容（同じ内容なら投げ直さない） */
  const lastOkSig = useRef<string | null>(null);
  /** 実行中のプレビューの入力内容（同じ内容の二重送信を防ぐ） */
  const inFlightSig = useRef<string | null>(null);
  /** シートを閉じた直後に「決定した人数」を読むための箱（state 反映を待たない） */
  const targetMembersRef = useRef<string[]>(existing?.settings.target_members || []);
  /** 検証が終わったら結果までスクロールするか（URL 操作のときだけ true） */
  const scrollToResult = useRef(false);
  const resultRef = useRef<HTMLDivElement | null>(null);

  useBackButtonClose(true, onClose);

  const focusUrlInput = useCallback(() => {
    urlFieldRef.current?.querySelector('input')?.focus();
  }, []);

  // ---- プレビュー ------------------------------------------
  const runPreview = useCallback(async (url: string, sheet: string, ov: Record<string, ColumnOverride>) => {
    const trimmed = url.trim();
    const trimmedSheet = sheet.trim();
    const asForm = parseGoogleFormUrl(trimmed);
    const asSheet = parseSpreadsheetUrl(trimmed);
    if (!trimmed || (!asForm && !asSheet)) return;
    const effectiveSheet = trimmedSheet || (!asForm && asSheet ? trimmed : '');
    const sig = JSON.stringify([trimmed, effectiveSheet, ov]);
    if (sig === lastOkSig.current || sig === inFlightSig.current) return; // 同じ内容の再確認・二重送信はしない
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setOffline(true);
      setVerifying(false);
      return;
    }
    setOffline(false);
    const seq = previewSeq.current + 1;
    previewSeq.current = seq;
    inFlightSig.current = sig;
    setVerifying(true);
    setPreviewError(null);
    setStage(!asForm && asSheet ? 'sheets' : 'forms');
    if (stageTimerRef.current !== null) window.clearTimeout(stageTimerRef.current);
    stageTimerRef.current = window.setTimeout(() => {
      if (previewSeq.current === seq) setStage('sheets');
    }, 2500);
    try {
      const res = await previewGoogleForm(organizationId, {
        formUrl: trimmed,
        spreadsheetUrl: effectiveSheet || undefined,
        columnOverrides: Object.keys(ov).length ? ov : undefined,
      });
      if (previewSeq.current !== seq) return;
      lastOkSig.current = sig;
      setPreview(res.preview);
      setPreviewError(null);
      if (!titleTouched.current && res.preview.title) setTitle(res.preview.title.slice(0, 100));
      if (!descTouched.current && res.preview.description) setDescription(res.preview.description);
      if (effectiveSheet && !trimmedSheet) {
        setSheetUrl(effectiveSheet);
        setSheetFieldOpen(true);
      }
    } catch (e) {
      if (previewSeq.current !== seq) return;
      lastOkSig.current = null;
      setPreviewError(errorMessage(e, 'フォームを確認できませんでした'));
    } finally {
      if (previewSeq.current === seq) {
        inFlightSig.current = null;
        setVerifying(false);
        if (stageTimerRef.current !== null) {
          window.clearTimeout(stageTimerRef.current);
          stageTimerRef.current = null;
        }
      }
    }
  }, [organizationId]);

  // schedulePreview から「今の入力」を読むための箱（依存配列に state を載せない）
  const latest = useRef({ formUrl, sheetUrl, overrides });
  latest.current = { formUrl, sheetUrl, overrides };

  const schedulePreview = useCallback((delay: number, next?: { formUrl?: string; sheetUrl?: string; overrides?: Record<string, ColumnOverride>; silent?: boolean }) => {
    scrollToResult.current = !next?.silent;
    const snapshot = {
      url: next?.formUrl ?? latest.current.formUrl,
      sheet: next?.sheetUrl ?? latest.current.sheetUrl,
      ov: next?.overrides ?? latest.current.overrides,
    };
    if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
    debounceRef.current = window.setTimeout(() => {
      debounceRef.current = null;
      void runPreview(snapshot.url, snapshot.sheet, snapshot.ov);
    }, delay);
  }, [runPreview]);

  // サービスアカウント設定
  useEffect(() => {
    let alive = true;
    getGoogleConfig(organizationId)
      .then((r) => { if (alive) setConfig({ configured: r.configured, serviceAccountEmail: r.serviceAccountEmail }); })
      .catch(() => { if (alive) setConfig({ configured: false, serviceAccountEmail: null }); });
    return () => { alive = false; };
  }, [organizationId]);

  // 編集モードは開いた直後に 1 回だけ再取り込みして設問一覧を出す
  useEffect(() => {
    if (didInitial.current) return;
    didInitial.current = true;
    scrollToResult.current = false;
    if (link?.form_url) void runPreview(link.form_url, link.spreadsheet_url || '', link.column_overrides || {});
  }, [link, runPreview]);

  useEffect(() => () => {
    if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
    if (stageTimerRef.current !== null) window.clearTimeout(stageTimerRef.current);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  // 検証が終わったら結果（成功カード / エラー）を画面内に入れる
  useEffect(() => {
    if (verifying) return;
    if (!scrollToResult.current) return;
    scrollToResult.current = false;
    const el = resultRef.current;
    if (el) window.setTimeout(() => el.scrollIntoView({ block: 'start', behavior: 'smooth' }), 60);
  }, [verifying]);

  // ---- 派生値 ----------------------------------------------
  const trimmedUrl = formUrl.trim();
  const urlKind: 'empty' | 'form' | 'sheet' | 'invalid' = !trimmedUrl
    ? 'empty'
    : parseGoogleFormUrl(trimmedUrl) ? 'form'
    : parseSpreadsheetUrl(trimmedUrl) ? 'sheet'
    : 'invalid';

  const verified = !!preview && !previewError;
  const questionCount = countQuestions(preview);

  const rows = useMemo<MapRow[]>(() => {
    if (!preview) return [];
    const list: MapRow[] = [];
    for (const section of preview.schema.sections) {
      for (const item of section.items) {
        if (!isQuestionType(item.type)) continue;
        const key = overrideKeyOf(item);
        // 「表示しない」はここでも適用する（サーバーが外していないときに二重表示にしないため）
        if (overrides[key] && overrides[key].hidden) continue;
        list.push({
          key,
          label: item.title || item.gf?.header || '（無題の設問）',
          type: item.type,
          auto: preview.mode === 'sheets' && !item.gf?.manual,
          fromForms: !!item.gf?.forms_question_id || !!item.gf?.forms_item_id,
          options: (item.options || []).map((o) => o.label),
          hint: preview.mode === 'sheets' ? sampleHint(item) : null,
          gridColumns: item.gf?.row_headers ? Object.keys(item.gf.row_headers).length : 0,
        });
      }
    }
    return list;
  }, [preview, overrides]);

  useEffect(() => {
    for (const r of rows) labelMemo.current[r.key] = r.label;
  }, [rows]);

  /** 固定列（タイムスタンプ / メール）。シート取り込みのときだけ出す */
  const fixedHeaders = useMemo(() => {
    const headers = preview?.schema.gf_headers || [];
    const used = new Set<string>();
    for (const s of preview?.schema.sections || []) {
      for (const it of s.items) {
        if (it.gf?.header) used.add(it.gf.header);
        if (it.gf?.row_headers) for (const h of Object.values(it.gf.row_headers)) used.add(h);
      }
    }
    const out: { header: string; kind: 'timestamp' | 'email' }[] = [];
    for (const h of headers) {
      if (used.has(h)) continue;
      const t = h.trim();
      if (TIMESTAMP_RE.test(t)) out.push({ header: h, kind: 'timestamp' });
      else if (EMAIL_RE.test(t)) out.push({ header: h, kind: 'email' });
    }
    return out;
  }, [preview]);

  /**
   * 「表示しない」にした設問。
   * サーバーが実際にプレビューから外したものだけを出す（rows に残っている＝まだ効いていない
   * ので、二重表示にしない。Forms API 由来はキー体系が違って上書きが効かないことがある）
   */
  const hiddenRows = useMemo(
    () => Object.entries(overrides)
      .filter(([, v]) => v.hidden)
      .map(([key]) => ({ key, label: labelMemo.current[key] || key }))
      .filter((h) => !rows.some((r) => r.key === h.key)),
    [overrides, rows],
  );

  const hasEmailColumn = fixedHeaders.some((h) => h.kind === 'email');
  const hasMultiple = rows.some((r) => r.type === 'multiple');
  const editingRow = editingKey ? rows.find((r) => r.key === editingKey) || null : null;
  const editingHidden = editingKey ? !!overrides[editingKey]?.hidden : false;
  const editingLabel = editingRow?.label || (editingKey ? labelMemo.current[editingKey] || editingKey : '');

  const memberName = useCallback((id: string) => {
    const m = members.find((x) => x.id === id);
    if (m) return m.name;
    for (const g of crossOrgMemberGroups) {
      const f = g.members.find((x) => x.id === id);
      if (f) return f.name;
    }
    return 'メンバー';
  }, [members, crossOrgMemberGroups]);

  const viewerGroups: PickGroup[] = useMemo(() => ([
    { label: null, members: members.filter((m) => m.id !== currentUserId) },
    ...crossOrgMemberGroups.map((g) => ({ label: g.organizationName, members: g.members.filter((m) => m.id !== currentUserId) })),
  ]), [members, crossOrgMemberGroups, currentUserId]);

  const canSubmit = verified && !!title.trim() && !!config?.configured && !submitting && !verifying;

  // ---- 操作 ------------------------------------------------
  const handlePaste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      const v = (text || '').trim();
      if (!v) {
        focusUrlInput();
        return;
      }
      setFormUrl(v);
      schedulePreview(0, { formUrl: v });
    } catch {
      focusUrlInput();
    }
  };

  const handleCopyEmail = async () => {
    const email = config?.serviceAccountEmail;
    if (!email) return;
    const ok = await copyToClipboard(email);
    if (!ok) {
      toast('コピーできませんでした。長押しでコピーしてください', { tone: 'error' });
      return;
    }
    setCopied(true);
    toast('アドレスをコピーしました');
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopied(false), 1500);
  };

  const openRowEditor = (key: string) => {
    setEditingKey(key);
    setDraft({ ...(overrides[key] || {}) });
  };

  const applyDraft = () => {
    if (!editingKey) return;
    const next: Record<string, ColumnOverride> = { ...overrides };
    const clean: ColumnOverride = {};
    if (draft.type) clean.type = draft.type;
    if (draft.hidden) clean.hidden = true;
    if (draft.options && draft.options.length) clean.options = draft.options;
    if (!clean.type && !clean.hidden && !clean.options) delete next[editingKey];
    else next[editingKey] = clean;
    setOverrides(next);
    setEditingKey(null);
    schedulePreview(500, { overrides: next, silent: true });
  };

  const buildSettings = (): Partial<SurveySettings> => ({
    deadline: fromLocalInput(deadline),
    target_type: targetType,
    target_members: targetType === 'members' ? targetMembers : [],
    result_viewers: viewers,
    anonymous_results: anonymous,
    notify_on_response: notify,
  });

  const handleSubmit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setSubmitError(null);
    const url = formUrl.trim();
    const sheet = sheetUrl.trim();
    try {
      if (existing) {
        const res = await updateGoogleForm(organizationId, existing.id, {
          formUrl: url,
          spreadsheetUrl: sheet || undefined,
          columnOverrides: overrides,
        });
        let latestSurvey: Survey = res.survey;
        const settings = buildSettings();
        const changed =
          title.trim() !== existing.title ||
          description !== existing.description ||
          settings.deadline !== existing.settings.deadline ||
          settings.target_type !== existing.settings.target_type ||
          !sameIds(settings.target_members || [], existing.settings.target_members || []) ||
          !sameIds(settings.result_viewers || [], existing.settings.result_viewers || []) ||
          settings.anonymous_results !== existing.settings.anonymous_results ||
          settings.notify_on_response !== existing.settings.notify_on_response;
        if (changed) {
          const up = await updateSurvey(organizationId, existing.id, { title: title.trim(), description, settings });
          latestSurvey = { ...latestSurvey, ...up.survey };
        }
        toast('保存しました。次の同期から反映されます');
        onDone(latestSurvey);
      } else {
        const res = await registerGoogleForm(organizationId, {
          title: title.trim(),
          description,
          formUrl: url,
          spreadsheetUrl: sheet || undefined,
          columnOverrides: Object.keys(overrides).length ? overrides : undefined,
          settings: buildSettings(),
        });
        const imported = res.sync?.imported ?? 0;
        toast(imported > 0 ? `登録しました。回答を ${imported} 件取り込みました` : '登録しました');
        onDone(res.survey, res.sync);
      }
    } catch (e) {
      setSubmitError(errorMessage(e, '通信に失敗しました。しばらくしてから再度お試しください'));
    } finally {
      setSubmitting(false);
    }
  };

  // ---- 描画 ------------------------------------------------
  const dimmed = preview ? '' : 'opacity-50 pointer-events-none';
  const modeBadge = preview?.mode === 'forms_api'
    ? <Badge tone="green" icon={<CheckCircle2 className="w-3 h-3" />}>Forms API</Badge>
    : <Badge tone="amber" icon={<AlertTriangle className="w-3 h-3" />}>シート推定</Badge>;

  const visibleRows = rows.length >= 5 && !mapExpanded ? [] : rows;

  return (
    <>
    <FullScreenView
      header={
        <ViewHeader
          onBack={onClose}
          title={isEdit ? '列と設問の設定' : 'Google フォームを登録'}
          subtitle={isEdit ? existing?.title : undefined}
        />
      }
      footer={
        <div className="px-4 py-3" style={{ paddingBottom: 'calc(12px + env(safe-area-inset-bottom, 0px))' }}>
          <Button variant="primary" full size="lg" loading={submitting} disabled={!canSubmit} onClick={() => { void handleSubmit(); }}>
            {isEdit ? '変更を保存' : '登録する'}
          </Button>
        </div>
      }
    >
      <div className="space-y-4" style={{ padding: '16px 16px 32px', maxWidth: 720, margin: '0 auto' }}>

        {/* 1 URL */}
        <Card>
          <SectionTitle sub="フォームの URL を貼り付けると、設問と回答を読み込みます">
            1. Google フォームを登録
          </SectionTitle>
          <div className="space-y-3">
            <Field
              label="フォーム URL"
              required
              error={urlKind === 'invalid' ? 'Google フォームまたはスプレッドシートの URL を入力してください' : null}
              hint="forms.gle / viewform / edit のどれでも大丈夫です。回答スプレッドシートの URL でも登録できます"
            >
              <div ref={urlFieldRef}>
              <TextInput
                type="url"
                inputMode="url"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="go"
                placeholder="https://docs.google.com/forms/d/…"
                value={formUrl}
                disabled={verifying}
                error={urlKind === 'invalid'}
                onChange={(e) => setFormUrl(e.target.value)}
                onPaste={() => schedulePreview(400)}
                onBlur={() => schedulePreview(0)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !isComposingEvent(e)) {
                    e.preventDefault();
                    (e.target as HTMLInputElement).blur();
                    schedulePreview(0);
                  }
                }}
              />
              </div>
            </Field>

            {urlKind === 'sheet' && (
              <p className="text-xs text-gray-500">回答スプレッドシートの URL を入力しました。設問の種類は列の値から推定します。</p>
            )}

            <div className="flex items-center gap-2">
              {typeof navigator !== 'undefined' && !!navigator.clipboard && typeof navigator.clipboard.readText === 'function' && (
                <Button variant="secondary" icon={<ClipboardList className="w-4 h-4" />} disabled={verifying} onClick={() => { void handlePaste(); }}>
                  貼り付け
                </Button>
              )}
              <Button
                variant="subtle"
                icon={verifying ? undefined : <Search className="w-4 h-4" />}
                loading={verifying}
                disabled={urlKind === 'empty' || urlKind === 'invalid'}
                onClick={() => schedulePreview(0)}
              >
                確認
              </Button>
              {verified && !verifying && (
                <span className="text-xs text-gray-500 flex items-center gap-1">
                  <Check className="w-3 h-3" style={{ color: COLORS.success }} />
                  確認済み
                </span>
              )}
            </div>

            <div>
              <button
                type="button"
                className="text-sm text-blue-600 flex items-center gap-1"
                style={{ minHeight: 44, fontWeight: 600 }}
                onClick={() => setSheetFieldOpen((v) => !v)}
              >
                {sheetFieldOpen ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                回答スプレッドシートの URL（推奨）
              </button>
              {sheetFieldOpen && (
                <div className="space-y-2">
                  <TextInput
                    type="url"
                    inputMode="url"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    placeholder="https://docs.google.com/spreadsheets/d/…"
                    value={sheetUrl}
                    disabled={verifying}
                    onChange={(e) => setSheetUrl(e.target.value)}
                    onPaste={() => schedulePreview(400)}
                    onBlur={() => schedulePreview(0)}
                  />
                  <p className="text-xs text-gray-500">
                    フォームの「回答」タブ → スプレッドシートに表示 → 共有 → 下のアドレスを閲覧者で追加してください。設問の種類は列から推定します（あとで変更できます）。
                  </p>
                </div>
              )}
            </div>
          </div>
        </Card>

        {/* 2 サービスアカウントに共有 */}
        <Card>
          <SectionTitle sub="このアドレスに共有しないと、設問と回答を読み込めません">
            2. サービスアカウントに共有
          </SectionTitle>
          {config && !config.configured ? (
            <Banner tone="error">Google 連携が設定されていません。管理者に連絡してください。</Banner>
          ) : (
            <div className="space-y-3">
              <div className="flex items-center gap-2 rounded-lg border border-gray-200 bg-gray-50 p-3" style={{ minHeight: 48 }}>
                <span className="text-sm flex-1 min-w-0 break-words" style={{ fontFamily: MONO, overflowWrap: 'anywhere' }}>
                  {config?.serviceAccountEmail || '読み込み中…'}
                </span>
                <IconButton label="アドレスをコピー" tone={copied ? 'green' : 'blue'} disabled={!config?.serviceAccountEmail} onClick={() => { void handleCopyEmail(); }}>
                  {copied ? <Check className="w-5 h-5" style={{ color: COLORS.success }} /> : <Copy className="w-5 h-5" />}
                </IconButton>
              </div>
              <ol className="text-sm text-gray-600 space-y-1" style={{ paddingLeft: 20, listStyleType: 'decimal' }}>
                <li>Google フォームを開き、右上の「⋮」から「共同編集者を追加」を選びます。</li>
                <li>上のアドレスを貼り付けて追加します。</li>
                <li>回答スプレッドシートを使う場合は、そちらも「閲覧者」で同じアドレスに共有します。</li>
                <li>共有できたら、上の「確認」をタップします。</li>
              </ol>
              <p className="text-xs text-gray-500">共有直後は反映まで数分かかることがあります。</p>
            </div>
          )}
        </Card>

        {/* 3 取り込み結果（未検証のときも番号を飛ばさないようプレースホルダを出す） */}
        {!offline && !verifying && !previewError && !preview && (
          <Card className="opacity-50">
            <SectionTitle sub="URL を確認すると、結果がここに出ます。">3. 取り込み結果</SectionTitle>
          </Card>
        )}

        {/* 検証状態 */}
        {(offline || verifying || !!previewError || !!preview) && (
        <div ref={resultRef} className="space-y-4">
        {offline && (
          <Banner tone="warning" action={<Button size="sm" variant="secondary" onClick={() => { setOffline(false); schedulePreview(0); }}>再試行</Button>}>
            オフラインのため確認できません
          </Banner>
        )}

        {verifying && (
          <Banner tone="info">
            <span className="flex items-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin" />
              {stage === 'forms' ? 'Forms API に接続中…（数秒かかります）' : 'スプレッドシートから取り込み中…（数秒かかります）'}
            </span>
          </Banner>
        )}

        {!verifying && previewError && (
          <Banner tone="error">
            {previewError}
            <div className="mt-2">
              <Button size="sm" variant="secondary" onClick={() => schedulePreview(0)}>もう一度確認</Button>
            </div>
          </Banner>
        )}

        {/* 3 取り込み結果 */}
        {preview && !verifying && (
          <Card>
            <SectionTitle
              sub={preview.mode === 'forms_api'
                ? 'フォームに接続しました（Forms API）'
                : '回答スプレッドシートから読み込みました。設問の種類は推定です'}
              right={modeBadge}
            >
              3. 取り込み結果
            </SectionTitle>
            <div className="space-y-3">
              <p className="text-xs text-gray-500">
                設問 {questionCount} 件 · 回答 {preview.responseCount === null ? '—' : `${preview.responseCount} 件`}
                {preview.title ? ` ·「${preview.title}」` : ''}
              </p>

              {preview.mode === 'sheets' && (
                <p className="text-xs text-gray-500">
                  フォーム本体も同じアドレスに共有すると、設問と選択肢を正確に取り込めます。
                </p>
              )}

              {preview.warnings.map((w, i) => (
                <p key={`${i}-${w}`} className="text-xs flex items-start gap-1" style={{ color: COLORS.warning }}>
                  <AlertTriangle className="w-3 h-3 flex-shrink-0" style={{ marginTop: 2 }} />
                  <span className="flex-1 min-w-0 break-words">{w}</span>
                </p>
              ))}

              <Field label="タイトル" required>
                <TextInput
                  value={title}
                  maxLength={100}
                  placeholder="アンケートのタイトル"
                  onChange={(e) => { titleTouched.current = true; setTitle(e.target.value); }}
                />
              </Field>
              <Field label="説明" hint="アプリの一覧と回答ページに表示します">
                <TextArea
                  value={description}
                  rows={2}
                  placeholder="（任意）"
                  onChange={(e) => { descTouched.current = true; setDescription(e.target.value); }}
                />
              </Field>

              <div className="flex flex-wrap gap-2">
                {!!(preview.link.form_url || parseGoogleFormUrl(formUrl.trim())) && (
                  <Button variant="secondary" size="sm" icon={<ExternalLink className="w-4 h-4" />} onClick={() => openExternal(preview.link.form_url || formUrl.trim())}>
                    フォームを開く
                  </Button>
                )}
                {!!preview.link.spreadsheet_url && (
                  <Button variant="secondary" size="sm" icon={<FileSpreadsheet className="w-4 h-4" />} onClick={() => openExternal(preview.link.spreadsheet_url || '')}>
                    スプレッドシートを開く
                  </Button>
                )}
              </div>
            </div>
          </Card>
        )}

        </div>
        )}

        {/* 4 設問の確認 */}
        <Card className={dimmed}>
          <SectionTitle sub="種類をタップすると、取り込み方を変えられます">4. 設問の確認</SectionTitle>

          {rows.length === 0 && !preview && <p className="text-sm text-gray-500">URL を確認すると、設問の一覧がここに出ます。</p>}
          {rows.length === 0 && !!preview && <p className="text-sm text-gray-500">設問が見つかりませんでした。回答スプレッドシートの URL も入力してみてください。</p>}

          {fixedHeaders.map((h) => (
            <div key={h.header} className="flex items-start gap-2 py-2" style={{ borderBottom: '1px solid var(--color-gray-100)' }}>
              <span className="text-sm truncate flex-1 min-w-0 text-gray-700">{h.header}</span>
              <Badge tone="gray">{h.kind === 'timestamp' ? '回答日時' : '回答者（メール）'}</Badge>
            </div>
          ))}

          {preview?.mode === 'sheets' && !hasEmailColumn && rows.length > 0 && (
            <p className="text-xs text-gray-500 py-2">メールアドレスの列がないため、回答者は「回答 #n」と表示されます</p>
          )}

          {rows.length >= 5 && !mapExpanded && (
            <button type="button" className="text-sm text-blue-600 flex items-center gap-1" style={{ minHeight: 44, fontWeight: 600 }} onClick={() => setMapExpanded(true)}>
              {rows.length} 件の設問を確認
              <ChevronDown className="w-4 h-4" />
            </button>
          )}

          {visibleRows.map((r) => (
            <div
              key={r.key}
              role="button"
              tabIndex={0}
              className="flex items-start gap-2 py-2 cursor-pointer"
              style={{ borderBottom: '1px solid var(--color-gray-100)', minHeight: 48 }}
              onClick={() => openRowEditor(r.key)}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openRowEditor(r.key); } }}
            >
              <div className="flex-1 min-w-0">
                <p className="text-sm truncate text-gray-900">{r.label}</p>
                {r.hint && <p className="text-xs text-gray-400 break-words">{r.hint}</p>}
              </div>
              <div className="flex items-center gap-1 flex-shrink-0">
                {r.gridColumns > 1 && <Badge tone="gray">結合 {r.gridColumns} 列</Badge>}
                <Badge tone={r.fromForms ? 'blue' : r.auto ? 'amber' : 'indigo'}>
                  {ITEM_TYPE_META[r.type].short}{r.auto ? '（自動）' : ''}
                </Badge>
                <ChevronRight className="w-4 h-4 text-gray-400" />
              </div>
            </div>
          ))}

          {hiddenRows.map((h) => (
            <div
              key={h.key}
              role="button"
              tabIndex={0}
              className="flex items-start gap-2 py-2 cursor-pointer"
              style={{ borderBottom: '1px solid var(--color-gray-100)', minHeight: 48 }}
              onClick={() => openRowEditor(h.key)}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openRowEditor(h.key); } }}
            >
              <span className="text-sm truncate flex-1 min-w-0 text-gray-500">{h.label}</span>
              <Badge tone="gray">表示しない</Badge>
              <ChevronRight className="w-4 h-4 text-gray-400" />
            </div>
          ))}

          {hasMultiple && preview?.mode === 'sheets' && (
            <p className="text-xs py-2" style={{ color: COLORS.warning }}>
              選択肢そのものに「, 」が含まれていると正しく分割できません。ラジオボタンに変えるか、フォーム本体を共有して Forms API で取り込んでください。
            </p>
          )}
        </Card>

        {/* 5 アプリでの扱い */}
        <Card className={dimmed}>
          <SectionTitle sub="アプリの一覧・集計での見せ方を決めます">5. アプリでの扱い</SectionTitle>
          <div className="space-y-4">
            <Field label="締切（表示用）" hint="Google フォーム側の受付は自動では止まりません">
              <div className="flex items-center gap-2">
                <TextInput type="datetime-local" value={deadline} onChange={(e) => setDeadline(e.target.value)} />
                {!!deadline && (
                  <IconButton label="締切を消す" onClick={() => setDeadline('')}>
                    <X className="w-4 h-4" />
                  </IconButton>
                )}
              </div>
            </Field>

            <Field label="送信先" hint="一覧に表示する相手と、未回答者の集計対象になります">
              <Segmented
                options={[{ value: 'all', label: '全員' }, { value: 'members', label: '指定メンバー' }]}
                value={targetType}
                onChange={(v) => {
                  setTargetType(v);
                  if (v === 'members') setPicker('target');
                }}
              />
              {targetType === 'members' && (
                <div
                  role="button"
                  tabIndex={0}
                  className="flex items-center gap-2 py-2 cursor-pointer"
                  style={{ minHeight: 44 }}
                  onClick={() => setPicker('target')}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setPicker('target'); } }}
                >
                  <Users className="w-4 h-4 text-gray-400" />
                  <span className="text-sm flex-1 min-w-0 truncate text-gray-700">
                    {targetMembers.length === 0 ? 'メンバーを選ぶ' : `${memberName(targetMembers[0])}${targetMembers.length > 1 ? ` ほか ${targetMembers.length - 1} 人` : ''}`}
                  </span>
                  <span className="text-sm text-blue-600">変更</span>
                  <ChevronRight className="w-4 h-4 text-gray-400" />
                </div>
              )}
            </Field>

            <Field label="結果の閲覧者" hint="団体の管理者はいつでも見られます">
              <div
                role="button"
                tabIndex={0}
                className="flex items-center gap-2 py-2 cursor-pointer"
                style={{ minHeight: 44 }}
                onClick={() => setPicker('viewers')}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setPicker('viewers'); } }}
              >
                <Eye className="w-4 h-4 text-gray-400" />
                <span className="text-sm flex-1 min-w-0 truncate text-gray-700">あなた ＋ {viewers.length} 人</span>
                <span className="text-sm text-blue-600">変更</span>
                <ChevronRight className="w-4 h-4 text-gray-400" />
              </div>
            </Field>

            <Toggle
              on={anonymous}
              onChange={setAnonymous}
              label="匿名で集計する"
              hint="結果・表・出力に回答者名を出しません（Google 側にはメールが残ります）"
            />

            <Toggle
              on={notify}
              onChange={setNotify}
              label={<span className="flex items-center gap-1"><Bell className="w-4 h-4 text-gray-400" />新着回答を通知</span>}
              hint="同期で回答が増えたときに、作成者と閲覧者に通知します"
            />
          </div>
        </Card>

        {submitError && (
          <Banner tone="error">
            {isEdit ? '保存できませんでした\n' : '登録できませんでした\n'}
            {submitError}
          </Banner>
        )}
      </div>
    </FullScreenView>

      {/* 種類の上書きシート */}
      <BottomSheet
        open={!!editingKey}
        onClose={() => setEditingKey(null)}
        title="取り込み方を変える"
        subtitle={editingLabel}
        footer={<Button variant="primary" full size="lg" onClick={applyDraft}>この設定で再確認</Button>}
      >
        <div className="space-y-4">
          <Field
            label="種類"
            hint={editingRow?.fromForms
              ? 'Forms API から取得した設問です。種類は変更できません（非表示にはできます）'
              : '「自動」のままにすると、列の値から推定します'}
          >
            <SelectInput
              value={editingRow?.fromForms ? editingRow.type : (draft.type || AUTO_VALUE)}
              disabled={!!editingRow?.fromForms}
              className={editingRow?.fromForms ? 'text-gray-500' : undefined}
              onChange={(e) => {
                const v = e.target.value;
                setDraft((d) => ({ ...d, type: v === AUTO_VALUE ? undefined : (v as QuestionType) }));
              }}
            >
              <option value={AUTO_VALUE}>自動{editingRow && !editingRow.fromForms ? `（今: ${ITEM_TYPE_META[editingRow.type].label}）` : ''}</option>
              {CREATABLE_QUESTION_TYPES.map((t) => (
                <option key={t} value={t}>{ITEM_TYPE_META[t].label}</option>
              ))}
            </SelectInput>
          </Field>

          <Toggle
            on={!!draft.hidden}
            onChange={(v) => setDraft((d) => ({ ...d, hidden: v || undefined }))}
            label="この設問を表示しない"
            hint="集計・表・出力から外します（すでに取り込んだ回答は残ります）"
          />

          {!editingRow?.fromForms
            && (draft.type === 'single' || draft.type === 'multiple' || draft.type === 'dropdown'
              || (!draft.type && (editingRow?.type === 'single' || editingRow?.type === 'multiple' || editingRow?.type === 'dropdown'))) && (
            <Field
              label="選択肢（1 行に 1 つ）"
              hint="選択肢そのものに「, 」が含まれる場合は、ここに入力すると正しく分割できます"
            >
              <TextArea
                rows={5}
                value={(draft.options ?? editingRow?.options ?? []).join('\n')}
                placeholder={'1年\n2年\n3年'}
                onChange={(e) => {
                  const lines = e.target.value.split('\n').map((s) => s.trim()).filter(Boolean);
                  setDraft((d) => ({ ...d, options: lines.length ? lines : undefined }));
                }}
              />
            </Field>
          )}

          {editingHidden && !draft.hidden && (
            <p className="text-xs text-gray-500">保存すると、この設問をもう一度取り込みます。</p>
          )}
        </div>
      </BottomSheet>

      {/* 送信先 */}
      <MemberPickSheet
        open={picker === 'target'}
        onClose={() => {
          setPicker(null);
          if (targetMembersRef.current.length === 0) setTargetType('all');
        }}
        title="送信先を選ぶ"
        subtitle="一覧に表示する相手と、未回答者の集計対象になります"
        groups={[{ label: null, members }]}
        selected={targetMembers}
        saveLabel="決定"
        onSave={(ids) => {
          targetMembersRef.current = ids;
          if (ids.length === 0) {
            setTargetType('all');
            setTargetMembers([]);
            toast('全員に送信します');
            return;
          }
          setTargetMembers(ids);
        }}
      />

      {/* 結果の閲覧者 */}
      <MemberPickSheet
        open={picker === 'viewers'}
        onClose={() => setPicker(null)}
        title="結果の閲覧者"
        subtitle="あなたは常に閲覧できます"
        groups={viewerGroups}
        selected={viewers}
        saveLabel="保存"
        onSave={(ids) => setViewers(ids)}
      />
    </>
  );
}

export default GoogleFormRegister;
