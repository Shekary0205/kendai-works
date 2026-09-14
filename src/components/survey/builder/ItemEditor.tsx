/**
 * 1 設問（アイテム）の編集 UI — UX 仕様 §2.3〜§2.7
 *
 * 折りたたみ: 番号 / タイプ / 必須ドット / 質問文 / 選択肢要約 ＋ 兄弟の ↑↓ ボタン。
 *             行本体は <div onClick>（ボタンの入れ子を作らない）。
 * 展開:       タイプ選択・質問文（InlineInput）・説明・タイプ別エディタ・⋮ メニュー・フッター。
 *
 * 絶対規則:
 *  - 収録済み Tailwind クラスのみ（太字/サイズ/amber/絶対位置/.5 余白は inline style）。
 *  - history.pushState / history.back() を呼ばない（シートは BottomSheet = useAnimatedModal）。
 *  - alert/confirm/prompt を使わない（toast / ConfirmDialog）。
 *  - 通信は api.ts 経由のみ。選択肢・行・列の id は編集しても保持する（回答が迷子にならない）。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Circle, Copy, GitBranch, Heart, Image as ImageIcon, MoreVertical, Shuffle, ShieldCheck,
  Square, Star, ThumbsUp, Trash2, X, ChevronDown, ChevronUp, Check,
} from 'lucide-react';
import {
  Badge, Banner, BottomSheet, Button, Chip, COLORS, Field, IconButton, InlineInput, ProgressBar,
  Segmented, SelectInput, TextArea, TextInput, Toggle, isComposingEvent, toast,
} from '../ui';
import { ConfirmDialog } from '../../ConfirmDialog';
import { ACADEMIC_ORDER } from '../../../utils/academicOrder';
import { ApiError, uploadSurveyMedia } from '../api';
import {
  ITEM_TYPE_META, defaultItem, isBlockType, newId, parseYouTubeId,
  type FileAcceptGroup, type GotoTarget, type ItemType, type SurveyItem, type ValidationKind, type ValidationRule,
} from '../schema';
import { ItemTypeIcon, TypePickerSheet, loadRecentTypes, pushRecentType } from './TypePickerSheet';

// ============================================================
// props（frontend 仕様 §3 の契約。onCollapse / onAddBelow / onAddSection / responseCount は任意の追加）
// ============================================================
export interface ItemEditorProps {
  item: SurveyItem;
  questionNumber: number | null;
  expanded: boolean;
  sections: { id: string; title: string }[];
  hasResponses: boolean;
  organizationId: string;
  surveyId: string;
  onChange: (item: SurveyItem) => void;
  onExpand: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
  onMove: (dir: -1 | 1) => void;
  canMoveUp: boolean;
  canMoveDown: boolean;
  /** 折りたたむ（省略時は onExpand をトグルとして呼ぶ） */
  onCollapse?: () => void;
  /** 「＋ この下に追加」（省略時はボタンを出さない） */
  onAddBelow?: () => void;
  /** 分岐にセクションが足りないときの導線（省略時はボタンを出さない） */
  onAddSection?: () => void;
  /** 回答件数（文言に使う。省略時は件数を伏せた文言） */
  responseCount?: number;
}

// ============================================================
// 小さなヘルパー
// ============================================================
const CHOICE_TYPES: ItemType[] = ['single', 'multiple', 'dropdown'];
const GRID_TYPES: ItemType[] = ['grid_single', 'grid_multiple'];
const TEXT_TYPES: ItemType[] = ['short_text', 'long_text'];
const SCALE_TYPES: ItemType[] = ['linear_scale', 'rating'];

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));

function toInt(v: string): number | undefined {
  const s = v.replace(/[^0-9]/g, '');
  return s === '' ? undefined : Number(s);
}

