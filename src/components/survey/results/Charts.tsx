/**
 * 結果画面のチャート部品（UX 仕様 §4.3）
 *
 * 方針:
 *  - チャートライブラリは使わない。すべて div（＋必要なら SVG）で描く。
 *  - 色は CSS 変数トークン（var(--color-*)）か収録済みクラスのみ。hex はテーマ非依存の
 *    ステータス色だけ。
 *  - タップできる要素（バー行・ヒストグラムの列・ヒートマップのセル・自由記述の行）は
 *    <div role="button">。<button> にすると win98 / kira8bit が筐体を描き直してしまうため。
 *  - 44px タップターゲット。横に溢れるものは overflow-x-auto の中だけでスクロールさせる。
 */
import React, { useMemo, useState } from 'react';
import { Heart, Paperclip, Search, Star, ThumbsUp } from 'lucide-react';
import { medianOfDistribution, pct } from '../aggregate';
import type { ChoiceCount, FileAnswer, GridColumn, GridRow } from '../schema';
import { Button, TextInput, cx, openExternal } from '../ui';

// ============================================================
// 共通の小物
// ============================================================

/** タップできる行/セル。<button> だとテーマが筐体を描き直すので div + role="button" */
function Tappable({
  onTap, selected, className, style, label, children,
}: {
  onTap?: () => void;
  selected?: boolean;
  className?: string;
  style?: React.CSSProperties;
  label?: string;
  children: React.ReactNode;
}) {
  if (!onTap) return <div className={className} style={style}>{children}</div>;
  return (
    <div
      role="button"
      tabIndex={0}
      aria-pressed={!!selected}
      aria-label={label}
      className={cx('cursor-pointer transition-colors', className)}
      style={style}
      onClick={onTap}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onTap();
        }
      }}
    >
      {children}
    </div>
  );
}

function hasValue(selected: string | string[] | null | undefined, value: string): boolean {
  if (selected === null || selected === undefined) return false;
  return Array.isArray(selected) ? selected.includes(value) : selected === value;
}

function hasNumber(selected: number | number[] | null | undefined, value: number): boolean {
  if (selected === null || selected === undefined) return false;
  return Array.isArray(selected) ? selected.includes(value) : selected === value;
}

