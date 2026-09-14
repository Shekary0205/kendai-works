/**
 * アンケート回答 — 設問入力 UI（全タイプ）
 *
 * 回答（アプリ内）・公開ページ・ビルダーのプレビューで共用する。
 * 契約: docs/specs/survey-rebuild-frontend.md §4 / UX: docs/specs/survey-rebuild-ux.md §3.2
 *
 * 制約（必読）:
 *  - クラスは src/index.css 収録分のみ（太字・サイズ・.5 系余白・絶対位置は inline style）。
 *  - タップターゲット 44px 以上、入力欄は fontSize 16px（ui.tsx の部品が満たす）。
 *  - linear_scale / rating は flex-wrap の 44x44（grid の等分割は使わない）。
 *  - グリッドは行ブロック＋列ピル（横スクロール表にしない）。
 *  - <button> の入れ子を作らない。選択状態は aria-pressed（テーマが拾う）。
 *  - history.pushState/back() は呼ばない（全画面ビューアは useBackButtonClose）。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, Camera, Heart, Paperclip, Star, ThumbsUp, Upload, X } from 'lucide-react';
import type { AnswerValue, FileAnswer, GridColumn, SurveyItem } from './schema';
import { parseYouTubeId } from './schema';
import { COLORS, IconButton, InlineInput, ProgressBar, SelectInput, TextArea, TextInput, cx, openExternal, toast } from './ui';
import { useBackButtonClose } from '../../hooks/useBackButtonClose';

// ============================================================
// アップロード中の件数（送信ボタンの抑止に使う）
// ============================================================
const UPLOAD_EVENT = 'kw-survey-upload-state';
let uploadingCount = 0;

function bumpUploading(delta: number) {
  uploadingCount = Math.max(0, uploadingCount + delta);
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(UPLOAD_EVENT));
}

/** どこかの file 設問がアップロード中かどうか（RespondFlow が送信ボタンを止めるのに使う） */
export function useUploadingFiles(): boolean {
  const [busy, setBusy] = useState(uploadingCount > 0);
  useEffect(() => {
    const handler = () => setBusy(uploadingCount > 0);
    window.addEventListener(UPLOAD_EVENT, handler);
    handler();
    return () => window.removeEventListener(UPLOAD_EVENT, handler);
  }, []);
  return busy;
}

// ============================================================
// 「その他」を選んだのに内容が空の設問（UX §3.5「その他未入力」）
//  - 「その他」の自由記述は値そのものとして answers に入るため、未入力だと値が消えて
//    schema.ts の validateAnswers では検知できない。ここで設問 ID を公開し、
//    RespondFlow が「次へ / 送信」の検証で拾う。
// ============================================================
const pendingOtherIds = new Set<string>();

function setPendingOther(itemId: string, pending: boolean): void {
  if (pending) pendingOtherIds.add(itemId);
  else pendingOtherIds.delete(itemId);
}

/** 「その他」が選択されているのに内容が空の設問 ID（表示中のものだけ） */
export function getPendingOtherIds(): string[] {
  return Array.from(pendingOtherIds);
}

export const OTHER_REQUIRED_MESSAGE = '「その他」の内容を入力してください';

/** 「その他 ON かつ未入力」をレジストリに反映する（アンマウント時は必ず解除） */
function usePendingOther(itemId: string, pending: boolean): void {
  useEffect(() => {
    setPendingOther(itemId, pending);
  }, [itemId, pending]);
  useEffect(() => () => { setPendingOther(itemId, false); }, [itemId]);
}

// ============================================================
// 値の取り出し（AnswerValue のユニオンを型安全に扱う）
// ============================================================
function asString(v: AnswerValue | undefined): string {
  return typeof v === 'string' ? v : '';
}
function asStringList(v: AnswerValue | undefined): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const x of v as unknown[]) if (typeof x === 'string') out.push(x);
  return out;
}
function asNumber(v: AnswerValue | undefined): number | null {
  return typeof v === 'number' && !Number.isNaN(v) ? v : null;
}
function asStringMap(v: AnswerValue | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (typeof x === 'string' && x) out[k] = x;
    else if (Array.isArray(x) && x.length && typeof x[0] === 'string') out[k] = x[0];
  }
  return out;
}
function asListMap(v: AnswerValue | undefined): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (Array.isArray(x)) out[k] = x.filter((y): y is string => typeof y === 'string');
    else if (typeof x === 'string' && x) out[k] = [x];
  }
  return out;
}
function asFiles(v: AnswerValue | undefined): FileAnswer[] {
  if (!Array.isArray(v)) return [];
  const out: FileAnswer[] = [];
  for (const f of v as unknown[]) {
    if (f && typeof f === 'object' && typeof (f as FileAnswer).path === 'string') out.push(f as FileAnswer);
  }
  return out;
}
function toHalfWidth(s: string): string {
  return s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
}
function pad2(n: number): string {
  return String(Math.max(0, Math.floor(n))).padStart(2, '0');
}

// ============================================================
// 共通の見た目
// ============================================================
const ROW_BASE = 'flex items-center gap-3 px-3 py-3 border rounded-lg cursor-pointer transition-colors';
const ROW_ON = 'border-blue-500 bg-blue-50';
const ROW_OFF = 'border-gray-200 hover:bg-gray-50';
const PILL_BASE = 'px-3 py-2 rounded-full border text-sm transition-colors';
const PILL_ON = 'bg-blue-500 text-white border-blue-500';
const PILL_OFF = 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50';

interface BodyProps {
  item: SurveyItem;
  value: AnswerValue | undefined;
  onChange: (v: AnswerValue | undefined) => void;
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string;
  enterKeyHint?: 'next' | 'done';
}