/** 複数行 / 「、」「,」「/」区切りの貼り付けを分割する */
function splitPasted(text: string): string[] {
  return text
    .split(/[\n\r、,/]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 固有設定を引き継げる変換か（UX §2.4 の表） */
function isPreservingConversion(from: ItemType, to: ItemType): boolean {
  if (from === to) return true;
  if (CHOICE_TYPES.includes(from) && CHOICE_TYPES.includes(to)) return true;
  if (CHOICE_TYPES.includes(from) && GRID_TYPES.includes(to)) return true;
  if (GRID_TYPES.includes(from) && GRID_TYPES.includes(to)) return true;
  if (SCALE_TYPES.includes(from) && SCALE_TYPES.includes(to)) return true;
  if (TEXT_TYPES.includes(from) && TEXT_TYPES.includes(to)) return true;
  return false;
}

/** タイプ変換。既存入力（選択肢・行列・最大値・検証）をできる限り捨てない */
function convertItem(item: SurveyItem, to: ItemType): SurveyItem {
  if (item.type === to) return item;
  const base = defaultItem(to);
  const next: SurveyItem = {
    ...base,
    id: item.id,
    title: item.title,
    description: item.description,
    required: isBlockType(to) ? false : !!item.required,
    gf: item.gf,
  };
  const from = item.type;

  if (CHOICE_TYPES.includes(from) && CHOICE_TYPES.includes(to)) {
    const opts = (item.options || []).map((o) => (to === 'multiple' ? { id: o.id, label: o.label } : { ...o }));
    next.options = opts.length ? opts : base.options;
    next.shuffle_options = item.shuffle_options;
    if (to !== 'dropdown') next.allow_other = item.allow_other;
    if (to === 'multiple') { next.min_select = item.min_select; next.max_select = item.max_select; }
    return next;
  }
  if (CHOICE_TYPES.includes(from) && GRID_TYPES.includes(to)) {
    const cols = (item.options || []).filter((o) => o.label.trim()).map((o) => ({ id: newId('col'), label: o.label }));
    next.columns = cols.length ? cols : base.columns;
    next.rows = [{ id: newId('row'), label: '' }];
    return next;
  }
  if (GRID_TYPES.includes(from) && GRID_TYPES.includes(to)) {
    next.rows = item.rows && item.rows.length ? item.rows : base.rows;
    next.columns = item.columns && item.columns.length ? item.columns : base.columns;
    next.require_each_row = item.require_each_row;
    if (to === 'grid_single') next.one_per_column = item.one_per_column;
    return next;
  }
  if (SCALE_TYPES.includes(from) && SCALE_TYPES.includes(to)) {
    if (to === 'rating') next.rating_max = clamp(item.scale_max ?? item.rating_max ?? 5, 3, 10);
    else { next.scale_min = 1; next.scale_max = clamp(item.rating_max ?? item.scale_max ?? 5, 2, 10); }
    return next;
  }
  if (TEXT_TYPES.includes(from) && TEXT_TYPES.includes(to)) {
    next.placeholder = item.placeholder;
    next.validation = to === 'long_text' ? (item.validation?.kind === 'length' ? item.validation : undefined) : item.validation;
    return next;
  }
  return next;
}

/** 折りたたみ 3 段目の要約 */
function describeItem(item: SurveyItem): string {
  switch (item.type) {
    case 'single':
    case 'multiple':
    case 'dropdown': {
      const labels = (item.options || []).map((o) => o.label.trim() || '（未入力）');
      if (item.allow_other) labels.push('その他');
      return labels.join(' / ');
    }
    case 'grid_single':
    case 'grid_multiple':
    case 'legacy_schedule':
      return `${(item.rows || []).length} 行 × ${(item.columns || []).length} 列`;
    case 'linear_scale':
      return `${item.scale_min ?? 1} 〜 ${item.scale_max ?? 5}`;
    case 'rating':
      return `${item.rating_max ?? 5} 段階`;
    case 'file':
      return `最大 ${item.file_max_count ?? 1} 件・1 ファイル ${item.file_max_mb ?? 10}MB`;
    case 'date':
      return `${item.include_year === false ? '年なし' : '年あり'}・${item.include_time ? '時刻あり' : '時刻なし'}`;
    case 'time':
      return item.time_mode === 'duration' ? '経過時間' : '時刻';
    case 'video_block':
      return item.video_url || '';
    case 'image_block':
      return item.image_alt || (item.image_path ? '画像' : '');
    default:
      return '';
  }
}

// ============================================================
// 選択肢 / 行 / 列の共通エディタ（末尾に常時 1 本の空行）
// ============================================================
interface LabelRow { id: string; label: string; goto?: GotoTarget }

interface LabelRowsProps {
  rows: LabelRow[];
  idPrefix: string;
  /** 「選択肢」「行」「列」 */
  noun: string;
  onRowsChange: (next: LabelRow[]) => void;
  symbolOf?: (index: number) => React.ReactNode;
  placeholderOf?: (index: number) => string;
  renderUnder?: (row: LabelRow, index: number) => React.ReactNode;
  hasResponses?: boolean;
  responseCount?: number;
  keepAtLeast?: number;
}

function LabelRows({
  rows, idPrefix, noun, onRowsChange, symbolOf, placeholderOf, renderUnder,
  hasResponses, responseCount, keepAtLeast = 1,
}: LabelRowsProps) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const pendingFocus = useRef<number | null>(null);
  const originals = useRef<Record<string, string>>({});
  const [renamed, setRenamed] = useState<string[]>([]);

  useEffect(() => {
    const map: Record<string, string> = {};
    for (const r of rows) map[r.id] = r.label;
    originals.current = map;
    // 初期ラベルの記録は初回のみ（以降は編集検知に使う）
  }, []);

  useEffect(() => {
    const idx = pendingFocus.current;
    if (idx == null) return;
    pendingFocus.current = null;
    const el = listRef.current?.querySelector<HTMLInputElement>(`input[data-row="${idx}"]`);
    if (!el) return;
    el.focus();
    const v = el.value;
    try { el.setSelectionRange(v.length, v.length); } catch { /* 一部の input では不可 */ }
  });

  const setLabel = (index: number, label: string) => {
    if (index >= rows.length) {
      if (!label) return;
      onRowsChange([...rows, { id: newId(idPrefix), label }]);
      return;
    }
    const next = rows.slice();
    next[index] = { ...next[index], label };
    onRowsChange(next);
  };

  const insertAfter = (index: number) => {
    const next = rows.slice();
    next.splice(index + 1, 0, { id: newId(idPrefix), label: '' });
    pendingFocus.current = index + 1;
    onRowsChange(next);
  };

  const removeAt = (index: number, focusPrev = false) => {
    if (index >= rows.length || rows.length <= keepAtLeast) return;
    if (focusPrev) pendingFocus.current = Math.max(0, index - 1);
    onRowsChange(rows.filter((_, i) => i !== index));
  };

  const handleKeyDown = (index: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      if (isComposingEvent(e)) return;
      e.preventDefault();
      if (index >= rows.length) return;
      insertAfter(index);
      return;
    }
    if (e.key === 'Backspace' && e.currentTarget.value === '' && index < rows.length && rows.length > keepAtLeast) {
      e.preventDefault();
      removeAt(index, true);
    }
  };

  const handlePaste = (index: number, e: React.ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData?.getData('text') || '';
    const parts = splitPasted(text);
    if (parts.length < 2) return;
    e.preventDefault();
    const before = rows;
    const made: LabelRow[] = parts.map((p) => ({ id: newId(idPrefix), label: p }));
    const next = rows.slice();
    if (index < rows.length) {
      if (rows[index].label.trim()) next.splice(index + 1, 0, ...made);
      else next.splice(index, 1, ...made);
    } else {
      next.push(...made);
    }
    onRowsChange(next);
    toast(`${made.length} 件の${noun}を追加しました`, { actionLabel: '元に戻す', onAction: () => onRowsChange(before) });
  };

  const handleBlur = (index: number) => {
    if (index >= rows.length) return;
    const row = rows[index];
    if (!row.label.trim()) {
      if (rows.length > keepAtLeast) onRowsChange(rows.filter((_, i) => i !== index));
      return;
    }
    if (hasResponses) {
      const orig = originals.current[row.id];
      if (orig && orig.trim() && orig !== row.label) {
        setRenamed((prev) => (prev.includes(row.id) ? prev : [...prev, row.id]));
      }
    }
  };

  const dupes = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const r of rows) {
      const k = r.label.trim();
      if (k) counts[k] = (counts[k] || 0) + 1;
    }
    return Object.keys(counts).filter((k) => counts[k] > 1);
  }, [rows]);

  const renameNote = responseCount && responseCount > 0
    ? `これまでの ${responseCount} 件の回答は古い名前のまま集計されます`
    : 'これまでの回答は古い名前のまま集計されます';

  const view: { row: LabelRow; index: number; ghost: boolean }[] = rows.map((row, index) => ({ row, index, ghost: false }));
  view.push({ row: { id: '__ghost__', label: '' }, index: rows.length, ghost: true });

  return (
    <div ref={listRef} className="space-y-1">
      {view.map(({ row, index, ghost }) => (
        <div key={index}>
          <div className="flex items-center gap-2" style={{ minHeight: 44 }}>
            {symbolOf && <span className="flex-shrink-0 text-gray-400 flex items-center justify-center" style={{ width: 20 }}>{symbolOf(index)}</span>}
            <TextInput
              data-row={index}
              className="flex-1 min-w-0"
              value={row.label}
              placeholder={ghost ? `${noun}を追加` : (placeholderOf ? placeholderOf(index) : `${noun} ${index + 1}`)}
              enterKeyHint="next"
              maxLength={200}
              autoComplete="off"
              onChange={(e) => setLabel(index, e.target.value)}
              onKeyDown={(e) => handleKeyDown(index, e)}
              onPaste={(e) => handlePaste(index, e)}
              onBlur={() => handleBlur(index)}
            />
            <IconButton
              label={`${noun}を削除`}
              onClick={() => removeAt(index)}
              disabled={ghost || rows.length <= keepAtLeast}
              style={{ visibility: !ghost && rows.length > keepAtLeast ? undefined : 'hidden', width: 44, height: 44 }}
            >
              <X className="w-4 h-4" />
            </IconButton>
          </div>
          {!ghost && dupes.includes(row.label.trim()) && (
            <p className="text-xs text-red-600">同じ{noun}があります</p>
          )}
          {!ghost && renamed.includes(row.id) && (
            <p className="text-xs" style={{ color: COLORS.warning }}>{renameNote}</p>
          )}
          {!ghost && renderUnder && renderUnder(row, index)}
        </div>
      ))}
    </div>
  );
}

