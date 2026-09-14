/**
 * 表形式の結果（UX 仕様 §4.6）
 *
 *  - 行生成は aggregate.ts の buildTableRows（フォーマット規約を一元化するため）。
 *  - 先頭 2 列は inline の position:sticky で固定（thead に sticky top-0 は付けない。
 *    横スクロール容器の中では効かないため）。
 *  - セルタップで BottomSheet に全文。先頭列（回答者 / No.）タップで回答者詳細へ。
 *  - 列の表示/非表示は localStorage['kw-survey-cols:<surveyId>'] に保存。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpDown, Columns, Search } from 'lucide-react';
import { buildTableRows } from '../aggregate';
import type { SurveyItem, SurveyResponse, SurveySchema } from '../schema';
import { BottomSheet, Button, TextInput, Toggle, cx } from '../ui';

const CHANNEL_LABEL: Record<SurveyResponse['channel'], string> = {
  app: 'アプリ',
  public: '公開リンク',
  google_form: 'Google フォーム',
};

/** 固定列の幅（sticky の left オフセット計算に使う） */
const STICKY_WIDTHS = [128, 112];

type ColumnKind = 'respondent' | 'submittedAt' | 'organization' | 'channel' | 'question';

interface TableColumn {
  key: string;
  label: string;
  kind: ColumnKind;
  /** kind === 'question' のときの cells 内の位置 */
  cellIndex?: number;
}

interface Row {
  responseId: string;
  submittedAt: string;
  respondent: string;
  organization: string;
  channel: SurveyResponse['channel'];
  cells: string[];
  /** 一覧上の位置（匿名時の「回答 #n」） */
  position: number;
}

export interface TableViewProps {
  schema: SurveySchema;
  /** 表示対象（絞り込み後）の回答。順序はそのまま使う */
  responses: SurveyResponse[];
  /** 列設定の保存キーに使う */
  surveyId?: string;
  anonymous?: boolean;
  /** 他団体の回答が 1 件でもあるとき true（「団体」列を出す） */
  showOrganization?: boolean;
  /** 検索語を親が持つ場合。省略時は内蔵の検索欄を使う */
  search?: string;
  onSearchChange?: (v: string) => void;
  onOpenRespondent?: (responseId: string) => void;
}