// ============================================================
// 記述式 / 段落
// ============================================================
function ShortTextBody({ item, value, onChange, disabled, invalid, describedBy, enterKeyHint }: BodyProps) {
  const v = asString(value);
  const rule = item.validation;
  const maxLen = rule && rule.kind === 'length' ? rule.max : undefined;
  const kind = rule ? rule.kind : undefined;
  return (
    <div>
      <TextInput
        value={v}
        disabled={disabled}
        error={invalid}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        placeholder={item.placeholder || ''}
        type={kind === 'email' ? 'email' : kind === 'url' ? 'url' : 'text'}
        inputMode={kind === 'email' ? 'email' : kind === 'url' ? 'url' : kind === 'number' ? 'decimal' : undefined}
        autoCapitalize={kind === 'email' || kind === 'url' ? 'off' : undefined}
        autoCorrect={kind === 'email' || kind === 'url' ? 'off' : undefined}
        enterKeyHint={enterKeyHint || 'next'}
        onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}
      />
      {maxLen !== undefined && (
        <div className="text-xs text-gray-400 text-right mt-1">{`${v.length} / ${maxLen}`}</div>
      )}
    </div>
  );
}

function LongTextBody({ item, value, onChange, disabled, invalid, describedBy }: BodyProps) {
  const v = asString(value);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const grow = useCallback((el: HTMLTextAreaElement | null) => {
    if (!el) return;
    const max = Math.round((typeof window !== 'undefined' ? window.innerHeight : 800) * 0.4);
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight + 2, max)}px`;
  }, []);
  useEffect(() => {
    const el = wrapRef.current ? wrapRef.current.querySelector('textarea') : null;
    grow(el);
  }, [v, grow]);
  const rule = item.validation;
  const maxLen = rule && rule.kind === 'length' ? rule.max : undefined;
  return (
    <div ref={wrapRef}>
      <TextArea
        rows={3}
        value={v}
        disabled={disabled}
        error={invalid}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        placeholder={item.placeholder || ''}
        onChange={(e) => {
          grow(e.currentTarget);
          onChange(e.target.value === '' ? undefined : e.target.value);
        }}
      />
      {maxLen !== undefined && (
        <div className="text-xs text-gray-400 text-right mt-1">{`${v.length} / ${maxLen}`}</div>
      )}
    </div>
  );
}

// ============================================================
// ラジオボタン（single）
// ============================================================
function SingleBody({ item, value, onChange, disabled, invalid, describedBy }: BodyProps) {
  const options = item.options || [];
  const labels = options.map((o) => o.label);
  const v = asString(value);
  const otherFromValue = !!item.allow_other && v !== '' && !labels.includes(v);
  const [otherOn, setOtherOn] = useState(otherFromValue);
  const [otherDraft, setOtherDraft] = useState(otherFromValue ? v : '');
  const otherSelected = otherFromValue || (otherOn && v === '');
  const otherText = otherFromValue ? v : otherDraft;
  usePendingOther(item.id, otherSelected && otherText.trim() === '');

  const pick = (label: string) => {
    setOtherOn(false);
    onChange(label);
  };
  const clear = () => {
    setOtherOn(false);
    onChange(undefined);
  };

  return (
    <div className="space-y-2" role="radiogroup" aria-invalid={invalid || undefined} aria-describedby={describedBy}>
      {options.map((o) => {
        const on = !otherSelected && v === o.label;
        return (
          <label key={o.id} className={cx(ROW_BASE, on ? ROW_ON : ROW_OFF)} style={{ minHeight: 44 }}>
            <input
              type="radio"
              name={item.id}
              className="w-4 h-4 flex-shrink-0"
              checked={on}
              disabled={disabled}
              onChange={() => pick(o.label)}
              onClick={() => { if (on && !item.required) clear(); }}
            />
            <span className="text-sm text-gray-900 flex-1 min-w-0 break-words">{o.label}</span>
          </label>
        );
      })}
      {item.allow_other && (
        <label className={cx(ROW_BASE, otherSelected ? ROW_ON : ROW_OFF)} style={{ minHeight: 44 }}>
          <input
            type="radio"
            name={item.id}
            className="w-4 h-4 flex-shrink-0"
            checked={otherSelected}
            disabled={disabled}
            onChange={() => {
              setOtherOn(true);
              onChange(otherDraft === '' ? undefined : otherDraft);
            }}
            onClick={() => { if (otherSelected && !item.required) clear(); }}
          />
          <span className="text-sm text-gray-900 flex-shrink-0">その他</span>
          {otherSelected && (
            <InlineInput
              value={otherText}
              disabled={disabled}
              placeholder="内容を入力"
              enterKeyHint="next"
              autoFocus
              onChange={(e) => {
                const t = e.target.value;
                setOtherDraft(t);
                setOtherOn(true);
                onChange(t === '' ? undefined : t);
              }}
            />
          )}
        </label>
      )}
    </div>
  );
}

// ============================================================
// チェックボックス（multiple）
// ============================================================
function MultipleBody({ item, value, onChange, disabled, invalid, describedBy }: BodyProps) {
  const options = item.options || [];
  const labels = options.map((o) => o.label);
  const selected = asStringList(value);
  const otherValue = item.allow_other ? selected.find((x) => !labels.includes(x)) : undefined;
  const [otherOn, setOtherOn] = useState(otherValue !== undefined);
  const [otherDraft, setOtherDraft] = useState(otherValue || '');
  const otherSelected = otherValue !== undefined || otherOn;
  const otherText = otherValue !== undefined ? otherValue : otherDraft;
  usePendingOther(item.id, otherSelected && otherText.trim() === '');

  const [limitRow, setLimitRow] = useState<string | null>(null);
  const limitTimer = useRef<number | null>(null);
  useEffect(() => () => { if (limitTimer.current) window.clearTimeout(limitTimer.current); }, []);
  const flashLimit = (id: string) => {
    setLimitRow(id);
    if (limitTimer.current) window.clearTimeout(limitTimer.current);
    limitTimer.current = window.setTimeout(() => setLimitRow(null), 2000);
  };

  const max = item.max_select && item.max_select > 0 ? item.max_select : undefined;
  const full = max !== undefined && selected.length >= max;

  const emit = (next: string[]) => onChange(next.length ? next : undefined);

  const toggle = (label: string, rowId: string) => {
    if (selected.includes(label)) {
      emit(selected.filter((x) => x !== label));
      return;
    }
    if (full) { flashLimit(rowId); return; }
    emit([...selected, label]);
  };

  const setOtherText = (t: string) => {
    setOtherDraft(t);
    const rest = selected.filter((x) => labels.includes(x));
    emit(t === '' ? rest : [...rest, t]);
  };

  const remaining = max !== undefined ? max - selected.length : null;
  const minSelect = item.min_select && item.min_select > 0 ? item.min_select : undefined;
  const needsMore = minSelect !== undefined && selected.length > 0 && selected.length < minSelect ? minSelect : null;

  return (
    <div className="space-y-2" aria-invalid={invalid || undefined} aria-describedby={describedBy}>
      {options.map((o) => {
        const on = selected.includes(o.label);
        const dim = !on && full;
        return (
          <div key={o.id}>
            <label className={cx(ROW_BASE, on ? ROW_ON : ROW_OFF, dim && 'opacity-50')} style={{ minHeight: 44 }}>
              <input
                type="checkbox"
                className="w-4 h-4 flex-shrink-0"
                checked={on}
                disabled={disabled}
                onChange={() => toggle(o.label, o.id)}
              />
              <span className="text-sm text-gray-900 flex-1 min-w-0 break-words">{o.label}</span>
            </label>
            {limitRow === o.id && max !== undefined && (
              <p className="text-xs text-red-600 mt-1">{`${max} 個まで選択できます`}</p>
            )}
          </div>
        );
      })}
      {item.allow_other && (
        <div>
          <label className={cx(ROW_BASE, otherSelected ? ROW_ON : ROW_OFF, !otherSelected && full && 'opacity-50')} style={{ minHeight: 44 }}>
            <input
              type="checkbox"
              className="w-4 h-4 flex-shrink-0"
              checked={otherSelected}
              disabled={disabled}
              onChange={() => {
                if (otherSelected) {
                  setOtherOn(false);
                  emit(selected.filter((x) => labels.includes(x)));
                  return;
                }
                if (full) { flashLimit(`${item.id}__other`); return; }
                setOtherOn(true);
                if (otherDraft) emit([...selected, otherDraft]);
              }}
            />
            <span className="text-sm text-gray-900 flex-shrink-0">その他</span>
            {otherSelected && (
              <InlineInput
                value={otherText}
                disabled={disabled}
                placeholder="内容を入力"
                enterKeyHint="next"
                autoFocus
                onChange={(e) => setOtherText(e.target.value)}
              />
            )}
          </label>
          {limitRow === `${item.id}__other` && max !== undefined && (
            <p className="text-xs text-red-600 mt-1">{`${max} 個まで選択できます`}</p>
          )}
        </div>
      )}
      {needsMore !== null ? (
        <p className="text-xs text-gray-500">{`${needsMore} 個以上選択してください`}</p>
      ) : remaining !== null && remaining > 0 ? (
        <p className="text-xs text-gray-500">{`あと ${remaining} つ選べます`}</p>
      ) : null}
    </div>
  );
}

// ============================================================
// プルダウン
// ============================================================
function DropdownBody({ item, value, onChange, disabled, invalid, describedBy }: BodyProps) {
  const v = asString(value);
  return (
    <SelectInput
      value={v}
      disabled={disabled}
      error={invalid}
      aria-invalid={invalid || undefined}
      aria-describedby={describedBy}
      onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}
    >
      <option value="">選択してください</option>
      {(item.options || []).map((o) => (
        <option key={o.id} value={o.label}>{o.label}</option>
      ))}
    </SelectInput>
  );
}

// ============================================================
// 均等目盛（linear_scale）
// ============================================================
function ScaleBody({ item, value, onChange, disabled, invalid, describedBy }: BodyProps) {
  const min = item.scale_min ?? 1;
  const max = item.scale_max ?? 5;
  const cur = asNumber(value);
  const nums: number[] = [];
  for (let i = min; i <= Math.max(min, max); i++) nums.push(i);
  return (
    <div aria-invalid={invalid || undefined} aria-describedby={describedBy}>
      <div className="flex flex-wrap gap-2 justify-center">
        {nums.map((n) => {
          const on = cur === n;
          return (
            <button
              key={n}
              type="button"
              aria-pressed={on}
              disabled={disabled}
              onClick={() => {
                if (on && !item.required) onChange(undefined);
                else onChange(n);
              }}
              className={cx('rounded-full border text-sm transition-colors flex items-center justify-center flex-shrink-0', on ? PILL_ON : PILL_OFF)}
              style={{ width: 44, height: 44, fontWeight: 600 }}
            >
              {n}
            </button>
          );
        })}
      </div>
      {(item.scale_min_label || item.scale_max_label) && (
        <div className="flex justify-between text-xs text-gray-500 mt-2 gap-2">
          <span className="min-w-0 break-words">{item.scale_min_label || ''}</span>
          <span className="min-w-0 break-words text-right">{item.scale_max_label || ''}</span>
        </div>
      )}
    </div>
  );
}

// ============================================================
// 評価（rating）
// ============================================================
function RatingBody({ item, value, onChange, disabled, invalid, describedBy }: BodyProps) {
  const max = Math.min(10, Math.max(3, item.rating_max ?? 5));
  const cur = asNumber(value) || 0;
  const icon = item.rating_icon || 'star';
  const activeColor = icon === 'heart' ? COLORS.danger : icon === 'thumb' ? COLORS.primary : 'var(--color-yellow-500)';
  const nums: number[] = [];
  for (let i = 1; i <= max; i++) nums.push(i);
  return (
    <div className="flex items-center gap-2 flex-wrap" aria-invalid={invalid || undefined} aria-describedby={describedBy}>
      <div className="flex flex-wrap gap-1">
        {nums.map((n) => {
          const on = cur >= n;
          const common = 'w-6 h-6';
          return (
            <button
              key={n}
              type="button"
              aria-pressed={cur === n}
              aria-label={`${n}`}
              disabled={disabled}
              onClick={() => { if (cur === n) onChange(undefined); else onChange(n); }}
              className="flex items-center justify-center rounded-full flex-shrink-0"
              style={{ width: 44, height: 44 }}
            >
              {icon === 'heart' ? (
                <Heart className={cx(common, !on && 'text-gray-300')} style={on ? { color: activeColor, fill: activeColor } : undefined} />
              ) : icon === 'thumb' ? (
                <ThumbsUp className={cx(common, !on && 'text-gray-300')} style={on ? { color: activeColor, fill: activeColor } : undefined} />
              ) : (
                <Star className={cx(common, !on && 'text-gray-300')} style={on ? { color: activeColor, fill: activeColor } : undefined} />
              )}
            </button>
          );
        })}
      </div>
      <span className="text-sm text-gray-600 flex-shrink-0">{cur ? `${cur} / ${max}` : `0 / ${max}`}</span>
    </div>
  );
}

// ============================================================
// グリッド（grid_single / grid_multiple / legacy_schedule）
// ============================================================
/** 旧「日程調整」設問の暗黙の列（集計側もこれをフォールバックに使う） */
export const SCHEDULE_COLUMNS: GridColumn[] = [
  { id: '○', label: '○' },
  { id: '△', label: '△' },
  { id: '×', label: '×' },
];

function GridBody({ item, value, onChange, disabled, invalid, describedBy }: BodyProps) {
  const rows = item.rows || [];
  const columns = item.columns && item.columns.length ? item.columns : (item.type === 'legacy_schedule' ? SCHEDULE_COLUMNS : []);
  const multi = item.type === 'grid_multiple';
  const single = asStringMap(value);
  const many = asListMap(value);

  // one_per_column: 列ラベル → 使用している行ラベル
  const usedBy = new Map<string, string>();
  if (item.one_per_column) {
    for (const r of rows) {
      if (multi) {
        for (const c of many[r.id] || []) if (!usedBy.has(c)) usedBy.set(c, r.label);
      } else {
        const c = single[r.id];
        if (c && !usedBy.has(c)) usedBy.set(c, r.label);
      }
    }
  }

  const emitSingle = (next: Record<string, string>) => {
    const keys = Object.keys(next);
    onChange(keys.length ? next : undefined);
  };
  const emitMany = (next: Record<string, string[]>) => {
    const keys = Object.keys(next).filter((k) => (next[k] || []).length > 0);
    if (!keys.length) { onChange(undefined); return; }
    const out: Record<string, string[]> = {};
    for (const k of keys) out[k] = next[k];
    onChange(out);
  };

  const toggle = (rowId: string, rowLabel: string, colLabel: string) => {
    if (item.one_per_column) {
      const owner = usedBy.get(colLabel);
      const mine = multi ? (many[rowId] || []).includes(colLabel) : single[rowId] === colLabel;
      if (owner && owner !== rowLabel && !mine) {
        toast(`「${colLabel}」は「${owner}」で選択済みです`);
        return;
      }
    }
    if (multi) {
      const cur = many[rowId] || [];
      const next: Record<string, string[]> = { ...many };
      next[rowId] = cur.includes(colLabel) ? cur.filter((x) => x !== colLabel) : [...cur, colLabel];
      emitMany(next);
      return;
    }
    const next: Record<string, string> = { ...single };
    if (next[rowId] === colLabel) delete next[rowId];
    else next[rowId] = colLabel;
    emitSingle(next);
  };

  return (
    <div aria-invalid={invalid || undefined} aria-describedby={describedBy}>
      {rows.map((r) => (
        <div key={r.id} style={{ borderTop: '1px solid var(--color-gray-100)', paddingTop: 8, paddingBottom: 8 }}>
          <div className="text-sm text-gray-900 mb-2 break-words">{r.label}</div>
          <div className="flex flex-wrap gap-2">
            {columns.map((c) => {
              const on = multi ? (many[r.id] || []).includes(c.label) : single[r.id] === c.label;
              const owner = item.one_per_column ? usedBy.get(c.label) : undefined;
              const dim = !on && !!owner && owner !== r.label;
              return (
                <button
                  key={c.id}
                  type="button"
                  aria-pressed={on}
                  disabled={disabled}
                  onClick={() => toggle(r.id, r.label, c.label)}
                  className={cx(PILL_BASE, on ? PILL_ON : PILL_OFF, dim && 'opacity-50')}
                  style={{ minHeight: 44, minWidth: 44 }}
                >
                  {c.label}
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

// ============================================================
// 日付
// ============================================================
const MONTHS: number[] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
function daysInMonth(month: number): number {
  if (month === 2) return 29;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function DateBody(props: BodyProps) {
  return props.item.include_year !== false ? <DateFullBody {...props} /> : <DatePartsBody {...props} />;
}

/** 年あり: ネイティブの date / datetime-local */
function DateFullBody({ item, value, onChange, disabled, invalid, describedBy }: BodyProps) {
  const v = asString(value);
  const withTime = !!item.include_time;
  return (
    <div className="flex items-center gap-2">
      <TextInput
        type={withTime ? 'datetime-local' : 'date'}
        value={v}
        disabled={disabled}
        error={invalid}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        style={{ WebkitAppearance: 'none', appearance: 'none' }}
        onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}
      />
      {!!v && !disabled && (
        <IconButton label="日付をクリア" onClick={() => onChange(undefined)}><X className="w-5 h-5" /></IconButton>
      )}
    </div>
  );
}

function parseMonthDay(v: string): { month: number; day: number; time: string } {
  const m = v.match(/^(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/);
  if (!m) return { month: 0, day: 0, time: '' };
  return { month: Number(m[1]), day: Number(m[2]), time: m[3] !== undefined ? `${m[3]}:${m[4]}` : '' };
}

/**
 * 年なし: [月 ▾][日 ▾]（＋時刻）。
 * 月だけ選んだ段階では回答値は未確定（undefined）になるため、選択中の値は
 * ローカル state で保持する（保持しないと月の選択が即座に消えてしまう）。
 */
function DatePartsBody({ item, value, onChange, disabled, invalid, describedBy }: BodyProps) {
  const v = asString(value);
  const withTime = !!item.include_time;
  const parsed = parseMonthDay(v);
  const [month, setMonth] = useState(parsed.month);
  const [day, setDay] = useState(parsed.day);
  const [time, setTime] = useState(parsed.time);

  // 外から値が入れ替わった（下書き復元・編集開始など）ときだけ取り込む
  useEffect(() => {
    if (!v) return;
    const next = parseMonthDay(v);
    setMonth(next.month);
    setDay(next.day);
    setTime(next.time);
  }, [v]);

  const emit = (mo: number, d: number, t: string) => {
    if (!mo || !d) { onChange(undefined); return; }
    const base = `${pad2(mo)}-${pad2(d)}`;
    onChange(withTime && t ? `${base}T${t}` : base);
  };
  const hasAny = !!month || !!day || !!time;

  return (
    <div className="space-y-2">
      <div className="flex gap-2 items-center">
        <SelectInput
          value={month ? String(month) : ''}
          disabled={disabled}
          error={invalid}
          aria-label="月"
          aria-describedby={describedBy}
          onChange={(e) => {
            const mo = Number(e.target.value || 0);
            const d = mo ? Math.min(day, daysInMonth(mo)) : day;
            setMonth(mo);
            setDay(d);
            emit(mo, d, time);
          }}
        >
          <option value="">月</option>
          {MONTHS.map((mo) => <option key={mo} value={mo}>{`${mo} 月`}</option>)}
        </SelectInput>
        <SelectInput
          value={day ? String(day) : ''}
          disabled={disabled}
          error={invalid}
          aria-label="日"
          onChange={(e) => {
            const d = Number(e.target.value || 0);
            setDay(d);
            emit(month, d, time);
          }}
        >
          <option value="">日</option>
          {Array.from({ length: daysInMonth(month || 1) }, (_, i) => i + 1).map((d) => (
            <option key={d} value={d}>{`${d} 日`}</option>
          ))}
        </SelectInput>
        {hasAny && !disabled && (
          <IconButton
            label="日付をクリア"
            onClick={() => { setMonth(0); setDay(0); setTime(''); onChange(undefined); }}
          >
            <X className="w-5 h-5" />
          </IconButton>
        )}
      </div>
      {withTime && (
        <TextInput
          type="time"
          value={time}
          disabled={disabled}
          aria-label="時刻"
          style={{ WebkitAppearance: 'none', appearance: 'none' }}
          onChange={(e) => { setTime(e.target.value); emit(month, day, e.target.value); }}
        />
      )}
    </div>
  );
}

// ============================================================
// 時刻 / 経過時間
// ============================================================
function TimeBody(props: BodyProps) {
  return (props.item.time_mode || 'time') === 'time' ? <ClockTimeBody {...props} /> : <DurationBody {...props} />;
}

function ClockTimeBody({ value, onChange, disabled, invalid, describedBy }: BodyProps) {
  const v = asString(value);
  return (
    <TextInput
      type="time"
      value={v}
      disabled={disabled}
      error={invalid}
      aria-invalid={invalid || undefined}
      aria-describedby={describedBy}
      style={{ WebkitAppearance: 'none', appearance: 'none' }}
      onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}
    />
  );
}

/** 経過時間: [ ]時間 [ ]分（値は 'HH:mm:ss'）。片方だけ入力した状態を保てるよう state で持つ */
function DurationBody({ value, onChange, disabled, invalid, describedBy }: BodyProps) {
  const v = asString(value);
  const parts = v.split(':');
  const [hh, setHh] = useState(parts[0] && Number(parts[0]) ? String(Number(parts[0])) : '');
  const [mm, setMm] = useState(parts[1] && Number(parts[1]) ? String(Number(parts[1])) : '');
  const seconds = parts[2] || '00';
  const composed = hh === '' && mm === '' ? '' : `${pad2(Number(hh || 0))}:${pad2(Number(mm || 0))}:${pad2(Number(seconds || 0))}`;
  const composedRef = useRef(composed);
  composedRef.current = composed;

  useEffect(() => {
    if (!v || v === composedRef.current) return;
    const p = v.split(':');
    setHh(p[0] && Number(p[0]) ? String(Number(p[0])) : '');
    setMm(p[1] && Number(p[1]) ? String(Number(p[1])) : '');
  }, [v]);

  const numOnly = (s: string) => toHalfWidth(s).replace(/[^0-9]/g, '').slice(0, 3);
  const emit = (h: string, mi: string) => {
    if (h === '' && mi === '') { onChange(undefined); return; }
    onChange(`${pad2(Number(h || 0))}:${pad2(Number(mi || 0))}:${pad2(Number(seconds || 0))}`);
  };

  return (
    <div className="flex items-center gap-2" aria-describedby={describedBy}>
      <TextInput
        value={hh}
        disabled={disabled}
        error={invalid}
        inputMode="numeric"
        aria-label="時間"
        placeholder="0"
        style={{ width: 72, textAlign: 'center' }}
        onChange={(e) => { const h = numOnly(e.target.value); setHh(h); emit(h, mm); }}
      />
      <span className="text-sm text-gray-600 flex-shrink-0">時間</span>
      <TextInput
        value={mm}
        disabled={disabled}
        error={invalid}
        inputMode="numeric"
        aria-label="分"
        placeholder="0"
        style={{ width: 72, textAlign: 'center' }}
        onChange={(e) => { const mi = numOnly(e.target.value); setMm(mi); emit(hh, mi); }}
      />
      <span className="text-sm text-gray-600 flex-shrink-0">分</span>
    </div>
  );
}

// ============================================================
// ファイル
// ============================================================
const ACCEPT_GROUPS: Record<string, { mime: string[]; ext: string[]; accept: string }> = {
  image: { mime: ['image/'], ext: ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.heif', '.bmp'], accept: 'image/*' },
  pdf: { mime: ['application/pdf'], ext: ['.pdf'], accept: '.pdf,application/pdf' },
  document: {
    mime: ['application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'text/plain', 'application/rtf'],
    ext: ['.doc', '.docx', '.txt', '.rtf', '.odt'],
    accept: '.doc,.docx,.txt,.rtf,.odt',
  },
  spreadsheet: {
    mime: ['application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'text/csv'],
    ext: ['.xls', '.xlsx', '.csv', '.ods'],
    accept: '.xls,.xlsx,.csv,.ods',
  },
  presentation: {
    mime: ['application/vnd.ms-powerpoint', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
    ext: ['.ppt', '.pptx', '.odp'],
    accept: '.ppt,.pptx,.odp',
  },
  video: { mime: ['video/'], ext: ['.mp4', '.mov', '.avi', '.webm', '.m4v'], accept: 'video/*' },
  audio: { mime: ['audio/'], ext: ['.mp3', '.wav', '.m4a', '.aac', '.ogg'], accept: 'audio/*' },
  any: { mime: [], ext: [], accept: '' },
};

function acceptAttr(groups: string[] | undefined): string {
  const list = groups && groups.length ? groups : ['any'];
  if (list.includes('any')) return '';
  return list.map((g) => (ACCEPT_GROUPS[g] ? ACCEPT_GROUPS[g].accept : '')).filter(Boolean).join(',');
}
function fileAllowed(file: File, groups: string[] | undefined): boolean {
  const list = groups && groups.length ? groups : ['any'];
  if (list.includes('any')) return true;
  const name = file.name.toLowerCase();
  const type = (file.type || '').toLowerCase();
  return list.some((g) => {
    const spec = ACCEPT_GROUPS[g];
    if (!spec) return false;
    if (spec.mime.some((m) => type === m || (m.endsWith('/') && type.startsWith(m)))) return true;
    return spec.ext.some((ex) => name.endsWith(ex));
  });
}
function formatSize(bytes: number): string {
  if (!bytes) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round((bytes / 1024 / 1024) * 10) / 10} MB`;
}