// ============================================================
// 定型の選択肢
// ============================================================
const PRESETS: { key: string; label: string; values: string[] }[] = [
  { key: 'grade', label: '学年', values: ['1年', '2年', '3年', '4年'] },
  { key: 'department', label: '学科', values: ACADEMIC_ORDER },
  { key: 'yesno', label: 'はい / いいえ', values: ['はい', 'いいえ'] },
  { key: 'attend', label: '参加 / 不参加 / 未定', values: ['参加', '不参加', '未定'] },
  { key: 'five', label: 'とても良い 〜 とても悪い', values: ['とても良い', '良い', '普通', '悪い', 'とても悪い'] },
];

function PresetSheet({ open, onClose, onPick }: { open: boolean; onClose: () => void; onPick: (values: string[]) => void }) {
  return (
    <BottomSheet open={open} onClose={onClose} title="定型の選択肢">
      <div className="space-y-2">
        {PRESETS.map((p) => (
          <button
            key={p.key}
            type="button"
            onClick={() => onPick(p.values)}
            className="w-full text-left px-3 py-2 border border-gray-200 rounded-xl hover:bg-gray-50 transition-colors"
            style={{ minHeight: 56 }}
          >
            <span className="text-sm text-gray-900" style={{ fontWeight: 600 }}>{p.label}</span>
            <span className="block text-xs text-gray-500 truncate">{p.values.join(' / ')}</span>
          </button>
        ))}
      </div>
    </BottomSheet>
  );
}