function shortLabel(s: string, max = 20): string {
  const t = (s || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function formatCellDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function storageKeyOf(surveyId?: string): string | null {
  return surveyId ? `kw-survey-cols:${surveyId}` : null;
}

function loadHidden(surveyId?: string): string[] {
  const key = storageKeyOf(surveyId);
  if (!key || typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function saveHidden(surveyId: string | undefined, hidden: string[]) {
  const key = storageKeyOf(surveyId);
  if (!key || typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, JSON.stringify(hidden));
  } catch {
    /* 保存できなくても表示には影響しない */
  }
}

export function TableView({
  schema,
  responses,
  surveyId,
  anonymous,
  showOrganization,
  search,
  onSearchChange,
  onOpenRespondent,
}: TableViewProps) {
  const [innerSearch, setInnerSearch] = useState('');
  const [hidden, setHidden] = useState<string[]>(() => loadHidden(surveyId));
  const [sort, setSort] = useState<{ key: string; dir: 'asc' | 'desc' } | null>(null);
  const [limit, setLimit] = useState(100);
  const [columnSheet, setColumnSheet] = useState(false);
  const [cell, setCell] = useState<{ label: string; value: string; responseId: string } | null>(null);
  // 閉じるアニメーション中も直前の内容を出す（null に戻すと一瞬「（未回答）」になる）
  const lastCell = useRef<{ label: string; value: string; responseId: string } | null>(null);
  if (cell) lastCell.current = cell;
  const sheetCell = cell || lastCell.current;

  useEffect(() => {
    setHidden(loadHidden(surveyId));
    setLimit(100);
  }, [surveyId]);

  const built = useMemo(() => buildTableRows(schema, responses, !!anonymous), [schema, responses, anonymous]);
  const questions: SurveyItem[] = built.questions;

  const rows = useMemo<Row[]>(() => built.rows.map((r, i) => ({
    responseId: r.responseId,
    submittedAt: r.submittedAt,
    respondent: anonymous ? `回答 #${i + 1}` : (r.respondent || `回答 #${i + 1}`),
    organization: responses[i]?.respondent_organization_name || '',
    channel: r.channel,
    cells: r.cells,
    position: i,
  })), [built, responses, anonymous]);

  const columns = useMemo<TableColumn[]>(() => {
    const list: TableColumn[] = [
      { key: 'respondent', label: anonymous ? 'No.' : '回答者', kind: 'respondent' },
      { key: 'submittedAt', label: '送信日時', kind: 'submittedAt' },
    ];
    if (showOrganization) list.push({ key: 'organization', label: '団体', kind: 'organization' });
    list.push({ key: 'channel', label: '経路', kind: 'channel' });
    questions.forEach((q, i) => {
      list.push({ key: `q:${q.id}`, label: `Q${i + 1} ${q.title || ''}`.trim(), kind: 'question', cellIndex: i });
    });
    return list;
  }, [questions, anonymous, showOrganization]);

  const visibleColumns = useMemo(() => columns.filter((c) => hidden.indexOf(c.key) < 0), [columns, hidden]);

  const valueOf = useCallback((row: Row, col: TableColumn): string => {
    switch (col.kind) {
      case 'respondent': return row.respondent;
      case 'submittedAt': return formatCellDateTime(row.submittedAt);
      case 'organization': return row.organization;
      case 'channel': return CHANNEL_LABEL[row.channel] || '';
      default: return col.cellIndex === undefined ? '' : (row.cells[col.cellIndex] || '');
    }
  }, []);

  const query = (search === undefined ? innerSearch : search).trim().toLowerCase();

  const filtered = useMemo(() => {
    if (!query) return rows;
    return rows.filter((r) => visibleColumns.some((c) => valueOf(r, c).toLowerCase().includes(query)));
  }, [rows, visibleColumns, query, valueOf]);

  const sorted = useMemo(() => {
    if (!sort) return filtered;
    const col = columns.find((c) => c.key === sort.key);
    if (!col) return filtered;
    const dir = sort.dir === 'asc' ? 1 : -1;
    return [...filtered].sort((a, b) => {
      if (col.kind === 'submittedAt') {
        return (new Date(a.submittedAt).getTime() - new Date(b.submittedAt).getTime()) * dir;
      }
      const av = valueOf(a, col);
      const bv = valueOf(b, col);
      const an = Number(av);
      const bn = Number(bv);
      if (av !== '' && bv !== '' && !Number.isNaN(an) && !Number.isNaN(bn)) return (an - bn) * dir;
      if (av === bv) return 0;
      if (av === '') return 1;
      if (bv === '') return -1;
      return av.localeCompare(bv, 'ja') * dir;
    });
  }, [filtered, sort, columns, valueOf]);

  const visibleRows = sorted.slice(0, limit);
  const rest = sorted.length - visibleRows.length;

  const toggleSort = (key: string) => {
    setSort((prev) => {
      if (!prev || prev.key !== key) return { key, dir: 'desc' };
      if (prev.dir === 'desc') return { key, dir: 'asc' };
      return null;
    });
  };

  const setColumnVisible = (key: string, on: boolean) => {
    setHidden((prev) => {
      const next = on ? prev.filter((k) => k !== key) : (prev.indexOf(key) < 0 ? [...prev, key] : prev);
      saveHidden(surveyId, next);
      return next;
    });
  };

  const showAllColumns = () => {
    setHidden([]);
    saveHidden(surveyId, []);
  };

  const showQuestionsOnly = () => {
    const next = columns.filter((c) => c.kind !== 'question' && c.kind !== 'respondent').map((c) => c.key);
    setHidden(next);
    saveHidden(surveyId, next);
  };

  const stickyStyle = (i: number, header: boolean): React.CSSProperties => {
    if (i > 1) return {};
    const left = i === 0 ? 0 : STICKY_WIDTHS[0];
    return {
      position: 'sticky',
      left,
      zIndex: header ? 2 : 1,
      backgroundColor: header ? 'var(--color-gray-50)' : 'var(--color-white)',
      minWidth: STICKY_WIDTHS[i],
      maxWidth: STICKY_WIDTHS[i],
    };
  };

  const searchValue = search === undefined ? innerSearch : search;
  const onSearch = (v: string) => {
    setLimit(100);
    if (search === undefined) setInnerSearch(v);
    if (onSearchChange) onSearchChange(v);
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <Button size="sm" variant="secondary" icon={<Columns className="w-4 h-4" />} onClick={() => setColumnSheet(true)}>
          列を選ぶ
        </Button>
        <div className="relative flex-1 min-w-0">
          <Search className="w-4 h-4 text-gray-400 absolute" style={{ left: 12, top: '50%', transform: 'translateY(-50%)' }} />
          <TextInput
            value={searchValue}
            onChange={(e) => onSearch(e.target.value)}
            placeholder="表の中を検索"
            style={{ paddingLeft: 36, minHeight: 44 }}
          />
        </div>
        <span className="text-xs text-gray-500 whitespace-nowrap flex-shrink-0">{sorted.length} 行</span>
      </div>

      <p className="text-xs text-gray-500">横にスクロールできます</p>

      <div className="bg-white rounded-2xl shadow-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead className="bg-gray-50 border-b border-gray-200">
              <tr>
                {visibleColumns.map((c, i) => (
                  <th
                    key={c.key}
                    title={c.label}
                    className="px-3 py-2 text-left text-xs text-gray-600 whitespace-nowrap"
                    style={{ maxWidth: 200, ...stickyStyle(i, true) }}
                  >
                    <span
                      role="button"
                      tabIndex={0}
                      className="inline-flex items-center gap-1 cursor-pointer"
                      onClick={() => toggleSort(c.key)}
                      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleSort(c.key); } }}
                    >
                      <span className="truncate" style={{ maxWidth: 160 }}>{shortLabel(c.label)}</span>
                      <ArrowUpDown
                        className={cx('w-3 h-3 flex-shrink-0', sort && sort.key === c.key ? 'text-blue-600' : 'text-gray-400')}
                      />
                    </span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-200">
              {visibleRows.map((row) => (
                <tr key={row.responseId} className="hover:bg-gray-50 transition-colors">
                  {visibleColumns.map((c, i) => {
                    const value = valueOf(row, c);
                    const openRespondent = c.kind === 'respondent' && !!onOpenRespondent;
                    return (
                      <td
                        key={c.key}
                        title={value}
                        className={cx('px-3 py-2 text-sm cursor-pointer', openRespondent ? 'text-blue-600' : 'text-gray-900')}
                        style={{
                          maxWidth: 220,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          verticalAlign: 'top',
                          ...stickyStyle(i, false),
                        }}
                        onClick={() => {
                          if (openRespondent && onOpenRespondent) onOpenRespondent(row.responseId);
                          else setCell({ label: c.label, value, responseId: row.responseId });
                        }}
                      >
                        {value || <span className="text-gray-300">—</span>}
                      </td>
                    );
                  })}
                </tr>
              ))}
              {!visibleRows.length && (
                <tr>
                  <td className="px-3 text-sm text-gray-400 text-center" style={{ paddingTop: 24, paddingBottom: 24 }} colSpan={Math.max(1, visibleColumns.length)}>
                    一致する回答はありません
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {rest > 0 && (
        <div className="text-center">
          <Button variant="ghost" size="sm" onClick={() => setLimit((v) => v + 100)}>さらに 100 件を表示</Button>
        </div>
      )}

      <BottomSheet open={!!cell} onClose={() => setCell(null)} title={sheetCell ? shortLabel(sheetCell.label, 30) : ''}>
        <p className="text-sm text-gray-900 whitespace-pre-wrap break-words">{sheetCell && sheetCell.value ? sheetCell.value : '（未回答）'}</p>
        {onOpenRespondent && sheetCell && (
          <div className="mt-4">
            <Button
              variant="subtle"
              full
              onClick={() => {
                const id = sheetCell.responseId;
                setCell(null);
                onOpenRespondent(id);
              }}
            >
              この回答者を見る
            </Button>
          </div>
        )}
      </BottomSheet>

      <BottomSheet open={columnSheet} onClose={() => setColumnSheet(false)} title="列を選ぶ">
        <div className="flex items-center gap-2 mb-3">
          <Button size="sm" variant="secondary" onClick={showAllColumns}>すべて表示</Button>
          <Button size="sm" variant="secondary" onClick={showQuestionsOnly}>設問のみ</Button>
        </div>
        <div className="space-y-1">
          {columns.map((c) => (
            <Toggle
              key={c.key}
              on={hidden.indexOf(c.key) < 0}
              onChange={(v) => setColumnVisible(c.key, v)}
              label={shortLabel(c.label, 28)}
            />
          ))}
        </div>
      </BottomSheet>
    </div>
  );
}