interface PendingUpload { key: string; name: string; size: number; progress: number; failed?: boolean }

function FileBody({
  item, value, onChange, disabled, invalid, describedBy, uploadFile, mode,
}: BodyProps & { uploadFile?: (file: File) => Promise<FileAnswer>; mode: 'app' | 'public' | 'preview' }) {
  const files = asFiles(value);
  const maxCount = Math.max(1, item.file_max_count ?? 1);
  const maxMb = Math.max(1, item.file_max_mb ?? 10);
  const groups = item.file_accept;
  const allowsImage = !groups || !groups.length || groups.includes('any') || groups.includes('image');

  const [pending, setPending] = useState<PendingUpload[]>([]);
  const [brokenThumbs, setBrokenThumbs] = useState<Record<string, boolean>>({});
  const inputRef = useRef<HTMLInputElement | null>(null);
  const cameraRef = useRef<HTMLInputElement | null>(null);
  const filesRef = useRef<FileAnswer[]>(files);
  filesRef.current = files;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const retryRef = useRef<Map<string, File>>(new Map());
  const previewRef = useRef<Record<string, string>>({});
  const activeRef = useRef(0);

  useEffect(() => {
    const previews = previewRef.current;
    return () => {
      if (activeRef.current) bumpUploading(-activeRef.current);
      activeRef.current = 0;
      Object.values(previews).forEach((u) => { try { URL.revokeObjectURL(u); } catch { /* noop */ } });
    };
  }, []);

  const startUpload = useCallback(async (key: string, file: File) => {
    if (!uploadFile) return;
    retryRef.current.set(key, file);
    setPending((p) => (p.some((x) => x.key === key)
      ? p.map((x) => (x.key === key ? { ...x, failed: false, progress: 8 } : x))
      : [...p, { key, name: file.name, size: file.size, progress: 8 }]));
    bumpUploading(1);
    activeRef.current += 1;
    const timer = window.setInterval(() => {
      setPending((p) => p.map((x) => (x.key === key && !x.failed && x.progress < 92 ? { ...x, progress: x.progress + 7 } : x)));
    }, 300);
    try {
      const saved = await uploadFile(file);
      if ((file.type || '').startsWith('image/')) {
        try { previewRef.current[saved.path] = URL.createObjectURL(file); } catch { /* noop */ }
      }
      const next = [...filesRef.current, saved];
      filesRef.current = next;
      onChangeRef.current(next);
      setPending((p) => p.filter((x) => x.key !== key));
      retryRef.current.delete(key);
    } catch {
      setPending((p) => p.map((x) => (x.key === key ? { ...x, failed: true, progress: 0 } : x)));
    } finally {
      window.clearInterval(timer);
      activeRef.current = Math.max(0, activeRef.current - 1);
      bumpUploading(-1);
    }
  }, [uploadFile]);

  const handlePicked = (list: FileList | null) => {
    if (!list || !list.length) return;
    let room = maxCount - (filesRef.current.length + pending.length);
    for (const f of Array.from(list)) {
      if (room <= 0) { toast(`ファイルは${maxCount}個までです`, { tone: 'error' }); break; }
      if (f.size > maxMb * 1024 * 1024) { toast(`${f.name} は ${maxMb}MB を超えています`, { tone: 'error' }); continue; }
      if (!fileAllowed(f, groups)) { toast(`${f.name} は選択できない種類です`, { tone: 'error' }); continue; }
      room -= 1;
      const key = `up_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      void startUpload(key, f);
    }
  };

  const removeFile = (path: string) => {
    const next = filesRef.current.filter((f) => f.path !== path);
    filesRef.current = next;
    onChange(next.length ? next : undefined);
    const url = previewRef.current[path];
    if (url) { try { URL.revokeObjectURL(url); } catch { /* noop */ } delete previewRef.current[path]; }
  };

  const canAdd = files.length + pending.length < maxCount;
  const accept = acceptAttr(groups);

  return (
    <div className="space-y-2" aria-invalid={invalid || undefined} aria-describedby={describedBy}>
      <input
        ref={inputRef}
        type="file"
        className="hidden"
        accept={accept || undefined}
        multiple={maxCount > 1}
        onChange={(e) => { handlePicked(e.target.files); e.target.value = ''; }}
      />
      {allowsImage && (
        <input
          ref={cameraRef}
          type="file"
          className="hidden"
          accept="image/*"
          capture="environment"
          onChange={(e) => { handlePicked(e.target.files); e.target.value = ''; }}
        />
      )}

      {canAdd && (
        <div className="flex gap-2">
          <button
            type="button"
            disabled={disabled || !uploadFile}
            onClick={() => inputRef.current && inputRef.current.click()}
            className="w-full border-2 border-dashed border-gray-300 rounded-xl p-4 text-sm text-gray-600 flex items-center justify-center gap-2 disabled:opacity-50"
          >
            <Upload className="w-5 h-5 flex-shrink-0" />
            {uploadFile ? `ファイルを選択（最大 ${maxCount} 個・${maxMb}MB まで）` : 'プレビューではファイルを選べません'}
          </button>
          {allowsImage && !!uploadFile && (
            <button
              type="button"
              disabled={disabled}
              onClick={() => cameraRef.current && cameraRef.current.click()}
              className="border-2 border-dashed border-gray-300 rounded-xl p-4 text-sm text-gray-600 flex items-center justify-center gap-2 flex-shrink-0 disabled:opacity-50"
              style={{ minWidth: 56 }}
              aria-label="カメラで撮影"
              title="カメラで撮影"
            >
              <Camera className="w-5 h-5" />
            </button>
          )}
        </div>
      )}

      {files.map((f) => {
        const preview = previewRef.current[f.path] || f.url || '';
        const isImage = (f.type || '').startsWith('image/') && !!preview && !brokenThumbs[f.path];
        return (
          <div key={f.path} className="flex items-center gap-2 text-sm border border-gray-200 rounded-lg px-3 py-2">
            {isImage
              ? (
                <img
                  src={preview}
                  alt={f.name}
                  className="w-10 h-10 rounded object-cover flex-shrink-0"
                  onError={() => setBrokenThumbs((prev) => ({ ...prev, [f.path]: true }))}
                />
              )
              : <Paperclip className="w-4 h-4 text-gray-500 flex-shrink-0" />}
            <span className="flex-1 min-w-0 truncate text-gray-900">{f.name}</span>
            <span className="text-xs text-gray-500 flex-shrink-0">{formatSize(f.size)}</span>
            {!disabled && (
              <IconButton label="削除" tone="red" onClick={() => removeFile(f.path)}><X className="w-5 h-5" /></IconButton>
            )}
          </div>
        );
      })}

      {pending.map((p) => (
        <div key={p.key} className="border border-gray-200 rounded-lg px-3 py-2">
          <div className="flex items-center gap-2 text-sm">
            <Paperclip className="w-4 h-4 text-gray-500 flex-shrink-0" />
            <span className="flex-1 min-w-0 truncate text-gray-900">{p.name}</span>
            <span className="text-xs text-gray-500 flex-shrink-0">{formatSize(p.size)}</span>
            <IconButton
              label="取り消す"
              onClick={() => { setPending((prev) => prev.filter((x) => x.key !== p.key)); retryRef.current.delete(p.key); }}
            >
              <X className="w-5 h-5" />
            </IconButton>
          </div>
          {p.failed ? (
            <div className="flex items-center gap-2 mt-1">
              <span className="text-xs text-red-600 flex-1 min-w-0">アップロードに失敗しました</span>
              <button
                type="button"
                className="text-xs text-blue-600 flex-shrink-0"
                style={{ minHeight: 44, padding: '0 8px' }}
                onClick={() => {
                  const f = retryRef.current.get(p.key);
                  if (f) void startUpload(p.key, f);
                }}
              >
                再試行
              </button>
            </div>
          ) : (
            <div className="mt-1"><ProgressBar value={p.progress} label="アップロード中" /></div>
          )}
        </div>
      ))}

      {mode === 'preview' && !uploadFile && (
        <p className="text-xs text-gray-500">送信時にはファイルを添付できます</p>
      )}
    </div>
  );
}

// ============================================================
// 表示ブロック
// ============================================================
function TitleBlockView({ item }: { item: SurveyItem }) {
  return (
    <div id={`item-${item.id}`} className="bg-gray-50 border border-gray-200 rounded-xl p-4">
      {!!item.title && <p className="text-gray-900 break-words" style={{ fontSize: 16, fontWeight: 700 }}>{item.title}</p>}
      {!!item.description && <p className="text-sm text-gray-600 whitespace-pre-wrap break-words mt-1">{item.description}</p>}
    </div>
  );
}

function ImageBlockView({ item }: { item: SurveyItem }) {
  const [open, setOpen] = useState(false);
  useBackButtonClose(open, () => setOpen(false));
  const src = item.image_url || '';
  const alt = item.image_alt || item.title || '';
  return (
    <div id={`item-${item.id}`} className="bg-white rounded-2xl shadow-lg p-4">
      {!!item.title && <p className="text-gray-900 break-words mb-2" style={{ fontSize: 15, fontWeight: 600 }}>{item.title}</p>}
      {src ? (
        <img src={src} alt={alt} className="rounded-lg w-full cursor-pointer" onClick={() => setOpen(true)} />
      ) : (
        <p className="text-sm text-gray-500">画像を表示できません</p>
      )}
      {!!item.description && <p className="text-sm text-gray-600 whitespace-pre-wrap break-words mt-2">{item.description}</p>}
      {open && (
        <div
          className="fixed inset-0 z-50 bg-black flex items-center justify-center"
          style={{ zIndex: 60 }}
          onClick={() => setOpen(false)}
          role="dialog"
          aria-modal="true"
        >
          <img src={src} alt={alt} className="w-full" style={{ maxHeight: '100%', objectFit: 'contain' }} />
          <div className="absolute" style={{ top: 8, right: 8 }}>
            <IconButton label="閉じる" onClick={() => setOpen(false)} style={{ color: '#fff' }}><X className="w-6 h-6" /></IconButton>
          </div>
        </div>
      )}
    </div>
  );
}

function VideoBlockView({ item }: { item: SurveyItem }) {
  const id = parseYouTubeId(item.video_url || '');
  return (
    <div id={`item-${item.id}`} className="bg-white rounded-2xl shadow-lg p-4">
      {!!item.title && <p className="text-gray-900 break-words mb-2" style={{ fontSize: 15, fontWeight: 600 }}>{item.title}</p>}
      {id ? (
        <div className="relative w-full overflow-hidden rounded-lg" style={{ paddingTop: '56.25%' }}>
          <iframe
            className="absolute inset-0 w-full h-full rounded-lg"
            src={`https://www.youtube-nocookie.com/embed/${id}`}
            title={item.title || '動画'}
            allow="accelerometer; encrypted-media; gyroscope; picture-in-picture;"
            allowFullScreen
            style={{ border: 0 }}
          />
        </div>
      ) : (
        <button
          type="button"
          className="bg-blue-50 text-blue-700 border border-blue-200 rounded-lg px-4 w-full flex items-center justify-center gap-2 text-sm"
          style={{ minHeight: 44, fontWeight: 600 }}
          onClick={() => item.video_url && openExternal(item.video_url)}
        >
          YouTube で開く ↗
        </button>
      )}
      {!!item.description && <p className="text-sm text-gray-600 whitespace-pre-wrap break-words mt-2">{item.description}</p>}
    </div>
  );
}