// ============================================================
// 入力の検証（UX §2.7）
// ============================================================
function ValidationPanel({ item, patch, onRemove }: { item: SurveyItem; patch: (p: Partial<SurveyItem>) => void; onRemove: () => void }) {
  const v = item.validation;
  const [test, setTest] = useState('');
  const kinds: { value: '' | ValidationKind; label: string }[] = item.type === 'long_text'
    ? [{ value: '', label: 'なし' }, { value: 'length', label: '文字数' }]
    : [
        { value: '', label: 'なし' },
        { value: 'length', label: '文字数' },
        { value: 'number', label: '数値' },
        { value: 'email', label: 'メールアドレス' },
        { value: 'url', label: 'URL' },
        { value: 'regex', label: '正規表現' },
      ];

  const regexOk = useMemo(() => {
    if (!v || v.kind !== 'regex' || !v.pattern || !test) return null;
    try { return new RegExp(v.pattern).test(test); } catch { return null; }
  }, [v, test]);

  const setKind = (kind: string) => {
    if (!kind) { patch({ validation: undefined }); return; }
    patch({ validation: { ...(v || {}), kind: kind as ValidationKind } });
  };
  const setField = (key: 'min' | 'max', raw: string) => {
    const next: ValidationRule = { kind: v?.kind || 'length', ...(v || {}) };
    if (key === 'min') next.min = toInt(raw);
    else next.max = toInt(raw);
    patch({ validation: next });
  };

  return (
    <div className="bg-gray-50 border border-gray-200 rounded-lg p-3 space-y-2">
      <Field label="検証">
        <SelectInput value={v?.kind || ''} onChange={(e) => setKind(e.target.value)}>
          {kinds.map((k) => <option key={k.value || 'none'} value={k.value}>{k.label}</option>)}
        </SelectInput>
      </Field>

      {(v?.kind === 'length' || v?.kind === 'number') && (
        <div className="flex items-center gap-2">
          <TextInput
            inputMode="numeric"
            className="flex-1 min-w-0"
            placeholder="最小"
            value={v.min ?? ''}
            onChange={(e) => setField('min', e.target.value)}
          />
          <span className="text-sm text-gray-500">〜</span>
          <TextInput
            inputMode="numeric"
            className="flex-1 min-w-0"
            placeholder="最大"
            value={v.max ?? ''}
            onChange={(e) => setField('max', e.target.value)}
          />
        </div>
      )}

      {v?.kind === 'number' && (
        <Toggle label="整数のみ" on={!!v.integer} onChange={(on) => patch({ validation: { ...v, integer: on } })} />
      )}

      {v?.kind === 'regex' && (
        <div className="space-y-2">
          <Field label="パターン">
            <TextInput
              value={v.pattern || ''}
              placeholder="例: ^[0-9]{7}$"
              autoComplete="off"
              onChange={(e) => patch({ validation: { ...v, pattern: e.target.value } })}
            />
          </Field>
          <Field label="テスト入力">
            <div className="flex items-center gap-2">
              <TextInput className="flex-1 min-w-0" value={test} placeholder="ここに打つと判定します" onChange={(e) => setTest(e.target.value)} />
              {regexOk === true && <Check className="w-5 h-5 flex-shrink-0" style={{ color: COLORS.success }} />}
              {regexOk === false && <X className="w-5 h-5 flex-shrink-0" style={{ color: COLORS.danger }} />}
            </div>
          </Field>
        </div>
      )}

      {v && (
        <Field label="エラーメッセージ（任意）">
          <TextInput
            value={v.message || ''}
            placeholder="例: 学籍番号は 7 桁の数字です"
            maxLength={100}
            onChange={(e) => patch({ validation: { ...v, message: e.target.value } })}
          />
        </Field>
      )}

      <button type="button" className="text-sm text-red-600 text-left" style={{ minHeight: 44 }} onClick={onRemove}>検証を削除</button>
    </div>
  );
}

// ============================================================
// ⋮ メニューの行
// ============================================================
function MenuRow({ icon, label, onClick, tone }: { icon?: React.ReactNode; label: string; onClick: () => void; tone?: 'red' }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`w-full text-left flex items-center gap-3 px-2 rounded-lg hover:bg-gray-50 transition-colors ${tone === 'red' ? 'text-red-600' : 'text-gray-900'}`}
      style={{ minHeight: 48 }}
    >
      {icon}
      <span className="text-sm">{label}</span>
    </button>
  );
}

// ============================================================
// 本体
// ============================================================
const FILE_ACCEPTS: { value: FileAcceptGroup; label: string }[] = [
  { value: 'any', label: 'すべて' },
  { value: 'image', label: '画像' },
  { value: 'pdf', label: 'PDF' },
  { value: 'document', label: '文書' },
  { value: 'spreadsheet', label: '表計算' },
  { value: 'presentation', label: 'スライド' },
  { value: 'video', label: '動画' },
  { value: 'audio', label: '音声' },
];