/** 'YYYY-MM-DD' / ISO → 'M/D' */
function shortDate(v: string | null | undefined): string {
  if (!v) return '';
  const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${Number(m[2])}/${Number(m[3])}`;
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) return String(v);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function formatSize(bytes: number): string {
  if (!bytes || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 検索語の一致部分を <mark> で囲む */
function Highlighted({ text, query }: { text: string; query: string }) {
  const q = query.trim();
  if (!q) return <>{text}</>;
  const lower = text.toLowerCase();
  const needle = q.toLowerCase();
  const parts: React.ReactNode[] = [];
  let from = 0;
  let key = 0;
  for (;;) {
    const at = lower.indexOf(needle, from);
    if (at < 0) {
      parts.push(text.slice(from));
      break;
    }
    if (at > from) parts.push(text.slice(from, at));
    parts.push(
      <mark key={`m${key++}`} className="bg-yellow-100 text-gray-900">{text.slice(at, at + needle.length)}</mark>,
    );
    from = at + needle.length;
  }
  return <>{parts}</>;
}

/** 小さなテキストリンク風ボタン（bg/border を持たないのでテーマが箱にしない） */
export function LinkButton({ onClick, children, className }: { onClick: () => void; children: React.ReactNode; className?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cx('text-xs text-blue-600 text-left inline-flex items-center', className)}
      style={{ minHeight: 44, padding: '0 8px' }}
    >
      {children}
    </button>
  );
}

// ============================================================
// BarList（選択系: single / multiple / dropdown）
// ============================================================
export interface BarListProps {
  counts: ChoiceCount[];
  /** 分母（その設問に回答した人数） */
  total: number;
  onSelect?: (label: string) => void;
  /** 選択中のラベル。配列で複数選択（同一設問内 OR）も表せる */
  selected?: string | string[] | null;
  /** フィルタ前の全体分布（淡いゴーストバー） */
  ghost?: ChoiceCount[];
  /** ghost の分母（フィルタ前に回答した人数）。省略時は total とゴースト最大値の大きい方 */
  ghostTotal?: number;
  /** 初期の並び順（既定は選択肢順） */
  defaultSort?: 'option' | 'count';
}

function Bar({ percent, ghostPercent }: { percent: number; ghostPercent: number | null }) {
  return (
    <div className="relative rounded-full overflow-hidden mt-1" style={{ height: 8, backgroundColor: 'var(--color-gray-100)' }}>
      {ghostPercent !== null && (
        <div className="absolute inset-0 rounded-full" style={{ width: `${ghostPercent}%`, backgroundColor: 'var(--color-gray-200)' }} />
      )}
      <div className="absolute inset-0 rounded-full" style={{ width: `${percent}%`, backgroundColor: 'var(--color-blue-500)' }} />
    </div>
  );
}

function BarRow({
  label, count, percent, ghostPercent, selected, onTap,
}: {
  label: string;
  count: number;
  percent: number;
  ghostPercent: number | null;
  selected: boolean;
  onTap?: () => void;
}) {
  return (
    <Tappable
      onTap={onTap}
      selected={selected}
      label={`${label} ${count}件`}
      className={cx('rounded-lg px-2 py-2', selected && 'ring-2 ring-blue-500')}
      style={{ minHeight: 44 }}
    >
      <div className="flex items-start justify-between gap-2">
        <span className="text-sm text-gray-900 line-clamp-2">{label}</span>
        <span className="text-sm text-gray-700 whitespace-nowrap">{count} ({percent}%)</span>
      </div>
      <Bar percent={percent} ghostPercent={ghostPercent} />
    </Tappable>
  );
}

export function BarList({ counts, total, onSelect, selected, ghost, ghostTotal, defaultSort = 'option' }: BarListProps) {
  const [byCount, setByCount] = useState(defaultSort === 'count');
  const [showAllOther, setShowAllOther] = useState(false);

  const ghostMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const g of ghost || []) map.set(g.label, g.count);
    return map;
  }, [ghost]);

  const ghostDenom = useMemo(() => {
    if (ghostTotal !== undefined) return ghostTotal;
    const list = ghost || [];
    if (!list.length) return total;
    return Math.max(total, ...list.map((g) => g.count));
  }, [ghost, ghostTotal, total]);

  const main = useMemo(() => {
    const rows = counts.filter((c) => !c.other);
    return byCount ? [...rows].sort((a, b) => b.count - a.count) : rows;
  }, [counts, byCount]);

  const others = useMemo(() => counts.filter((c) => c.other), [counts]);
  const visibleOthers = showAllOther ? others : others.slice(0, 3);
  const hasGhost = !!(ghost && ghost.length);

  if (!counts.length) return <p className="text-sm text-gray-400">回答なし</p>;

  const rowOf = (c: ChoiceCount) => (
    <BarRow
      key={`${c.other ? 'o' : 'c'}:${c.label}`}
      label={c.label}
      count={c.count}
      percent={pct(c.count, total)}
      ghostPercent={hasGhost ? pct(ghostMap.get(c.label) || 0, ghostDenom) : null}
      selected={hasValue(selected, c.label)}
      onTap={onSelect ? () => onSelect(c.label) : undefined}
    />
  );

  return (
    <div>
      <div className="space-y-1">{main.map(rowOf)}</div>
      {others.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <p className="text-xs text-gray-500 mb-1">その他・選択肢にない回答</p>
          <div className="space-y-1">{visibleOthers.map(rowOf)}</div>
          {others.length > 3 && (
            <LinkButton onClick={() => setShowAllOther((v) => !v)} className="mt-1">
              {showAllOther ? '折りたたむ' : `さらに表示（残り ${others.length - 3} 件）`}
            </LinkButton>
          )}
        </div>
      )}
      {main.length > 1 && (
        <div className="flex gap-3 mt-2">
          <LinkButton onClick={() => setByCount((v) => !v)}>{byCount ? '選択肢順' : '件数順'}</LinkButton>
        </div>
      )}
    </div>
  );
}

// ============================================================
// Histogram（linear_scale / rating）
// ============================================================
export interface HistogramProps {
  distribution: { value: number; count: number }[];
  average: number | null;
  median?: number | null;
  minLabel?: string;
  maxLabel?: string;
  onSelect?: (value: number) => void;
  selected?: number | number[] | null;
  icon?: 'star' | 'heart' | 'thumb' | null;
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="text-center">
      <div className="text-gray-900" style={{ fontSize: 24, fontWeight: 700, lineHeight: '1.2' }}>{value}</div>
      <div className="text-xs text-gray-500">{label}</div>
    </div>
  );
}

function RatingIcon({ icon }: { icon: 'star' | 'heart' | 'thumb' }) {
  if (icon === 'heart') return <Heart className="w-3 h-3 text-red-500" />;
  if (icon === 'thumb') return <ThumbsUp className="w-3 h-3 text-blue-600" />;
  return <Star className="w-3 h-3 text-yellow-600" />;
}

export function Histogram({ distribution, average, median, minLabel, maxLabel, onSelect, selected, icon }: HistogramProps) {
  const answered = distribution.reduce((s, d) => s + d.count, 0);
  const med = median === undefined ? medianOfDistribution(distribution) : median;
  const peak = Math.max(1, ...distribution.map((d) => d.count));

  if (!distribution.length) return <p className="text-sm text-gray-400">回答なし</p>;

  return (
    <div>
      <div className="grid grid-cols-3 gap-2">
        {/* 平均は小数 1 桁に揃える（UX §4.1「平均 4.2 / 5」。schema 側は 2 桁丸めなので 3.14 と 3.2 が混ざる） */}
        <Stat label="平均" value={average === null || average === undefined ? '—' : average.toFixed(1)} />
        <Stat label="中央値" value={med === null || med === undefined ? '—' : String(med)} />
        <Stat label="回答" value={String(answered)} />
      </div>

      <div className="flex items-end gap-1 overflow-x-auto" style={{ height: 116, marginTop: 12 }}>
        {distribution.map((d) => {
          const sel = hasNumber(selected, d.value);
          const height = d.count > 0 ? Math.max(4, Math.round((d.count / peak) * 72)) : 2;
          return (
            <Tappable
              key={d.value}
              onTap={onSelect ? () => onSelect(d.value) : undefined}
              selected={sel}
              label={`${d.value}: ${d.count}件`}
              className={cx('flex-1 flex flex-col items-center justify-end rounded-lg', sel && 'ring-2 ring-blue-500')}
              style={{ minWidth: 28, minHeight: 44, height: '100%' }}
            >
              <span className="text-xs text-gray-500">{d.count}</span>
              <div
                className="w-full rounded"
                style={{ height, backgroundColor: d.count > 0 ? 'var(--color-blue-500)' : 'var(--color-gray-200)' }}
              />
              <span className="text-xs text-gray-600 mt-1 inline-flex items-center gap-1 whitespace-nowrap">
                {d.value}
                {icon ? <RatingIcon icon={icon} /> : null}
              </span>
            </Tappable>
          );
        })}
      </div>

      {(minLabel || maxLabel) && (
        <div className="flex items-center justify-between gap-2 mt-1">
          <span className="text-xs text-gray-500 truncate">{minLabel || ''}</span>
          <span className="text-xs text-gray-500 truncate text-right">{maxLabel || ''}</span>
        </div>
      )}
    </div>
  );
}

// ============================================================
// GridHeatmap（grid_single / grid_multiple / legacy_schedule）
// ============================================================
export interface GridHeatmapProps {
  rows: GridRow[];
  columns: GridColumn[];
  grid: Record<string, Record<string, number>>;
  total: number;
  onSelect?: (rowId: string, columnLabel: string) => void;
  /** `${rowId}::${columnLabel}`。配列で複数選択も表せる */
  selected?: string | string[] | null;
  /**
   * 複数選択グリッド（grid_multiple / legacy_schedule）。
   * true のとき % の分母は「行内の選択数」ではなく **その行に回答した人数** にする（UX §4.3）。
   */
  multi?: boolean;
  /** 行 ID → その行に回答した人数（multi のときの分母） */
  respondentsByRow?: Record<string, number>;
}

export function GridHeatmap({ rows, columns, grid, total, onSelect, selected, multi, respondentsByRow }: GridHeatmapProps) {
  if (!rows.length || !columns.length) return <p className="text-sm text-gray-400">回答なし</p>;
  const colWidth = columns.length >= 6 ? 64 : undefined;
  const stickyCell: React.CSSProperties = {
    position: 'sticky',
    left: 0,
    zIndex: 1,
    backgroundColor: 'var(--color-white)',
    minWidth: 96,
    maxWidth: 140,
  };

  return (
    <div>
      <div className="overflow-x-auto">
        <table className="w-full">
          <thead>
            <tr>
              <th className="text-xs text-gray-600 px-2 py-2 text-left" style={stickyCell}> </th>
              {columns.map((c) => (
                <th key={c.id} className="text-xs text-gray-600 px-2 py-2 text-center" style={{ minWidth: colWidth }}>{c.label}</th>
              ))}
              <th className="text-xs text-gray-500 px-2 py-2 text-left whitespace-nowrap">最多</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const cells = grid[r.id] || {};
              const rowTotal = columns.reduce((s, c) => s + (cells[c.label] || 0), 0);
              // 複数選択は 1 人が複数列を選ぶので、選択数合計を分母にすると実際より小さく出る
              const rowRespondents = respondentsByRow ? respondentsByRow[r.id] : undefined;
              const denom = multi
                ? (rowRespondents || total || rowTotal)
                : (rowTotal || total);
              let topLabel = '';
              let topCount = 0;
              for (const c of columns) {
                const n = cells[c.label] || 0;
                if (n > topCount) { topCount = n; topLabel = c.label; }
              }
              return (
                <tr key={r.id}>
                  <td className="px-2 py-1" style={stickyCell}>
                    <span className="text-sm text-gray-700 truncate" style={{ display: 'block' }}>{r.label}</span>
                  </td>
                  {columns.map((c) => {
                    const n = cells[c.label] || 0;
                    const ratio = denom ? n / denom : 0;
                    const key = `${r.id}::${c.label}`;
                    const sel = hasValue(selected, key);
                    const dark = ratio >= 0.75; // opacity 0.62 以上。0.5 だと白文字が読めない
                    const isTop = topCount > 0 && c.label === topLabel;
                    return (
                      <td className="p-1" key={c.id} style={{ minWidth: colWidth }}>
                        <Tappable
                          onTap={onSelect ? () => onSelect(r.id, c.label) : undefined}
                          selected={sel}
                          label={`${r.label} ${c.label} ${n}件`}
                          className={cx('relative rounded', sel && 'ring-2 ring-blue-500')}
                          style={{ height: 44 }}
                        >
                          <div
                            className="absolute inset-0 rounded"
                            style={{ backgroundColor: 'var(--color-blue-500)', opacity: n > 0 ? 0.08 + 0.72 * ratio : 0.04 }}
                          />
                          <div className="relative flex flex-col items-center justify-center" style={{ height: '100%' }}>
                            <span className="text-sm" style={{ color: dark ? '#ffffff' : 'var(--color-gray-900)', fontWeight: isTop ? 700 : 400 }}>{n}</span>
                            <span className="text-xs" style={{ color: dark ? '#ffffff' : 'var(--color-gray-500)' }}>{pct(n, denom)}%</span>
                          </div>
                        </Tappable>
                      </td>
                    );
                  })}
                  <td className="px-2 py-1 text-xs text-gray-500 whitespace-nowrap">{topCount > 0 ? topLabel : '—'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-gray-400 mt-2">
        {onSelect ? '色が濃いほど回答が多い · セルをタップで絞り込み' : '色が濃いほど回答が多い'}
      </p>
    </div>
  );
}

// ============================================================
// ColumnHistogram（時刻の 24 列 / 日付の時間帯 4 区分。UX §4.3）
// ============================================================
export interface ColumnHistogramProps {
  /** 左から順に並べる列。tick が true の列だけ目盛ラベルを出す */
  bars: { key: string; label: string; count: number; tick?: boolean }[];
  /** 下に出す補足（「最も多い時間帯 18〜19 時」など） */
  caption?: string | null;
}

export function ColumnHistogram({ bars, caption }: ColumnHistogramProps) {
  if (!bars.length) return <p className="text-sm text-gray-400">回答なし</p>;
  const peak = Math.max(1, ...bars.map((b) => b.count));
  return (
    <div>
      <div className="flex items-end gap-1" style={{ height: 96 }}>
        {bars.map((b) => (
          <div
            key={b.key}
            className="flex-1 flex flex-col items-center justify-end"
            style={{ minWidth: 8, height: '100%' }}
            title={`${b.label}: ${b.count} 件`}
          >
            <div
              className="w-full rounded"
              style={{
                height: b.count > 0 ? Math.max(3, Math.round((b.count / peak) * 72)) : 2,
                backgroundColor: b.count > 0 ? 'var(--color-blue-500)' : 'var(--color-gray-200)',
              }}
            />
            <span className="text-xs text-gray-500 mt-1 whitespace-nowrap" style={{ minHeight: 16 }}>
              {b.tick ? b.label : ''}
            </span>
          </div>
        ))}
      </div>
      {!!caption && <p className="text-xs text-gray-500 mt-1">{caption}</p>}
    </div>
  );
}

// ============================================================
// TextAnswers（short_text / long_text）
// ============================================================
export interface TextAnswerItem {
  text: string;
  respondent?: string | null;
  /** ISO 日時（表示は M/D） */
  date?: string | null;
  responseId?: string;
}

export interface TextAnswersProps {
  texts: string[];
  /** 回答件数（見出しの分母） */
  total: number;
  /** 名前・日付・回答者詳細リンクが要るときはこちらを渡す（texts より優先） */
  items?: TextAnswerItem[];
  /** 行タップで回答者詳細へ */
  onOpenRespondent?: (responseId: string) => void;
  /** 段落（long_text）は 2 行で省略 */
  clamp?: boolean;
  /** 回答者向けモード: 件数だけ出す */
  countOnly?: boolean;
}

export function TextAnswers({ texts, total, items, onOpenRespondent, clamp, countOnly }: TextAnswersProps) {
  const [query, setQuery] = useState('');
  const [byLength, setByLength] = useState(false);
  const [limit, setLimit] = useState(10);

  const list = useMemo<TextAnswerItem[]>(
    () => (items && items.length ? items : texts.map((t) => ({ text: t }))),
    [items, texts],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return list;
    return list.filter((i) => i.text.toLowerCase().includes(q));
  }, [list, query]);

  const sorted = useMemo(
    () => (byLength ? [...filtered].sort((a, b) => b.text.length - a.text.length) : filtered),
    [filtered, byLength],
  );

  const count = total || list.length;
  if (countOnly) return <p className="text-sm text-gray-600">{count} 件の回答</p>;
  if (!list.length) return <p className="text-sm text-gray-400">回答なし</p>;

  const visible = sorted.slice(0, limit);
  const rest = sorted.length - visible.length;

  return (
    <div>
      <div className="relative">
        <Search className="w-4 h-4 text-gray-400 absolute" style={{ left: 12, top: '50%', transform: 'translateY(-50%)' }} />
        <TextInput
          value={query}
          onChange={(e) => { setQuery(e.target.value); setLimit(10); }}
          placeholder="回答を検索"
          style={{ paddingLeft: 36 }}
        />
      </div>

      <div className="flex items-center justify-between gap-2 mt-2">
        <span className="text-xs text-gray-500">
          {query.trim() ? `${sorted.length} / ${count} 件が一致` : `${count} 件の回答`}
        </span>
        <LinkButton onClick={() => setByLength((v) => !v)}>{byLength ? '新しい順' : '長い順'}</LinkButton>
      </div>

      <div className="space-y-2 mt-2">
        {visible.map((item, i) => {
          const openable = !!(onOpenRespondent && item.responseId);
          return (
            <Tappable
              key={item.responseId ? `r:${item.responseId}` : `t:${i}:${item.text.slice(0, 12)}`}
              onTap={openable && item.responseId ? () => onOpenRespondent && onOpenRespondent(item.responseId as string) : undefined}
              className="bg-gray-50 rounded-lg px-3 py-2"
              style={openable ? { minHeight: 44 } : undefined}
              label={item.text.slice(0, 40)}
            >
              <p className={cx('text-sm text-gray-900 whitespace-pre-wrap break-words', clamp && 'line-clamp-2')}>
                <Highlighted text={item.text} query={query} />
              </p>
              {(item.respondent || item.date) && (
                <div className="text-xs text-gray-400 mt-1 flex items-center justify-between gap-2">
                  <span className="truncate">{item.respondent || ''}</span>
                  <span className="whitespace-nowrap">{shortDate(item.date)}</span>
                </div>
              )}
            </Tappable>
          );
        })}
      </div>

      {rest > 0 && (
        <div className="mt-2 text-center">
          <Button variant="ghost" size="sm" onClick={() => setLimit((v) => v + 20)}>さらに表示（残り {rest} 件）</Button>
        </div>
      )}
      {!sorted.length && <p className="text-sm text-gray-400 mt-2">一致する回答はありません</p>}
    </div>
  );
}

// ============================================================
// FileList（file 設問 / 回答者詳細のファイル）
// ============================================================
export interface FileListProps {
  files: (FileAnswer & { respondent: string })[];
  /** Google フォーム由来は「Drive で開く」 */
  googleSourced?: boolean;
}

export function FileList({ files, googleSourced }: FileListProps) {
  const [broken, setBroken] = useState<Record<string, boolean>>({});
  if (!files.length) return <p className="text-sm text-gray-400">ファイルはありません</p>;
  return (
    <div>
      <p className="text-xs text-gray-500 mb-1">{files.length} 件のファイル</p>
      <div className="divide-y divide-gray-200">
        {files.map((f, i) => {
          const rowKey = `${f.path || f.name}:${i}`;
          const isImage = (f.type || '').indexOf('image') === 0 && !!f.url && !broken[rowKey];
          const meta = [formatSize(f.size), f.respondent].filter(Boolean).join(' · ');
          return (
            <div key={rowKey} className="flex items-center gap-3 py-2">
              {isImage ? (
                <img
                  src={f.url}
                  alt=""
                  className="rounded object-cover flex-shrink-0"
                  style={{ width: 40, height: 40 }}
                  onError={() => setBroken((p) => ({ ...p, [rowKey]: true }))}
                />
              ) : (
                <Paperclip className="w-4 h-4 text-gray-400 flex-shrink-0" />
              )}
              <div className="flex-1 min-w-0">
                <p className="text-sm text-gray-900 truncate">{f.name}</p>
                {meta && <p className="text-xs text-gray-400 truncate">{meta}</p>}
              </div>
              <Button
                size="sm"
                variant="subtle"
                disabled={!f.url}
                onClick={() => { if (f.url) openExternal(f.url); }}
              >
                {googleSourced ? 'Drive で開く' : '開く'}
              </Button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ============================================================
// DailyTrend（日別の回答数）
// ============================================================
export interface DailyTrendProps {
  data: { date: string; count: number }[];
}

export function DailyTrend({ data }: DailyTrendProps) {
  if (!data.length) return null;
  const peak = Math.max(1, ...data.map((d) => d.count));
  const first = data[0];
  const last = data[data.length - 1];
  return (
    <div>
      <div className="flex items-end gap-1 overflow-x-auto" style={{ height: 72 }}>
        {data.map((d) => (
          <div
            key={d.date}
            className="flex-1 flex flex-col items-center justify-end"
            style={{ minWidth: 6, height: '100%' }}
            title={`${shortDate(d.date)}: ${d.count} 件`}
          >
            <div
              className="w-full rounded"
              style={{
                height: d.count > 0 ? Math.max(3, Math.round((d.count / peak) * 56)) : 2,
                backgroundColor: d.count > 0 ? 'var(--color-blue-500)' : 'var(--color-gray-200)',
              }}
            />
          </div>
        ))}
      </div>
      <div className="flex items-center justify-between gap-2 mt-1">
        <span className="text-xs text-gray-400">{shortDate(first.date)}</span>
        <span className="text-xs text-gray-400">最大 {peak} 件/日</span>
        <span className="text-xs text-gray-400">{shortDate(last.date)}</span>
      </div>
    </div>
  );
}