// ============================================================
// 本体
// ============================================================
export interface QuestionInputProps {
  item: SurveyItem;
  questionNumber: number | null;
  value: AnswerValue | undefined;
  onChange: (v: AnswerValue | undefined) => void;
  error?: string | null;
  disabled?: boolean;
  mode: 'app' | 'public' | 'preview';
  uploadFile?: (file: File) => Promise<FileAnswer>;
  /** 任意（契約への追加）: 入力の Enter キーのヒント。セクション最後の設問は 'done' */
  enterKeyHint?: 'next' | 'done';
}

/** 右上の補足（「複数選択可」「1〜2 個選択」など） */
function hintFor(item: SurveyItem): string {
  switch (item.type) {
    case 'multiple': {
      const min = item.min_select && item.min_select > 0 ? item.min_select : undefined;
      const max = item.max_select && item.max_select > 0 ? item.max_select : undefined;
      if (min !== undefined && max !== undefined) return `${min}〜${max} 個選択`;
      if (max !== undefined) return `${max} 個まで`;
      if (min !== undefined) return `${min} 個以上`;
      return '複数選択可';
    }
    case 'grid_multiple':
      return '各行 複数選択可';
    case 'grid_single':
      return item.require_each_row ? '各行 1 つ（全行必須）' : '各行 1 つ';
    case 'legacy_schedule':
      return '各日程 1 つ';
    default:
      return '';
  }
}