export function ItemEditor({
  item, questionNumber, expanded, sections, hasResponses, organizationId, surveyId,
  onChange, onExpand, onDuplicate, onDelete, onMove, canMoveUp, canMoveDown,
  onCollapse, onAddBelow, onAddSection, responseCount,
}: ItemEditorProps) {
  const itemRef = useRef(item);
  itemRef.current = item;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const [typeOpen, setTypeOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [presetOpen, setPresetOpen] = useState(false);
  const [pendingType, setPendingType] = useState<ItemType | null>(null);
  const [recent, setRecent] = useState<ItemType[]>(() => loadRecentTypes());
  const [descOpen, setDescOpen] = useState(false);
  const [validationOpen, setValidationOpen] = useState(false);
  const [limitOpen, setLimitOpen] = useState(false);
  const [branchOpen, setBranchOpen] = useState(false);

  // 画像アップロード
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const lastFileRef = useRef<File | null>(null);
  const timerRef = useRef<number | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadPct, setUploadPct] = useState(0);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const stopTimer = useCallback(() => {
    if (timerRef.current !== null) { window.clearInterval(timerRef.current); timerRef.current = null; }
  }, []);

  useEffect(() => () => { if (timerRef.current !== null) window.clearInterval(timerRef.current); }, []);

  const patch = useCallback((p: Partial<SurveyItem>) => {
    onChangeRef.current({ ...itemRef.current, ...p });
  }, []);

  const doUpload = useCallback(async (file: File) => {
    lastFileRef.current = file;
    setUploadError(null);
    setUploading(true);
    setUploadPct(8);
    stopTimer();
    timerRef.current = window.setInterval(() => setUploadPct((p) => (p < 90 ? p + 7 : p)), 200);
    try {
      const res = await uploadSurveyMedia(organizationId, surveyId, file);
      setUploadPct(100);
      onChangeRef.current({ ...itemRef.current, image_path: res.path, image_url: res.url });
    } catch (e) {
      setUploadError(e instanceof ApiError ? e.message : '画像をアップロードできませんでした');
    } finally {
      stopTimer();
      setUploading(false);
    }
  }, [organizationId, surveyId, stopTimer]);

  // 想定外のタイプ（将来の追加・取り込み崩れ）でも落とさない
  const meta = ITEM_TYPE_META[item.type] || { label: String(item.type), short: String(item.type), icon: 'Type', group: 'text' as const };
  const isBlock = isBlockType(item.type);
  const isChoice = CHOICE_TYPES.includes(item.type);
  const isGrid = GRID_TYPES.includes(item.type);
  const isText = TEXT_TYPES.includes(item.type);
  const options = item.options || [];
  const gridRows = item.rows || [];
  const gridColumns = item.columns || [];
  const branchUsed = options.some((o) => o.goto && o.goto !== 'next');
  const branchOn = branchOpen || branchUsed;
  const showDesc = descOpen || !!item.description;
  const showValidation = validationOpen || !!item.validation;
  const showLimit = limitOpen || item.min_select !== undefined || item.max_select !== undefined;
  const limitError = item.min_select !== undefined && item.max_select !== undefined && item.min_select > item.max_select;
  const countText = responseCount && responseCount > 0 ? ` ${responseCount} 件の` : '';

  // ---------- 折りたたみ ----------
  if (!expanded) {
    const summary = describeItem(item);
    return (
      <div className="bg-white rounded-xl shadow-sm p-3">
        <div className="flex items-center gap-2">
          <div
            role="button"
            tabIndex={0}
            onClick={onExpand}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onExpand(); } }}
            className="flex-1 min-w-0 text-left cursor-pointer"
          >
            <div className="flex items-center gap-1 flex-wrap">
              {questionNumber !== null && <span className="text-xs text-gray-500">Q{questionNumber}</span>}
              <Badge tone="gray">{meta.label}</Badge>
              {!isBlock && item.required && (
                <span title="必須" aria-label="必須" style={{ width: 6, height: 6, borderRadius: 999, backgroundColor: COLORS.danger, display: 'inline-block' }} />
              )}
              {branchUsed && <GitBranch className="w-3 h-3 text-gray-400" />}
              {item.validation && <ShieldCheck className="w-3 h-3 text-gray-400" />}
              {item.shuffle_options && <Shuffle className="w-3 h-3 text-gray-400" />}
            </div>
            {item.title.trim()
              ? <div className="text-sm text-gray-900 truncate">{item.title}</div>
              : <div className="text-sm text-red-500 truncate">{isBlock ? '見出しが未入力' : '質問文が未入力'}</div>}
            {summary && <div className="text-xs text-gray-400 truncate">{summary}</div>}
          </div>
          <IconButton label="上へ移動" disabled={!canMoveUp} onClick={() => onMove(-1)}><ChevronUp className="w-5 h-5" /></IconButton>
          <IconButton label="下へ移動" disabled={!canMoveDown} onClick={() => onMove(1)}><ChevronDown className="w-5 h-5" /></IconButton>
        </div>
      </div>
    );
  }

  // ---------- タイプ変更 ----------
  const applyType = (next: ItemType) => {
    setRecent(pushRecentType(next));
    onChangeRef.current(convertItem(itemRef.current, next));
  };
  const handlePickType = (next: ItemType) => {
    setTypeOpen(false);
    if (next === item.type) return;
    if (hasResponses && !isPreservingConversion(item.type, next)) { setPendingType(next); return; }
    applyType(next);
  };

  const setOptions = (next: LabelRow[]) => patch({ options: next });
  const setGoto = (index: number, value: string) => {
    const next = options.slice();
    next[index] = { ...next[index], goto: value === 'next' ? undefined : value };
    patch({ options: next });
  };
  const applyPreset = (values: string[]) => {
    setPresetOpen(false);
    const before = options;
    const kept = options.filter((o) => o.label.trim());
    patch({ options: [...kept, ...values.map((v) => ({ id: newId('opt'), label: v }))] });
    toast(`${values.length} 件の選択肢を追加しました`, { actionLabel: '元に戻す', onAction: () => patch({ options: before }) });
  };
  const toggleAccept = (v: FileAcceptGroup) => {
    const cur = item.file_accept && item.file_accept.length ? item.file_accept : (['any'] as FileAcceptGroup[]);
    if (v === 'any') { patch({ file_accept: ['any'] }); return; }
    const without = cur.filter((a) => a !== 'any');
    const next = without.includes(v) ? without.filter((a) => a !== v) : [...without, v];
    patch({ file_accept: next.length ? next : ['any'] });
  };
  const acceptSelected = (v: FileAcceptGroup) => {
    const cur = item.file_accept && item.file_accept.length ? item.file_accept : (['any'] as FileAcceptGroup[]);
    return cur.includes(v);
  };

  const optionSymbol = (index: number) => {
    if (item.type === 'single') return <Circle className="w-4 h-4" />;
    if (item.type === 'multiple') return <Square className="w-4 h-4" />;
    return <span className="text-sm text-gray-500">{index + 1}.</span>;
  };

  const videoId = item.type === 'video_block' ? parseYouTubeId(item.video_url || '') : null;

  // ---------- 展開 ----------
  return (
    <div className="bg-white rounded-xl shadow-md p-4 space-y-3" style={{ borderLeft: '4px solid var(--color-blue-500)' }}>
      {/* 行 1: タイプ / 必須 / ⋮ */}
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => setTypeOpen(true)}
          disabled={item.type === 'legacy_schedule'}
          className="inline-flex items-center gap-2 px-3 py-2 bg-gray-100 rounded-lg text-sm min-w-0 disabled:opacity-50"
          style={{ minHeight: 44 }}
        >
          <ItemTypeIcon type={item.type} className="w-4 h-4" />
          <span className="truncate">{meta.label}</span>
          <ChevronDown className="w-4 h-4 flex-shrink-0" />
        </button>
        <div className="flex-1" />
        {!isBlock && item.type !== 'legacy_schedule' && (
          <>
            <span className="text-xs text-gray-500 whitespace-nowrap">必須</span>
            <Toggle on={!!item.required} onChange={(v) => patch({ required: v })} />
          </>
        )}
        <IconButton label="この設問の操作" onClick={() => setMenuOpen(true)}><MoreVertical className="w-5 h-5" /></IconButton>
      </div>

      {/* 行 2: 質問文（title_block は専用パネルで編集） */}
      {item.type !== 'title_block' && (
        <InlineInput
          value={item.title}
          placeholder={isBlock ? '見出し（任意）' : '質問を入力'}
          maxLength={300}
          enterKeyHint="next"
          onChange={(e) => patch({ title: e.target.value })}
        />
      )}

      {/* 行 3: 説明 */}
      {item.type !== 'title_block' && (
        showDesc ? (
          <div className="flex items-start gap-2">
            <TextArea
              rows={1}
              value={item.description || ''}
              placeholder="説明（任意）"
              maxLength={1000}
              onChange={(e) => patch({ description: e.target.value })}
            />
            <IconButton label="説明を削除" onClick={() => { setDescOpen(false); patch({ description: '' }); }}><X className="w-4 h-4" /></IconButton>
          </div>
        ) : (
          <button type="button" className="text-sm text-gray-400 text-left" style={{ minHeight: 44 }} onClick={() => setDescOpen(true)}>
            説明を追加（任意）
          </button>
        )
      )}

      {/* 行 4: タイプ別エディタ */}
      {item.type === 'short_text' && (
        <div className="bg-gray-50 rounded-lg px-3 py-2 text-sm text-gray-400">短文の回答</div>
      )}
      {item.type === 'long_text' && (
        <div className="bg-gray-50 rounded-lg px-3 py-2 text-sm text-gray-400" style={{ minHeight: 64 }}>長文の回答</div>
      )}
      {isText && (
        <Field label="入力のヒント（任意）">
          <TextInput
            value={item.placeholder || ''}
            placeholder="例: 山田 太郎"
            maxLength={100}
            onChange={(e) => patch({ placeholder: e.target.value })}
          />
        </Field>
      )}
      {isText && showValidation && (
        <ValidationPanel item={item} patch={patch} onRemove={() => { setValidationOpen(false); patch({ validation: undefined }); }} />
      )}

      {isChoice && (
        <div className="space-y-2">
          <LabelRows
            rows={options}
            idPrefix="opt"
            noun="選択肢"
            symbolOf={optionSymbol}
            placeholderOf={(i) => `選択肢 ${i + 1}`}
            onRowsChange={setOptions}
            hasResponses={hasResponses}
            responseCount={responseCount}
            renderUnder={(row, index) => (
              branchOn && (item.type === 'single' || item.type === 'dropdown') && sections.length > 1 && index < options.length ? (
                <div className="mt-1">
                  <SelectInput value={row.goto || 'next'} onChange={(e) => setGoto(index, e.target.value)}>
                    <option value="next">→ 次のセクションへ進む</option>
                    {sections.map((s, i) => (
                      <option key={s.id} value={s.id}>{`→ セクション ${i + 1}:「${s.title || `セクション ${i + 1}`}」`}</option>
                    ))}
                    <option value="submit">→ フォームを送信</option>
                  </SelectInput>
                </div>
              ) : null
            )}
          />

          {item.allow_other && (
            <div className="flex items-center gap-2" style={{ minHeight: 44 }}>
              <span className="flex-shrink-0 text-gray-400 flex items-center justify-center" style={{ width: 20 }}>{optionSymbol(options.length)}</span>
              <div className="flex-1 min-w-0 text-sm text-gray-500">その他…</div>
              <IconButton label="「その他」を削除" onClick={() => patch({ allow_other: false })} style={{ width: 44, height: 44 }}><X className="w-4 h-4" /></IconButton>
            </div>
          )}

          {branchOn && (item.type === 'single' || item.type === 'dropdown') && (
            sections.length > 1
              ? <p className="text-xs text-gray-500">分岐があるときは、進捗バーは目安の表示になります</p>
              : (
                <Banner tone="info" action={onAddSection ? <Button size="sm" onClick={onAddSection}>セクションを追加</Button> : undefined}>
                  分岐にはセクションが 2 つ以上必要です
                </Banner>
              )
          )}

          <div className="flex gap-3 text-sm">
            {(item.type === 'single' || item.type === 'multiple') && !item.allow_other && (
              <button type="button" className="text-blue-600 text-left" style={{ minHeight: 44 }} onClick={() => patch({ allow_other: true })}>
                ＋「その他」を追加
              </button>
            )}
            <button type="button" className="text-blue-600 text-left" style={{ minHeight: 44 }} onClick={() => setPresetOpen(true)}>
              定型から選ぶ
            </button>
          </div>

          {item.type === 'multiple' && showLimit && (
            <div className="bg-gray-50 border border-gray-200 rounded-lg p-3 space-y-2">
              <p className="text-xs text-gray-500">選択数の制限（空 = 制限なし）</p>
              <div className="flex items-center gap-2">
                <TextInput
                  inputMode="numeric"
                  className="flex-1 min-w-0"
                  error={limitError}
                  placeholder="最小"
                  value={item.min_select ?? ''}
                  onChange={(e) => patch({ min_select: toInt(e.target.value) })}
                />
                <span className="text-sm text-gray-500">〜</span>
                <TextInput
                  inputMode="numeric"
                  className="flex-1 min-w-0"
                  error={limitError}
                  placeholder="最大"
                  value={item.max_select ?? ''}
                  onChange={(e) => patch({ max_select: toInt(e.target.value) })}
                />
                <span className="text-sm text-gray-500">個</span>
              </div>
              {limitError && <p className="text-xs text-red-600">最小は最大以下にしてください</p>}
            </div>
          )}
        </div>
      )}

      {item.type === 'linear_scale' && (
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <div style={{ width: 88 }}>
              <SelectInput value={String(item.scale_min ?? 1)} onChange={(e) => patch({ scale_min: (Number(e.target.value) === 0 ? 0 : 1) })}>
                <option value="0">0</option>
                <option value="1">1</option>
              </SelectInput>
            </div>
            <span className="text-sm text-gray-500">〜</span>
            <div style={{ width: 88 }}>
              <SelectInput value={String(item.scale_max ?? 5)} onChange={(e) => patch({ scale_max: Number(e.target.value) })}>
                {[2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => <option key={n} value={n}>{n}</option>)}
              </SelectInput>
            </div>
          </div>
          <TextInput
            value={item.scale_min_label || ''}
            placeholder={`${item.scale_min ?? 1} のラベル（任意）`}
            maxLength={60}
            onChange={(e) => patch({ scale_min_label: e.target.value })}
          />
          <TextInput
            value={item.scale_max_label || ''}
            placeholder={`${item.scale_max ?? 5} のラベル（任意）`}
            maxLength={60}
            onChange={(e) => patch({ scale_max_label: e.target.value })}
          />
        </div>
      )}

      {item.type === 'rating' && (
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <span className="text-sm text-gray-700">星の数</span>
            <div style={{ width: 88 }}>
              <SelectInput value={String(item.rating_max ?? 5)} onChange={(e) => patch({ rating_max: Number(e.target.value) })}>
                {[3, 4, 5, 6, 7, 8, 9, 10].map((n) => <option key={n} value={n}>{n}</option>)}
              </SelectInput>
            </div>
          </div>
          <Segmented
            value={item.rating_icon || 'star'}
            onChange={(v) => patch({ rating_icon: v })}
            options={[
              { value: 'star', label: <Star className="w-4 h-4" /> },
              { value: 'heart', label: <Heart className="w-4 h-4" /> },
              { value: 'thumb', label: <ThumbsUp className="w-4 h-4" /> },
            ]}
          />
        </div>
      )}

      {isGrid && (
        <div className="space-y-3">
          <div className="space-y-1">
            <p className="text-xs text-gray-500">行</p>
            <LabelRows
              rows={gridRows}
              idPrefix="row"
              noun="行"
              placeholderOf={(i) => `行 ${i + 1}`}
              onRowsChange={(next) => patch({ rows: next })}
              hasResponses={hasResponses}
              responseCount={responseCount}
            />
          </div>
          <div className="space-y-1">
            <p className="text-xs text-gray-500">列</p>
            <LabelRows
              rows={gridColumns}
              idPrefix="col"
              noun="列"
              placeholderOf={(i) => `列 ${i + 1}`}
              onRowsChange={(next) => patch({ columns: next })}
              hasResponses={hasResponses}
              responseCount={responseCount}
            />
          </div>
        </div>
      )}

      {item.type === 'date' && (
        <div className="flex flex-wrap gap-2">
          <Chip selected={item.include_year !== false} onClick={() => patch({ include_year: item.include_year === false })} style={{ minHeight: 44 }}>年を含む</Chip>
          <Chip selected={!!item.include_time} onClick={() => patch({ include_time: !item.include_time })} style={{ minHeight: 44 }}>時刻を含む</Chip>
        </div>
      )}

      {item.type === 'time' && (
        <Segmented
          value={item.time_mode || 'time'}
          onChange={(v) => patch({ time_mode: v })}
          options={[{ value: 'time', label: '時刻' }, { value: 'duration', label: '経過時間' }]}
        />
      )}

      {item.type === 'file' && (
        <div className="space-y-3">
          <div className="space-y-1">
            <p className="text-xs text-gray-500">許可する種類</p>
            <div className="flex flex-wrap gap-2">
              {FILE_ACCEPTS.map((a) => (
                <Chip key={a.value} selected={acceptSelected(a.value)} onClick={() => toggleAccept(a.value)} style={{ minHeight: 44 }}>{a.label}</Chip>
              ))}
            </div>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <Field label="最大ファイル数" className="flex-1 min-w-0">
              <SelectInput value={String(item.file_max_count ?? 1)} onChange={(e) => patch({ file_max_count: Number(e.target.value) })}>
                {[1, 3, 5, 10].map((n) => <option key={n} value={n}>{n}</option>)}
              </SelectInput>
            </Field>
            <Field label="1 ファイルの上限" className="flex-1 min-w-0">
              <SelectInput value={String(item.file_max_mb ?? 10)} onChange={(e) => patch({ file_max_mb: Number(e.target.value) })}>
                {[1, 5, 10].map((n) => <option key={n} value={n}>{`${n}MB`}</option>)}
              </SelectInput>
            </Field>
          </div>
          <p className="text-xs text-gray-500">ファイルは団体の保存領域に保管され、結果を見られる人だけがダウンロードできます</p>
        </div>
      )}

      {item.type === 'title_block' && (
        <div className="space-y-2">
          <TextInput
            value={item.title}
            placeholder="タイトル"
            maxLength={200}
            style={{ fontSize: 16, fontWeight: 700 }}
            onChange={(e) => patch({ title: e.target.value })}
          />
          <TextArea
            rows={2}
            value={item.description || ''}
            placeholder="説明（任意）"
            maxLength={1000}
            onChange={(e) => patch({ description: e.target.value })}
          />
        </div>
      )}

      {item.type === 'image_block' && (
        <div className="space-y-2">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files && e.target.files[0];
              e.target.value = '';
              if (f) void doUpload(f);
            }}
          />
          {uploading && <ProgressBar value={uploadPct} label="アップロード中" />}
          {uploadError && (
            <Banner
              tone="error"
              action={<Button size="sm" onClick={() => { const f = lastFileRef.current; if (f) void doUpload(f); }}>再試行</Button>}
            >
              画像をアップロードできませんでした
            </Banner>
          )}
          {item.image_url ? (
            <div className="space-y-2">
              <img src={item.image_url} alt={item.image_alt || ''} className="rounded-lg w-full" style={{ maxHeight: 200, objectFit: 'cover' }} />
              <div className="flex items-center gap-2">
                <TextInput
                  className="flex-1 min-w-0"
                  value={item.image_alt || ''}
                  placeholder="代替テキスト（任意）"
                  maxLength={200}
                  onChange={(e) => patch({ image_alt: e.target.value })}
                />
                <IconButton label="画像を削除" tone="red" onClick={() => patch({ image_path: undefined, image_url: undefined })}><Trash2 className="w-5 h-5" /></IconButton>
              </div>
            </div>
          ) : (
            <Button icon={<ImageIcon className="w-4 h-4" />} onClick={() => fileInputRef.current?.click()} loading={uploading}>画像を選択</Button>
          )}
        </div>
      )}

      {item.type === 'video_block' && (
        <div className="space-y-2">
          <Field label="YouTube の URL">
            <TextInput
              inputMode="url"
              autoComplete="off"
              value={item.video_url || ''}
              placeholder="https://www.youtube.com/watch?v=..."
              onChange={(e) => patch({ video_url: e.target.value })}
            />
          </Field>
          {item.video_url && !videoId && <p className="text-xs text-red-600">YouTube の URL を入力してください</p>}
          {videoId && (
            <img src={`https://img.youtube.com/vi/${videoId}/hqdefault.jpg`} alt="動画のサムネイル" className="rounded-lg w-full" style={{ maxHeight: 200, objectFit: 'cover' }} />
          )}
        </div>
      )}

      {item.type === 'legacy_schedule' && (
        <Banner tone="info">旧「日程調整」の設問です。回答の集計はできますが、内容は編集できません。</Banner>
      )}

      {/* フッター */}
      <div
        className="flex items-center justify-between gap-2 flex-wrap"
        style={{ paddingTop: 12, borderTop: '1px solid var(--color-gray-100)', marginTop: 12 }}
      >
        <div className="flex items-center gap-1">
          <IconButton label="複製" onClick={onDuplicate}><Copy className="w-5 h-5" /></IconButton>
          <IconButton label="削除" tone="red" onClick={onDelete}><Trash2 className="w-5 h-5" /></IconButton>
        </div>
        <div className="flex items-center gap-1 ml-auto">
          <IconButton label="上へ移動" disabled={!canMoveUp} onClick={() => onMove(-1)}><ChevronUp className="w-5 h-5" /></IconButton>
          <IconButton label="下へ移動" disabled={!canMoveDown} onClick={() => onMove(1)}><ChevronDown className="w-5 h-5" /></IconButton>
          {onAddBelow && <Button size="sm" variant="ghost" onClick={onAddBelow}>＋ この下に</Button>}
          <Button size="sm" variant="subtle" onClick={() => (onCollapse ? onCollapse() : onExpand())}>閉じる</Button>
        </div>
      </div>

      {/* タイプ選択 */}
      <TypePickerSheet open={typeOpen} onClose={() => setTypeOpen(false)} onPick={handlePickType} recent={recent} />

      {/* 定型の選択肢 */}
      <PresetSheet open={presetOpen} onClose={() => setPresetOpen(false)} onPick={applyPreset} />

      {/* ⋮ メニュー */}
      <BottomSheet open={menuOpen} onClose={() => setMenuOpen(false)} title="この設問の操作">
        <div className="space-y-1">
          {item.type !== 'title_block' && (
            showDesc
              ? <MenuRow label="説明を削除" onClick={() => { setMenuOpen(false); setDescOpen(false); patch({ description: '' }); }} />
              : <MenuRow label="説明を追加" onClick={() => { setMenuOpen(false); setDescOpen(true); }} />
          )}
          {isText && !showValidation && <MenuRow label="入力を検証する" onClick={() => { setMenuOpen(false); setValidationOpen(true); }} />}
          {isChoice && (
            <Toggle
              label="選択肢をシャッフル"
              on={!!item.shuffle_options}
              onChange={(v) => patch({ shuffle_options: v })}
            />
          )}
          {item.type === 'multiple' && !showLimit && (
            <MenuRow label="選択数の制限" onClick={() => { setMenuOpen(false); setLimitOpen(true); }} />
          )}
          {(item.type === 'single' || item.type === 'dropdown') && (
            <Toggle
              label="回答に応じてセクションを移動"
              on={branchOn}
              onChange={(v) => {
                setBranchOpen(v);
                if (!v) patch({ options: options.map((o) => ({ id: o.id, label: o.label })) });
              }}
            />
          )}
          {isGrid && (
            <Toggle
              label="各行で回答を必須にする"
              on={!!item.require_each_row}
              onChange={(v) => patch({ require_each_row: v })}
            />
          )}
          {item.type === 'grid_single' && (
            <Toggle
              label="列ごとに 1 回だけ"
              on={!!item.one_per_column}
              onChange={(v) => patch({ one_per_column: v })}
            />
          )}
          {isChoice && <MenuRow label="定型の選択肢を挿入" onClick={() => { setMenuOpen(false); setPresetOpen(true); }} />}
          <MenuRow icon={<Copy className="w-4 h-4 text-gray-500" />} label="複製" onClick={() => { setMenuOpen(false); onDuplicate(); }} />
          <MenuRow icon={<Trash2 className="w-4 h-4" />} label="削除" tone="red" onClick={() => { setMenuOpen(false); onDelete(); }} />
        </div>
      </BottomSheet>

      {/* 破壊的なタイプ変更の確認 */}
      <ConfirmDialog
        isOpen={pendingType !== null}
        title="設問のタイプを変えますか？"
        message={`選択肢と${countText}回答の対応が失われ、集計に「選択肢にない回答」として表示されます。`}
        confirmText="変更する"
        cancelText="キャンセル"
        onConfirm={() => { const t = pendingType; setPendingType(null); if (t) applyType(t); }}
        onCancel={() => setPendingType(null)}
      />
    </div>
  );
}

export default ItemEditor;