export function QuestionInput({
  item, questionNumber, value, onChange, error, disabled, mode, uploadFile, enterKeyHint,
}: QuestionInputProps) {
  // 表示ブロック（回答値を持たない）
  if (item.type === 'title_block') return <TitleBlockView item={item} />;
  if (item.type === 'image_block') return <ImageBlockView item={item} />;
  if (item.type === 'video_block') return <VideoBlockView item={item} />;

  const errId = `err-${item.id}`;
  const descId = `desc-${item.id}`;
  const describedBy = [item.description ? descId : '', error ? errId : ''].filter(Boolean).join(' ') || undefined;
  const invalid = !!error;
  const common: BodyProps = { item, value, onChange, disabled, invalid, describedBy, enterKeyHint };

  let body: React.ReactNode = null;
  switch (item.type) {
    case 'short_text': body = <ShortTextBody {...common} />; break;
    case 'long_text': body = <LongTextBody {...common} />; break;
    case 'single': body = <SingleBody {...common} />; break;
    case 'multiple': body = <MultipleBody {...common} />; break;
    case 'dropdown': body = <DropdownBody {...common} />; break;
    case 'linear_scale': body = <ScaleBody {...common} />; break;
    case 'rating': body = <RatingBody {...common} />; break;
    case 'grid_single':
    case 'grid_multiple':
    case 'legacy_schedule': body = <GridBody {...common} />; break;
    case 'date': body = <DateBody {...common} />; break;
    case 'time': body = <TimeBody {...common} />; break;
    case 'file': body = <FileBody {...common} uploadFile={uploadFile} mode={mode} />; break;
    default: body = null;
  }

  const hint = hintFor(item);

  return (
    <div id={`item-${item.id}`} className={cx('bg-white rounded-2xl shadow-lg p-4', error && 'border border-red-500')}>
      <div className="flex items-start justify-between gap-2">
        <p className="text-gray-900 flex-1 min-w-0 whitespace-pre-wrap break-words" style={{ fontSize: 15, fontWeight: 600 }}>
          {questionNumber !== null ? `Q${questionNumber} ` : ''}
          {item.title || '（無題の質問）'}
          {item.required && <span className="text-red-500">{' *'}</span>}
        </p>
        {!!hint && <span className="text-xs text-gray-500 flex-shrink-0">{hint}</span>}
      </div>
      {!!item.description && (
        <p id={descId} className="text-sm text-gray-500 whitespace-pre-wrap break-words mt-1">{item.description}</p>
      )}
      <div style={{ marginTop: 12 }}>{body}</div>
      {!!error && (
        <p id={errId} role="alert" className="text-xs text-red-600 mt-1 flex items-center gap-1">
          <AlertCircle className="w-3 h-3 flex-shrink-0" />
          {error}
        </p>
      )}
    </div>
  );
}

export default QuestionInput;
