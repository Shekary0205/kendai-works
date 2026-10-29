// 会計管理の「収入」: 協賛金・企画売上などの収入を、収入報告書（会計記入様式２（収入））1 枚単位で登録・入金確認・出力する。
// 画面遷移と履歴（戻るボタン）は AccountingManagement が持ち、このファイルは
//   - 収入報告の一覧取得と更新（useIncomeReports）
//   - 各画面（会計管理トップの収入カード / 収入一覧 / 収入登録・編集 / 収入報告書の詳細）
//   - 収入報告書（Word）の出力（public/income_report_template.docx に値を差し込む）
// を受け持つ。
// ※ index.css は静的ビルド済みで未収録のクラスは無音で効かないため、色・太さ等は既存の会計画面と同じクラスか inline style で指定する
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, Plus, Loader2, CheckCircle2, Clock, ChevronRight, Trash2, Download, Pencil, HandCoins, AlertTriangle, RotateCcw, Receipt } from 'lucide-react';
import { getCached, updateCachedData, writeCache } from '../utils/dataCache';
import { authedFetch } from '../utils/authedFetch';
import { createClient } from '../utils/supabase/client';

// ===== 型・選択肢 =====

export type IncomeCategory = 'sales' | 'sponsorship' | 'other';
export type IncomeMethod = 'cash' | 'transfer' | 'other';

// 収入明細 1 行（収入報告書「１．収入明細」の 1 行）
export interface IncomeItem {
  id?: string;               // 明細の id（サーバーが付ける。協賛金領収書との結びつけに使う）
  date: string;              // 入金日 'YYYY-MM-DD'
  category: IncomeCategory;  // 区分
  source: string;            // 内容・入金元（企画名／企業・団体名）
  method: IncomeMethod;      // 入金方法
  amount: number;            // 金額（円）
  note: string;              // 備考
}

export interface IncomeReport {
  id: string;
  department: string | null; // 部門（担当）。任意（団体に登録済みの部門から選ぶ）
  report_date: string;       // 記入日 'YYYY-MM-DD'
  items: IncomeItem[];
  total_amount: number;
  remarks: string | null;    // 特記事項
  status: 'pending' | 'confirmed'; // 入金確認待ち / 入金確認済み
  confirmed_by_name: string | null; // 入金確認者
  confirmed_at: string | null;
  // 内容の版番号（編集のたびに +1）。入金確認・編集の保存時に送り、画面の内容から変わっていればサーバーが 409 を返す
  revision: number;
  created_by: string;
  created_by_name: string | null; // 記入者
  updated_by_name?: string | null;
  created_at: string;
  receipts?: IncomeReceipt[]; // この収入報告の協賛金明細から発行した領収書（取り消し済みも含む）
}

// 協賛金領収書の控え。記載内容は発行時点の値（あとで収入報告を編集しても変わらない）
export interface IncomeReceipt {
  id: string;
  income_id: string | null;
  item_id: string;
  fiscal_year: number;
  seq: number;
  receipt_number: string;    // 例: 2026-021
  recipient: string;         // 宛名
  honorific: '御中' | '様';
  amount: number;
  received_date: string;     // 受領日 'YYYY-MM-DD'
  method: IncomeMethod;      // 受領方法
  issued_date: string;       // 発行日 'YYYY-MM-DD'
  issued_by_name: string | null;
  voided_at: string | null;  // 取り消し日時（取り消した番号は再利用しない）
  voided_by_name: string | null;
  created_at: string;
}

// 区分。label はフォーム・明細のチェック欄、summaryLabel は「２．区分別集計」の表記、color は画面上の色分け
export const INCOME_CATEGORY_OPTIONS: { value: IncomeCategory; label: string; summaryLabel: string; hint: string; color: string; placeholder: string }[] = [
  { value: 'sales', label: '企画売上', summaryLabel: '企画売上', hint: '現金売上・PayPay売上・おつり戻し', color: '#3B82F6', placeholder: '例: 模擬店「からあげ」売上' },
  { value: 'sponsorship', label: '協賛金', summaryLabel: '協賛金', hint: '企業・団体・個人からの協賛金（振込／現金）', color: '#F59E0B', placeholder: '例: 株式会社〇〇' },
  { value: 'other', label: 'その他', summaryLabel: 'その他収入', hint: '景品戻し・利息・返金・補助金 など', color: '#6B7280', placeholder: '例: 景品戻し' },
];
export const INCOME_METHOD_OPTIONS: { value: IncomeMethod; label: string }[] = [
  { value: 'cash', label: '現金' },
  { value: 'transfer', label: '振込' },
  { value: 'other', label: 'その他' },
];

const categoryOption = (c: string) => INCOME_CATEGORY_OPTIONS.find(o => o.value === c) || INCOME_CATEGORY_OPTIONS[2];
export const methodLabel = (m: string) => INCOME_METHOD_OPTIONS.find(o => o.value === m)?.label || m;

// 収入報告書 1 枚の収入明細の行数（テンプレートの表は 12 行）。超える分は 2 枚目以降に続ける
export const INCOME_ITEMS_PER_PAGE = 12;

const formatYen = (n: number) => `¥${(Number(n) || 0).toLocaleString()}`;

// 'YYYY-MM-DD'（端末のローカル日付）
const toDateInputValue = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const todayString = () => toDateInputValue(new Date());

// 'YYYY-MM-DD' → { y, m, d }（タイムゾーンでずれないよう文字列から読む）
const splitDate = (s: string) => {
  const [y, m, d] = (s || '').split('-').map(Number);
  return { y: y || 0, m: m || 0, d: d || 0 };
};
const formatDateJa = (s: string) => {
  const { y, m, d } = splitDate(s);
  return y ? `${y}年${m}月${d}日` : '—';
};
const formatMonthDay = (s: string) => {
  const { m, d } = splitDate(s);
  return m ? `${m}/${d}` : '—';
};

// 区分ごとの件数・金額（収入報告書「２．区分別集計」）
export function summarizeIncomeItems(items: IncomeItem[]) {
  const summary: Record<IncomeCategory, { count: number; amount: number }> = {
    sales: { count: 0, amount: 0 },
    sponsorship: { count: 0, amount: 0 },
    other: { count: 0, amount: 0 },
  };
  for (const it of items) {
    const s = summary[it.category];
    if (!s) continue;
    s.count += 1;
    s.amount += Number(it.amount) || 0;
  }
  return summary;
}

// ===== 一覧の取得と更新 =====

// 収入報告の一覧（キャッシュファースト）と、登録・編集・削除・入金確認の API 呼び出し。
// 各操作は失敗時に alert でサーバーのエラー文言を出し、内容が変わっていた（409）場合は一覧を取り直す。
export function useIncomeReports(apiBase: string) {
  const url = `${apiBase}/incomes`;
  const [incomes, setIncomes] = useState<IncomeReport[]>(() => getCached<any>(url)?.data?.incomes || []);
  const [loading, setLoading] = useState(() => !getCached<any>(url));

  // 表示中の団体の URL。団体を切り替えた後に前の団体の応答が届いても反映しない
  const currentUrlRef = useRef(url);
  currentUrlRef.current = url;

  // 最新の一覧を取得する（初期表示はキャッシュ。取得した一覧はキャッシュにも書き、次回の表示を速くする）
  const fetchIncomes = useCallback(async () => {
    try {
      const res = await authedFetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const result = await res.json();
      writeCache(url, result);
      if (currentUrlRef.current !== url) return;
      setIncomes(Array.isArray(result?.incomes) ? result.incomes : []);
    } catch (error) {
      console.error('Fetch incomes error:', error);
    } finally {
      if (currentUrlRef.current === url) setLoading(false);
    }
  }, [url]);

  useEffect(() => {
    // 団体が変わったら、その団体のキャッシュに表示を切り替えてから最新を取る
    const cached = getCached<any>(url)?.data?.incomes;
    setIncomes(Array.isArray(cached) ? cached : []);
    setLoading(!Array.isArray(cached));
    fetchIncomes();
    const onRefresh = () => { fetchIncomes(); };
    window.addEventListener('appRefresh', onRefresh);
    return () => window.removeEventListener('appRefresh', onRefresh);
  }, [url, fetchIncomes]);

  // 一覧の state とキャッシュを同じ変換で更新する（キャッシュを更新しないと、次の表示で古い一覧が一瞬出る）
  const applyChange = useCallback((updater: (list: IncomeReport[]) => IncomeReport[]) => {
    setIncomes(prev => updater(prev));
    updateCachedData<any>(url, (cur) => ({ ...(cur || {}), incomes: updater(Array.isArray(cur?.incomes) ? cur.incomes : []) }));
  }, [url]);
  const upsert = useCallback((income: IncomeReport) => {
    applyChange(list => {
      const prev = list.find(r => r.id === income.id);
      const others = list.filter(r => r.id !== income.id);
      // 更新系の応答には領収書が含まれないので、手元の一覧を引き継ぐ
      const merged = { ...income, receipts: income.receipts ?? prev?.receipts ?? [] };
      // 並びはサーバーと同じ（記入日の新しい順 → 登録の新しい順）
      return [...others, merged].sort((a, b) =>
        b.report_date.localeCompare(a.report_date) || b.created_at.localeCompare(a.created_at));
    });
  }, [applyChange]);

  // 共通: 送信して JSON を読む（path は apiBase からの相対）。失敗時は alert して null（409 なら一覧を取り直す）
  const send = async (path: string, method: string, body?: unknown, fallbackError = '処理に失敗しました') => {
    try {
      const res = await authedFetch(`${apiBase}${path}`, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const result = await res.json().catch(() => ({}));
      if (!res.ok) {
        alert(result.error || fallbackError);
        if (res.status === 409 || res.status === 404) fetchIncomes();
        return null;
      }
      return result;
    } catch (error) {
      console.error(`Income ${method} ${path} error:`, error);
      alert(fallbackError);
      return null;
    }
  };

  const createIncome = async (payload: IncomePayload): Promise<IncomeReport | null> => {
    const result = await send('/incomes', 'POST', payload, '収入の登録に失敗しました');
    if (!result?.income) return null;
    upsert(result.income);
    return result.income;
  };
  const updateIncome = async (report: IncomeReport, payload: IncomePayload): Promise<IncomeReport | null> => {
    const result = await send(`/incomes/${report.id}`, 'PUT', { ...payload, expectedRevision: report.revision ?? 0 }, '収入報告の保存に失敗しました');
    if (!result?.income) return null;
    upsert(result.income);
    return result.income;
  };
  const deleteIncome = async (report: IncomeReport): Promise<boolean> => {
    const result = await send(`/incomes/${report.id}`, 'DELETE', undefined, '収入報告の削除に失敗しました');
    if (!result) return false;
    applyChange(list => list.filter(r => r.id !== report.id));
    return true;
  };
  const confirmIncome = async (report: IncomeReport): Promise<IncomeReport | null> => {
    const result = await send(`/incomes/${report.id}/confirm`, 'POST', { expectedRevision: report.revision ?? 0 }, '入金確認に失敗しました');
    if (!result?.income) return null;
    upsert(result.income);
    return result.income;
  };
  const unconfirmIncome = async (report: IncomeReport): Promise<IncomeReport | null> => {
    const result = await send(`/incomes/${report.id}/unconfirm`, 'POST', {}, '入金確認の取り消しに失敗しました');
    if (!result?.income) return null;
    upsert(result.income);
    return result.income;
  };

  // 協賛金領収書の発行・取り消し。結果は該当する収入報告の receipts に反映する
  const replaceReceipt = (receipt: IncomeReceipt) => {
    applyChange(list => list.map(r => (r.id !== receipt.income_id ? r : {
      ...r,
      receipts: [...(r.receipts || []).filter(x => x.id !== receipt.id), receipt],
    })));
  };
  const issueReceipt = async (report: IncomeReport, input: { itemId: string; recipient: string; honorific: IncomeReceipt['honorific']; issuedDate: string }): Promise<IncomeReceipt | null> => {
    const result = await send(`/incomes/${report.id}/receipts`, 'POST', input, '領収書の発行に失敗しました');
    if (!result?.receipt) return null;
    replaceReceipt(result.receipt);
    return result.receipt;
  };
  const voidReceipt = async (receipt: IncomeReceipt): Promise<IncomeReceipt | null> => {
    const result = await send(`/receipts/${receipt.id}/void`, 'POST', {}, '領収書の取り消しに失敗しました');
    if (!result?.receipt) return null;
    replaceReceipt(result.receipt);
    return result.receipt;
  };

  return { incomes, loading, fetchIncomes, createIncome, updateIncome, deleteIncome, confirmIncome, unconfirmIncome, issueReceipt, voidReceipt };
}

// 団体に登録済みの部門（部門（担当）のプルダウン用）。部門の定義は organization_departments を直接読む
// （メンバー一覧の絞り込み・掲示板などと同じ。部門の追加・削除時の memberDepartmentsUpdated で取り直す）
export function useOrganizationDepartments(organizationId: string) {
  const [departments, setDepartments] = useState<string[]>([]);
  useEffect(() => {
    let cancelled = false;
    const fetchDepartments = async () => {
      try {
        const { data, error } = await createClient()
          .from('organization_departments')
          .select('name, created_at')
          .eq('organization_id', organizationId)
          .order('created_at', { ascending: true });
        if (error) throw error;
        if (!cancelled) setDepartments((data || []).map((r: any) => String(r.name)));
      } catch (error) {
        console.error('Fetch departments error:', error);
      }
    };
    fetchDepartments();
    window.addEventListener('memberDepartmentsUpdated', fetchDepartments);
    return () => {
      cancelled = true;
      window.removeEventListener('memberDepartmentsUpdated', fetchDepartments);
    };
  }, [organizationId]);
  return departments;
}

// ===== 登録・編集フォームの state =====

// 入力中の明細 1 行（金額は入力中の文字列で持つ）
export type IncomeFormItem = { id?: string; date: string; category: IncomeCategory; source: string; method: IncomeMethod; amount: string; note: string };
export type IncomeFormState = {
  department: string;
  reportDate: string;
  items: IncomeFormItem[];
  remarks: string;
};
export type IncomePayload = {
  department: string;
  reportDate: string;
  items: IncomeItem[];
  remarks: string;
};

const newIncomeFormItem = (prev?: IncomeFormItem): IncomeFormItem => ({
  // 続けて入力することが多いので、入金日・区分・入金方法は直前の行を引き継ぐ
  date: prev?.date || todayString(),
  category: prev?.category || 'sales',
  source: '',
  method: prev?.method || 'cash',
  amount: '',
  note: '',
});

export const createIncomeForm = (): IncomeFormState => ({
  department: '',
  reportDate: todayString(),
  items: [newIncomeFormItem()],
  remarks: '',
});

export const incomeFormFromReport = (r: IncomeReport): IncomeFormState => ({
  department: r.department || '',
  reportDate: r.report_date,
  items: r.items.length > 0
    ? r.items.map(it => ({ id: it.id, date: it.date, category: it.category, source: it.source, method: it.method, amount: String(it.amount), note: it.note || '' }))
    : [newIncomeFormItem()],
  remarks: r.remarks || '',
});

// 入力チェックと送信内容の組み立て。不備があれば alert して null を返す
export function buildIncomePayload(form: IncomeFormState): IncomePayload | null {
  if (!form.reportDate) {
    alert('記入日を入力してください');
    return null;
  }
  // 何も入力していない行（入金日・区分・入金方法の初期値だけの行）は無視する。途中まで入力した行は行番号を示して入力を求める
  const isBlank = (it: IncomeFormItem) => !it.source.trim() && !it.amount.trim() && !it.note.trim();
  const items: IncomeItem[] = [];
  for (let i = 0; i < form.items.length; i++) {
    const it = form.items[i];
    if (isBlank(it)) continue;
    const amount = Number(it.amount);
    if (!it.date || !it.source.trim() || !it.amount.trim()) {
      alert(`収入明細の${i + 1}行目の入金日・内容・入金元・金額を入力してください（不要な行はゴミ箱ボタンで削除してください）`);
      return null;
    }
    if (!Number.isInteger(amount) || amount <= 0) {
      alert(`収入明細の${i + 1}行目の金額は1円以上の整数で入力してください`);
      return null;
    }
    items.push({ ...(it.id ? { id: it.id } : {}), date: it.date, category: it.category, source: it.source.trim(), method: it.method, amount, note: it.note.trim() });
  }
  if (items.length === 0) {
    alert('収入明細を1件以上入力してください');
    return null;
  }
  return {
    department: form.department.trim(),
    reportDate: form.reportDate,
    items,
    remarks: form.remarks.trim(),
  };
}

// ===== 表示部品 =====

export function IncomeStatusBadge({ status }: { status: IncomeReport['status'] }) {
  return status === 'confirmed' ? (
    <span className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs bg-green-100 text-green-700 whitespace-nowrap flex-shrink-0">
      <CheckCircle2 className="w-3 h-3" />入金確認済み
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs bg-yellow-100 text-yellow-700 whitespace-nowrap flex-shrink-0">
      <Clock className="w-3 h-3" />入金確認待ち
    </span>
  );
}

// 区分のラベル（会計カテゴリのチップと同じ見た目。色クラスが無いので inline style）
function IncomeCategoryChip({ category }: { category: IncomeCategory }) {
  const opt = categoryOption(category);
  return (
    <span
      className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs whitespace-nowrap flex-shrink-0"
      style={{ backgroundColor: `${opt.color}1A`, border: `1px solid ${opt.color}66`, color: '#374151' }}
    >
      <span className="rounded-full flex-shrink-0" style={{ width: 8, height: 8, backgroundColor: opt.color }} />
      {opt.summaryLabel}
    </span>
  );
}

// 明細の内容・入金元をまとめた 1 行（一覧用）。例: 「株式会社〇〇 ほか2件」
const itemsHeadline = (items: IncomeItem[]) =>
  items.length === 0 ? '—' : items.length === 1 ? items[0].source : `${items[0].source} ほか${items.length - 1}件`;

// 日付入力の見た目。iOS Safari は日付入力を端末独自の見た目で描き、width:100% を無視して固有の幅・高さになる
// （記入日が枠の外へ伸びる、入金日が隣の金額欄に重なる）。独自の見た目を外して幅を明示すると、高さも隣の
// 文字入力欄と同じ（余白＋1行分）になる。議事録の日時入力と同じ対処
const DATE_INPUT_STYLE: React.CSSProperties = {
  display: 'block', width: '100%', maxWidth: '100%', minWidth: 0, boxSizing: 'border-box',
  WebkitAppearance: 'none', appearance: 'none', textAlign: 'left',
};

// 選択式のボタン群（支出伺いフォームの「支払方法」と同じ見た目）
function SegmentedButtons<T extends string>({ options, value, onChange }: {
  options: { value: T; label: string }[];
  value: T;
  onChange: (v: T) => void;
}) {
  return (
    <div className="flex gap-2">
      {options.map(opt => (
        <button
          key={opt.value}
          type="button"
          onClick={() => onChange(opt.value)}
          aria-pressed={value === opt.value}
          className={`flex-1 py-2 px-2 rounded-lg border-2 text-sm font-medium transition-colors whitespace-nowrap ${
            value === opt.value
              ? 'border-blue-500 bg-blue-50 text-blue-700'
              : 'border-gray-200 bg-white text-gray-600 hover:border-gray-300'
          }`}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

// 区分別集計の表（詳細画面）
function IncomeCategorySummaryTable({ items }: { items: IncomeItem[] }) {
  const summary = summarizeIncomeItems(items);
  const total = items.reduce((s, it) => s + (Number(it.amount) || 0), 0);
  return (
    <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
      <div className="flex items-center bg-gray-50 border-b border-gray-200 px-3 py-2 text-gray-500 text-xs">
        <span className="flex-1">区分</span>
        <span className="text-right" style={{ width: 48 }}>件数</span>
        <span className="text-right" style={{ width: 104 }}>金額</span>
      </div>
      {INCOME_CATEGORY_OPTIONS.map(opt => (
        <div key={opt.value} className="flex items-center px-3 py-2 border-b border-gray-100 text-sm">
          <span className="flex-1 text-gray-700">{opt.summaryLabel}</span>
          <span className="text-right text-gray-700" style={{ width: 48 }}>{summary[opt.value].count}</span>
          <span className="text-right text-gray-900" style={{ width: 104 }}>{formatYen(summary[opt.value].amount)}</span>
        </div>
      ))}
      <div className="flex items-center px-3 py-2 bg-gray-50 text-sm">
        <span className="flex-1 text-gray-700 font-medium">合計</span>
        <span className="text-right text-gray-700" style={{ width: 48 }}>{items.length}</span>
        <span className="text-right text-gray-900 font-bold" style={{ width: 104 }}>{formatYen(total)}</span>
      </div>
    </div>
  );
}

// 入金確認済みの収入の区分別合計（トップの収入カードと収入一覧の上部で共用）
function ConfirmedIncomeTotals({ incomes }: { incomes: IncomeReport[] }) {
  const confirmed = incomes.filter(r => r.status === 'confirmed');
  const summary = summarizeIncomeItems(confirmed.flatMap(r => r.items));
  return (
    <div className="grid grid-cols-3 gap-3">
      {INCOME_CATEGORY_OPTIONS.map(opt => (
        <div key={opt.value} className="text-center">
          <p className="text-gray-500 text-xs mb-1">{opt.summaryLabel}</p>
          <p className="text-gray-900 font-bold text-lg">{formatYen(summary[opt.value].amount)}</p>
        </div>
      ))}
    </div>
  );
}

// 入金確認済みの合計と、確認待ちの件数・金額の行
function IncomeTotalsFooter({ incomes }: { incomes: IncomeReport[] }) {
  const confirmedTotal = incomes.filter(r => r.status === 'confirmed').reduce((s, r) => s + (Number(r.total_amount) || 0), 0);
  const pending = incomes.filter(r => r.status === 'pending');
  const pendingTotal = pending.reduce((s, r) => s + (Number(r.total_amount) || 0), 0);
  return (
    <div className="flex items-center justify-between gap-2 border-t border-gray-100" style={{ marginTop: 12, paddingTop: 12 }}>
      {pending.length > 0 ? (
        <span className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs bg-yellow-100 text-yellow-700 whitespace-nowrap">
          <Clock className="w-3 h-3" />入金確認待ち {pending.length}件（{formatYen(pendingTotal)}）
        </span>
      ) : <span />}
      <p className="text-right whitespace-nowrap" style={{ fontWeight: 700, color: '#16a34a' }}>
        <span className="text-gray-500 text-xs" style={{ fontWeight: 400, marginRight: 4 }}>合計</span>{formatYen(confirmedTotal)}
      </p>
    </div>
  );
}

// ===== 会計管理トップ: 収入カード =====
// 予算サマリーの下に置く。タップで収入一覧へ
export function IncomeSummaryCard({ incomes, loading, onOpen }: { incomes: IncomeReport[]; loading: boolean; onOpen: () => void }) {
  return (
    <div
      role="link"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(); } }}
      className="bg-white rounded-2xl shadow-lg p-4 sm:p-6 mb-6 cursor-pointer hover:bg-gray-50 transition-colors"
      aria-label="収入一覧を開く"
    >
      <div className="flex items-center justify-between gap-2 mb-3">
        <p className="text-gray-500 text-sm">団体全体の収入（入金確認済み）</p>
        <span className="flex items-center gap-1 text-blue-600 text-sm whitespace-nowrap flex-shrink-0">
          {loading && <Loader2 className="w-4 h-4 animate-spin" />}
          収入一覧
          <ChevronRight className="w-4 h-4" />
        </span>
      </div>
      <ConfirmedIncomeTotals incomes={incomes} />
      <IncomeTotalsFooter incomes={incomes} />
    </div>
  );
}

// ===== 収入一覧 =====

type IncomeStatusFilter = 'all' | 'pending' | 'confirmed';

export function IncomeListView({ rootRef, organizationName, incomes, loading, onBack, onAdd, onOpen }: {
  rootRef: React.Ref<HTMLDivElement>;
  organizationName: string;
  incomes: IncomeReport[];
  loading: boolean;
  onBack: () => void;
  onAdd: () => void;
  onOpen: (report: IncomeReport) => void;
}) {
  const [filter, setFilter] = useState<IncomeStatusFilter>('all');
  const pendingCount = incomes.filter(r => r.status === 'pending').length;
  const confirmedCount = incomes.length - pendingCount;
  const filtered = incomes.filter(r => filter === 'all' || r.status === filter);
  // 「すべて」等のチップの色（会計の予算項目詳細の絞り込みチップと同じ）
  const chipStyle = (selected: boolean): React.CSSProperties =>
    selected
      ? { backgroundColor: '#111827', color: '#ffffff', borderColor: '#111827' }
      : { backgroundColor: '#ffffff', color: '#4b5563', borderColor: '#d1d5db' };
  const filters: { value: IncomeStatusFilter; label: string }[] = [
    { value: 'all', label: `すべて ${incomes.length}` },
    { value: 'pending', label: `入金確認待ち ${pendingCount}` },
    { value: 'confirmed', label: `入金確認済み ${confirmedCount}` },
  ];

  return (
    <div ref={rootRef} key="acc-incomeList" className="max-w-4xl mx-auto animate-view-enter">
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6 mb-6">
        <div className="flex items-center gap-3 mb-4">
          <button onClick={onBack} className="p-2 hover:bg-gray-100 rounded-lg transition-colors" aria-label="戻る">
            <ArrowLeft className="w-5 h-5 text-gray-600" />
          </button>
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 bg-gradient-to-r from-green-500 to-emerald-600 rounded-xl flex items-center justify-center">
              <HandCoins className="w-5 h-5 text-white" />
            </div>
            <div>
              <h2 className="text-gray-900 font-bold">収入</h2>
              <p className="text-gray-500 text-sm">{organizationName}</p>
            </div>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            onClick={onAdd}
            className="flex items-center gap-2 px-4 py-2 bg-gradient-to-r from-green-500 to-emerald-600 text-white rounded-lg hover:from-green-600 hover:to-emerald-700 transition-all text-sm"
          >
            <HandCoins className="w-4 h-4" />
            収入登録
          </button>
        </div>
      </div>

      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6 mb-6">
        <p className="text-gray-500 text-sm mb-3">入金確認済みの収入（区分別）</p>
        <ConfirmedIncomeTotals incomes={incomes} />
        <IncomeTotalsFooter incomes={incomes} />
      </div>

      <div className="bg-white rounded-2xl shadow-lg overflow-hidden">
        <div className="px-4 sm:px-6 py-4 border-b border-gray-200">
          <h3 className="text-gray-900" style={{ fontWeight: 700 }}>収入報告一覧</h3>
          {incomes.length > 0 && (
            <div className="flex items-center gap-2 overflow-x-auto mt-2 whitespace-nowrap" style={{ paddingTop: 4, paddingBottom: 4 }}>
              {filters.map(f => (
                <button
                  key={f.value}
                  type="button"
                  onClick={() => setFilter(f.value)}
                  className="px-3 py-1 rounded-full text-xs border flex-shrink-0 transition-colors"
                  style={chipStyle(filter === f.value)}
                  aria-pressed={filter === f.value}
                >
                  {f.label}
                </button>
              ))}
            </div>
          )}
        </div>
        {loading && incomes.length === 0 ? (
          <div className="flex items-center justify-center py-12">
            <Loader2 className="w-8 h-8 animate-spin text-blue-600" />
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-12 px-4">
            <div className="p-4 bg-gray-100 rounded-full mb-4">
              <HandCoins className="w-8 h-8 text-gray-400" />
            </div>
            <p className="text-gray-600 text-center">
              {incomes.length === 0 ? '収入の登録はありません' : '該当する収入報告はありません'}
            </p>
            {incomes.length === 0 && (
              <p className="text-gray-400 text-sm mt-1 text-center">協賛金や企画売上が入ったら「収入登録」から登録してください</p>
            )}
          </div>
        ) : (
          <div>
            {filtered.map(report => {
              const categories = INCOME_CATEGORY_OPTIONS.filter(opt => report.items.some(it => it.category === opt.value));
              return (
                <div
                  key={report.id}
                  onClick={() => onOpen(report)}
                  className="p-4 border-b border-gray-100 cursor-pointer hover:bg-gray-50 transition-colors"
                >
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <span className={`font-medium truncate ${report.department ? 'text-gray-900' : 'text-gray-400'}`}>{report.department || '部門なし'}</span>
                    <IncomeStatusBadge status={report.status} />
                  </div>
                  <p className="text-gray-600 text-sm truncate mb-2">{itemsHeadline(report.items)}</p>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1 flex-wrap min-w-0">
                      {categories.map(opt => <IncomeCategoryChip key={opt.value} category={opt.value} />)}
                      <span className="text-gray-400 text-xs whitespace-nowrap">
                        {formatDateJa(report.report_date)}・{report.created_by_name || '—'}
                      </span>
                    </div>
                    <span className="whitespace-nowrap flex-shrink-0" style={{ fontWeight: 700, color: '#16a34a' }}>
                      {formatYen(report.total_amount)}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

// ===== 収入登録 / 収入報告の編集 =====

export function IncomeFormView({ form, onChange, editTarget, creatorName, departmentOptions, submitting, onBack, onSubmit }: {
  form: IncomeFormState;
  onChange: (next: IncomeFormState) => void;
  editTarget: IncomeReport | null;     // 編集中の収入報告（登録時は null）
  creatorName: string;                 // 記入者（登録時は自分、編集時は元の記入者）
  departmentOptions: string[];         // 部門（担当）の選択肢（団体に登録済みの部門）
  submitting: boolean;
  onBack: () => void;
  onSubmit: () => void;
}) {
  const setField = <K extends keyof IncomeFormState>(key: K, value: IncomeFormState[K]) => onChange({ ...form, [key]: value });
  const updateItem = (index: number, patch: Partial<IncomeFormItem>) =>
    onChange({ ...form, items: form.items.map((it, i) => (i === index ? { ...it, ...patch } : it)) });
  const addItem = () => onChange({ ...form, items: [...form.items, newIncomeFormItem(form.items[form.items.length - 1])] });
  const removeItem = (index: number) => onChange({ ...form, items: form.items.filter((_, i) => i !== index) });

  // 入力中の明細から合計と区分別の内訳を出す（金額が数として読める行だけ）
  const countedItems: IncomeItem[] = form.items
    .filter(it => Number(it.amount) > 0)
    .map(it => ({ date: it.date, category: it.category, source: it.source, method: it.method, amount: Number(it.amount), note: it.note }));
  const total = countedItems.reduce((s, it) => s + it.amount, 0);
  const summary = summarizeIncomeItems(countedItems);
  const inputClass = 'w-full px-4 py-2 border-2 border-gray-200 rounded-lg focus:border-blue-500 focus:outline-none';
  const smallInputClass = 'w-full px-2 py-2 border border-gray-200 rounded focus:border-blue-500 focus:outline-none text-sm';

  return (
    <div key={editTarget ? 'acc-editIncome' : 'acc-addIncome'} className="max-w-lg mx-auto animate-view-enter">
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <div className="flex items-center gap-3 mb-6">
          <button onClick={onBack} className="p-2 hover:bg-gray-100 rounded-lg transition-colors" aria-label="戻る">
            <ArrowLeft className="w-5 h-5 text-gray-600" />
          </button>
          <h2 className="text-gray-900 font-bold">{editTarget ? '収入報告の編集' : '収入登録'}</h2>
        </div>

        <div className="space-y-4">
          {editTarget?.status === 'confirmed' && (
            <div className="bg-blue-50 border border-blue-200 rounded-lg p-3">
              <p className="text-blue-700 text-sm">
                入金確認済みの収入報告です。保存すると入金確認待ちに戻り、会計担当の再確認が必要になります。
              </p>
            </div>
          )}

          <div>
            {/* 狭いスマホで見出しが 2 行に折れても、入力欄どうしは下端で揃える */}
            <div className="grid grid-cols-2 gap-3 items-end">
              <div className="min-w-0">
                <label className="block text-gray-700 mb-2">部門（担当） <span className="text-gray-400 text-xs">(任意)</span></label>
                {/* 高さは隣の記入日（余白＋1行分＝44px）に揃える。プルダウンは端末によって少し低く描かれる */}
                <select
                  value={form.department}
                  onChange={(e) => setField('department', e.target.value)}
                  className={`${inputClass} bg-white`}
                  style={{ height: 44 }}
                >
                  <option value="">選択しない</option>
                  {departmentOptions.map(d => <option key={d} value={d}>{d}</option>)}
                  {/* 編集時、部門が削除・改名されていても今の値を選択肢に残す */}
                  {form.department && !departmentOptions.includes(form.department) && (
                    <option value={form.department}>{form.department}</option>
                  )}
                </select>
              </div>
              <div className="min-w-0">
                <label className="block text-gray-700 mb-2">記入日 <span className="text-red-500">*</span></label>
                {/* 狭いスマホでも日付が欠けないよう、左右の余白を他の欄より少し詰める */}
                <input
                  type="date"
                  value={form.reportDate}
                  onChange={(e) => setField('reportDate', e.target.value)}
                  className={`${inputClass} bg-white`}
                  style={{ ...DATE_INPUT_STYLE, paddingLeft: 12, paddingRight: 12 }}
                />
              </div>
            </div>
            {departmentOptions.length === 0 && (
              <p className="text-gray-400 text-xs mt-1">団体に部門が登録されていません</p>
            )}
          </div>
          <p className="text-gray-500 text-sm">記入者: {creatorName || '—'}</p>

          {/* １．収入明細 */}
          <div>
            <label className="block text-gray-700 mb-2">収入明細 <span className="text-red-500">*</span></label>
            <div className="space-y-3">
              {form.items.map((item, index) => {
                const opt = categoryOption(item.category);
                return (
                  <div key={index} className="border-2 border-gray-200 rounded-lg p-3 space-y-3">
                    <div className="flex items-center justify-between">
                      <span className="text-gray-500 text-xs" style={{ fontWeight: 700 }}>明細 {index + 1}</span>
                      <button
                        type="button"
                        onClick={() => removeItem(index)}
                        disabled={form.items.length <= 1}
                        className="p-1 text-gray-400 hover:text-red-500 disabled:opacity-30"
                        aria-label={`明細${index + 1}を削除`}
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div className="min-w-0">
                        <p className="text-gray-500 text-xs mb-1">入金日</p>
                        <input
                          type="date"
                          value={item.date}
                          onChange={(e) => updateItem(index, { date: e.target.value })}
                          className={`${smallInputClass} bg-white`}
                          style={DATE_INPUT_STYLE}
                        />
                      </div>
                      <div className="min-w-0">
                        <p className="text-gray-500 text-xs mb-1">金額（円）</p>
                        <div className="relative">
                          <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500 text-sm">¥</span>
                          {/* pl-* の一部は index.css に無いので ¥ の分の左余白は inline で指定 */}
                          <input
                            type="number"
                            inputMode="numeric"
                            value={item.amount}
                            onChange={(e) => updateItem(index, { amount: e.target.value })}
                            className={`${smallInputClass} text-right`}
                            style={{ paddingLeft: 24, minWidth: 0 }}
                            placeholder="0"
                            min="1"
                            step="1"
                          />
                        </div>
                      </div>
                    </div>
                    <div>
                      <p className="text-gray-500 text-xs mb-1">区分</p>
                      <SegmentedButtons
                        options={INCOME_CATEGORY_OPTIONS.map(o => ({ value: o.value, label: o.label }))}
                        value={item.category}
                        onChange={(v) => updateItem(index, { category: v })}
                      />
                      <p className="text-gray-400 text-xs mt-1">{opt.hint}</p>
                    </div>
                    <div>
                      <p className="text-gray-500 text-xs mb-1">内容・入金元（企画名／企業・団体名）</p>
                      <input
                        type="text"
                        value={item.source}
                        onChange={(e) => updateItem(index, { source: e.target.value })}
                        className={smallInputClass}
                        placeholder={opt.placeholder}
                        maxLength={100}
                      />
                    </div>
                    <div>
                      <p className="text-gray-500 text-xs mb-1">入金方法</p>
                      <SegmentedButtons
                        options={INCOME_METHOD_OPTIONS}
                        value={item.method}
                        onChange={(v) => updateItem(index, { method: v })}
                      />
                    </div>
                    <div>
                      <p className="text-gray-500 text-xs mb-1">備考</p>
                      <input
                        type="text"
                        value={item.note}
                        onChange={(e) => updateItem(index, { note: e.target.value })}
                        className={smallInputClass}
                        // 様式の注意書き: 振込による入金は振込日・振込名義を備考欄に記入する
                        placeholder={item.method === 'transfer' ? '振込日・振込名義を記入' : '任意'}
                        maxLength={100}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="flex items-center justify-between mt-2">
              <button
                type="button"
                onClick={addItem}
                className="flex items-center gap-1 text-blue-600 hover:text-blue-700 text-sm py-2"
              >
                <Plus className="w-4 h-4" />
                明細を追加
              </button>
              <p className="text-gray-900">
                <span className="text-gray-500 text-sm" style={{ marginRight: 6 }}>合計</span>
                <span style={{ fontWeight: 700 }}>{formatYen(total)}</span>
              </p>
            </div>
            {/* ２．区分別集計（入力中の内訳） */}
            {countedItems.length > 0 && (
              <p className="text-gray-500 text-xs text-right">
                {INCOME_CATEGORY_OPTIONS.filter(o => summary[o.value].count > 0)
                  .map(o => `${o.summaryLabel} ${formatYen(summary[o.value].amount)}（${summary[o.value].count}件）`)
                  .join('　')}
              </p>
            )}
          </div>

          {/* ３．特記事項 */}
          <div>
            <label className="block text-gray-700 mb-2">特記事項</label>
            <textarea
              value={form.remarks}
              onChange={(e) => setField('remarks', e.target.value)}
              className={`${inputClass} resize-none`}
              rows={3}
              maxLength={1000}
              placeholder="任意"
            />
          </div>

          <button
            onClick={onSubmit}
            disabled={submitting}
            className="w-full py-3 bg-gradient-to-r from-green-500 to-emerald-600 text-white rounded-lg hover:from-green-600 hover:to-emerald-700 transition-all disabled:opacity-50"
          >
            {editTarget ? (submitting ? '保存中...' : '保存する') : (submitting ? '登録中...' : '収入を登録')}
          </button>
        </div>
      </div>
    </div>
  );
}

// ===== 会計設定: 協賛金領収書の番号 =====

// 領収書番号の年度（4 月始まり）
const fiscalYearOfDate = (s: string) => {
  const { y, m } = splitDate(s);
  return m < 4 ? y - 1 : y;
};

// 次に発行する番号の確認と変更（会計設定モーダル内。会計担当・管理者）
export function ReceiptNumberSettings({ apiBase }: { apiBase: string }) {
  const fiscalYear = fiscalYearOfDate(todayString());
  const [info, setInfo] = useState<{ nextSeq: number; nextNumber: string; lastNumber: string | null } | null>(null);
  const [input, setInput] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await authedFetch(`${apiBase}/receipt-settings?fiscalYear=${fiscalYear}`);
        const result = await res.json();
        if (!cancelled && res.ok) {
          setInfo(result);
          setInput(String(result.nextSeq));
        }
      } catch (error) {
        console.error('Fetch receipt settings error:', error);
      }
    })();
    return () => { cancelled = true; };
  }, [apiBase, fiscalYear]);

  const save = async () => {
    const nextSeq = Number(input);
    if (!Number.isInteger(nextSeq) || nextSeq < 1) {
      alert('番号は1以上の整数で入力してください');
      return;
    }
    setSaving(true);
    try {
      const res = await authedFetch(`${apiBase}/receipt-settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fiscalYear, nextSeq }),
      });
      const result = await res.json().catch(() => ({}));
      if (!res.ok) {
        alert(result.error || '領収書番号の変更に失敗しました');
        return;
      }
      setInfo(result);
      setInput(String(result.nextSeq));
    } catch (error) {
      console.error('Update receipt settings error:', error);
      alert('領収書番号の変更に失敗しました');
    } finally {
      setSaving(false);
    }
  };

  return (
    <section>
      <div className="flex items-center gap-2 mb-1">
        <Receipt className="w-4 h-4 text-blue-600" />
        <h4 className="text-gray-900" style={{ fontWeight: 700 }}>協賛金領収書</h4>
      </div>
      <p className="text-gray-500 text-sm mb-3">収入報告の協賛金明細から発行する領収書の番号です。発行するたびに自動で1つずつ進みます。</p>
      <div className="bg-gray-50 rounded-lg p-3 space-y-2">
        <p className="text-gray-700 text-sm">
          次に発行する番号: <span style={{ fontWeight: 700 }}>{info ? info.nextNumber : '…'}</span>
        </p>
        {info?.lastNumber && <p className="text-gray-400 text-xs">アプリで最後に発行した番号: {info.lastNumber}</p>}
        <div className="flex items-center gap-2">
          <span className="text-gray-600 text-sm flex-shrink-0">{fiscalYear}-</span>
          <input
            type="number"
            inputMode="numeric"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            className="flex-1 min-w-0 px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 outline-none bg-white"
            style={{ fontSize: '16px' }}
            min="1"
            aria-label="次に発行する領収書番号"
          />
          <button
            type="button"
            onClick={save}
            disabled={saving || !info || input === String(info.nextSeq)}
            className="px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all disabled:opacity-50 flex items-center gap-1 whitespace-nowrap flex-shrink-0"
          >
            {saving && <Loader2 className="w-4 h-4 animate-spin" />}
            変更
          </button>
        </div>
        <p className="text-gray-400 text-xs">手作業で発行した領収書がある場合は、その次の番号に変更してください。</p>
      </div>
    </section>
  );
}

// ===== 協賛金領収書（詳細画面の協賛金明細ごと） =====

export type ReceiptIssueInput = { itemId: string; recipient: string; honorific: IncomeReceipt['honorific']; issuedDate: string };
const RECEIPT_HONORIFIC_OPTIONS: { value: IncomeReceipt['honorific']; label: string }[] = [
  { value: '御中', label: '御中' },
  { value: '様', label: '様' },
];

// 発行済みなら番号と PDF の再ダウンロード（会計担当・管理者は取り消しも）、未発行なら発行フォーム
function SponsorshipReceiptSection({ item, receipts, confirmed, canIssue, canVoid, busy, onIssue, onDownload, onVoid }: {
  item: IncomeItem;
  receipts: IncomeReceipt[];
  confirmed: boolean;
  canIssue: boolean;
  canVoid: boolean;
  busy: boolean;
  onIssue: (input: ReceiptIssueInput) => Promise<boolean>;
  onDownload: (receipt: IncomeReceipt) => void;
  onVoid: (receipt: IncomeReceipt) => void;
}) {
  const active = receipts.find(r => !r.voided_at);
  const voided = receipts.filter(r => r.voided_at);
  const [open, setOpen] = useState(false);
  const [recipient, setRecipient] = useState(item.source);
  const [honorific, setHonorific] = useState<IncomeReceipt['honorific']>('御中');
  const [issuedDate, setIssuedDate] = useState(todayString);
  const canShowIssue = !active && confirmed && canIssue;
  if (!active && voided.length === 0 && !canShowIssue) return null;

  const submit = async () => {
    if (!item.id || !recipient.trim() || !issuedDate) return;
    const ok = await onIssue({ itemId: item.id, recipient: recipient.trim(), honorific, issuedDate });
    if (ok) setOpen(false);
  };

  return (
    <div className="mt-2 space-y-2">
      {active && (
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <span className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs bg-green-100 text-green-700 whitespace-nowrap">
            <Receipt className="w-3 h-3" />領収書 {active.receipt_number} 発行済み
          </span>
          <div className="flex items-center gap-3">
            <button onClick={() => onDownload(active)} className="flex items-center gap-1 text-blue-600 hover:text-blue-700 text-xs">
              <Download className="w-3 h-3" />PDF
            </button>
            {canVoid && (
              <button onClick={() => onVoid(active)} disabled={busy} className="text-gray-400 hover:text-red-600 text-xs disabled:opacity-50">
                取り消す
              </button>
            )}
          </div>
        </div>
      )}
      {canShowIssue && !open && (
        <button
          onClick={() => setOpen(true)}
          className="flex items-center gap-1 px-3 py-1 rounded-lg border border-blue-200 bg-blue-50 text-blue-700 text-xs"
        >
          <Receipt className="w-3 h-3" />領収書を発行
        </button>
      )}
      {canShowIssue && open && (
        <div className="bg-blue-50 border border-blue-200 rounded-lg p-3 space-y-3">
          <div>
            <p className="text-gray-500 text-xs mb-1">宛名</p>
            <input
              type="text"
              value={recipient}
              onChange={(e) => setRecipient(e.target.value)}
              className="w-full px-2 py-2 border border-gray-200 rounded focus:border-blue-500 focus:outline-none text-sm bg-white"
              maxLength={60}
            />
          </div>
          {/* 敬称（ボタン 2 つ分）と発行日を横に並べる。狭いスマホで発行日の幅が日付 1 つ分（8.75rem）に
              足りないときは、発行日を次の行へ折り返して日付が欠けないようにする */}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            <div style={{ flex: '0 0 6.5rem' }}>
              <p className="text-gray-500 text-xs mb-1">敬称</p>
              <SegmentedButtons options={RECEIPT_HONORIFIC_OPTIONS} value={honorific} onChange={setHonorific} />
            </div>
            <div style={{ flex: '1 1 8.75rem', minWidth: 0 }}>
              <p className="text-gray-500 text-xs mb-1">発行日</p>
              <input
                type="date"
                value={issuedDate}
                onChange={(e) => setIssuedDate(e.target.value)}
                className="w-full px-2 py-2 border border-gray-200 rounded focus:border-blue-500 focus:outline-none text-sm bg-white"
                style={DATE_INPUT_STYLE}
              />
            </div>
          </div>
          <p className="text-gray-600 text-xs">
            金額 {formatYen(item.amount)}・受領日 {formatDateJa(item.date)}・受領方法 {methodLabel(item.method)}。領収書番号は発行時に自動で付きます。
          </p>
          <div className="flex gap-2">
            <button
              onClick={() => setOpen(false)}
              disabled={busy}
              className="flex-1 py-2 bg-white border border-gray-300 text-gray-600 rounded-lg text-sm disabled:opacity-50"
            >
              キャンセル
            </button>
            <button
              onClick={submit}
              disabled={busy || !recipient.trim() || !issuedDate}
              className="flex-1 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all text-sm disabled:opacity-50 flex items-center justify-center gap-1"
            >
              <Download className="w-4 h-4" />
              PDFで発行
            </button>
          </div>
        </div>
      )}
      {voided.map(v => (
        <p key={v.id} className="text-gray-400 text-xs">
          取消済み {v.receipt_number}（{v.recipient} {v.honorific}）
        </p>
      ))}
    </div>
  );
}

// ===== 収入報告書の詳細 =====

export function IncomeDetailView({ rootRef, report, canManage, canEdit, busy, onBack, onConfirm, onUnconfirm, onEdit, onDelete, onExport, receiptsEnabled, canIssueReceipt, onIssueReceipt, onDownloadReceipt, onVoidReceipt }: {
  rootRef: React.Ref<HTMLDivElement>;
  report: IncomeReport;
  canManage: boolean;  // 入金確認・確認の取り消し・領収書の取り消し（会計担当・管理者）
  canEdit: boolean;    // 編集・削除（会計担当・管理者 / 入金確認前の登録者本人）
  busy: boolean;
  onBack: () => void;
  onConfirm: () => void;
  onUnconfirm: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onExport: () => void;
  receiptsEnabled: boolean;   // 協賛金領収書を使う団体か（様式が藤龍祭のもの）
  canIssueReceipt: boolean;   // 領収書の発行（会計担当・管理者 / 登録者本人）
  onIssueReceipt: (input: ReceiptIssueInput) => Promise<boolean>;
  onDownloadReceipt: (receipt: IncomeReceipt) => void;
  onVoidReceipt: (receipt: IncomeReceipt) => void;
}) {
  const pages = Math.max(1, Math.ceil(report.items.length / INCOME_ITEMS_PER_PAGE));
  const receipts = report.receipts || [];
  const hasSponsorship = report.items.some(it => it.category === 'sponsorship');
  // 編集で明細が消えた領収書（控えは残る）
  const orphanReceipts = receipts.filter(r => !r.voided_at && !report.items.some(it => it.id && it.id === r.item_id));

  return (
    <div ref={rootRef} key="acc-incomeDetail" className="max-w-lg mx-auto animate-view-enter">
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <div className="flex items-center gap-3 mb-6">
          <button onClick={onBack} className="p-2 hover:bg-gray-100 rounded-lg transition-colors" aria-label="戻る">
            <ArrowLeft className="w-5 h-5 text-gray-600" />
          </button>
          <h2 className="text-gray-900 font-bold">収入報告書</h2>
          {busy && <Loader2 className="w-4 h-4 animate-spin text-blue-500 ml-auto" />}
        </div>

        <div className="space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className={`font-bold text-lg min-w-0 break-words ${report.department ? 'text-gray-900' : 'text-gray-400'}`}>{report.department || '部門なし'}</h3>
            <IncomeStatusBadge status={report.status} />
          </div>

          <div className="grid grid-cols-1 gap-3 p-4 bg-gray-50 rounded-lg">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <p className="text-gray-500 text-sm">記入日</p>
                <p className="text-gray-900">{formatDateJa(report.report_date)}</p>
              </div>
              <div>
                <p className="text-gray-500 text-sm">記入者</p>
                <p className="text-gray-900">{report.created_by_name || '—'}</p>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <p className="text-gray-500 text-sm">入金確認者</p>
                <p className="text-gray-900">{report.confirmed_by_name || '—'}</p>
              </div>
              {report.confirmed_at && (
                <div>
                  <p className="text-gray-500 text-sm">確認日</p>
                  <p className="text-gray-900">{formatDateJa(toDateInputValue(new Date(report.confirmed_at)))}</p>
                </div>
              )}
            </div>

            {/* １．収入明細 */}
            <div>
              <p className="text-gray-500 text-sm mb-2">収入明細</p>
              {receiptsEnabled && hasSponsorship && report.status === 'pending' && (
                <p className="text-gray-400 text-xs mb-2">入金確認後、協賛金の明細から領収書（PDF）を発行できます</p>
              )}
              <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
                {report.items.map((item, i) => (
                  <div key={i} className="px-3 py-3 border-b border-gray-100">
                    <div className="flex items-start justify-between gap-2 mb-2">
                      <span className="text-gray-900 text-sm font-medium min-w-0 break-words">{item.source}</span>
                      <span className="text-gray-900 text-sm whitespace-nowrap flex-shrink-0" style={{ fontWeight: 700 }}>{formatYen(item.amount)}</span>
                    </div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <IncomeCategoryChip category={item.category} />
                      <span className="text-gray-500 text-xs">入金日 {formatMonthDay(item.date)}</span>
                      <span className="text-gray-500 text-xs">{methodLabel(item.method)}</span>
                    </div>
                    {item.note && (
                      <p className="text-gray-600 text-xs mt-1 break-words">
                        <span className="text-gray-400" style={{ marginRight: 4 }}>備考</span>{item.note}
                      </p>
                    )}
                    {receiptsEnabled && item.category === 'sponsorship' && item.id && (
                      <SponsorshipReceiptSection
                        item={item}
                        receipts={receipts.filter(r => r.item_id === item.id)}
                        confirmed={report.status === 'confirmed'}
                        canIssue={canIssueReceipt}
                        canVoid={canManage}
                        busy={busy}
                        onIssue={onIssueReceipt}
                        onDownload={onDownloadReceipt}
                        onVoid={onVoidReceipt}
                      />
                    )}
                  </div>
                ))}
                {orphanReceipts.map(r => (
                  <div key={r.id} className="px-3 py-3 border-b border-gray-100 flex items-center justify-between gap-2">
                    <span className="text-gray-500 text-xs min-w-0 break-words">
                      領収書 {r.receipt_number}（{r.recipient} {r.honorific}・{formatYen(r.amount)}）※明細は削除済み
                    </span>
                    <button onClick={() => onDownloadReceipt(r)} className="flex items-center gap-1 text-blue-600 hover:text-blue-700 text-xs flex-shrink-0">
                      <Download className="w-3 h-3" />PDF
                    </button>
                  </div>
                ))}
                <div className="px-3 py-3 bg-gray-50 flex items-center justify-between">
                  <span className="text-gray-700 text-sm font-medium">合計</span>
                  <span className="text-sm" style={{ fontWeight: 700, color: '#16a34a' }}>{formatYen(report.total_amount)}</span>
                </div>
              </div>
            </div>

            {/* ２．区分別集計 */}
            <div>
              <p className="text-gray-500 text-sm mb-2">区分別集計</p>
              <IncomeCategorySummaryTable items={report.items} />
            </div>

            {/* ３．特記事項 */}
            <div>
              <p className="text-gray-500 text-sm">特記事項</p>
              <p className="text-gray-900 whitespace-pre-wrap break-words">{report.remarks || 'なし'}</p>
            </div>
          </div>

          {/* 収入報告書（Word）の出力。明細が 1 枚に収まらない場合は何枚に分かれるかを先に案内する */}
          <div className="space-y-2">
            {pages > 1 && (
              <div className="rounded-lg flex items-start gap-2" style={{ backgroundColor: '#fffbeb', border: '1px solid #fcd34d', padding: '12px' }}>
                <AlertTriangle className="w-4 h-4 flex-shrink-0" style={{ color: '#d97706', marginTop: '2px' }} />
                <p className="break-words" style={{ fontSize: '12px', color: '#78350f', lineHeight: 1.6 }}>
                  収入明細が{report.items.length}件あり、1枚に入る{INCOME_ITEMS_PER_PAGE}件を超えるため、収入報告書は全{pages}枚に分かれます（右上のNo.に通し番号が入ります）。2枚目以降も忘れずに印刷してください。
                </p>
              </div>
            )}
            <button
              onClick={onExport}
              className="w-full py-3 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all font-medium flex items-center justify-center gap-2"
            >
              <Download className="w-4 h-4" />
              収入報告書を出力（Word）
            </button>
          </div>

          {/* 会計担当・管理者の入金確認 */}
          {canManage && report.status === 'pending' && (
            <button
              onClick={onConfirm}
              disabled={busy}
              className="w-full py-3 bg-green-500 text-white rounded-lg hover:bg-green-600 transition-colors font-medium flex items-center justify-center gap-2 disabled:opacity-50"
            >
              <CheckCircle2 className="w-4 h-4" />
              入金を確認する
            </button>
          )}
          {!canManage && report.status === 'pending' && (
            <div className="bg-blue-50 border border-blue-200 rounded-lg p-3">
              <p className="text-blue-700 text-sm">会計担当の入金確認をお待ちください。</p>
            </div>
          )}

          {/* 右下の小さな操作: 入金確認の取り消し・編集・削除（支出伺い詳細と同じく目立たないアイコン） */}
          {((canManage && report.status === 'confirmed') || canEdit) && (
            <div className="flex justify-end items-center gap-2 mt-2">
              {canManage && report.status === 'confirmed' && (
                <button
                  onClick={onUnconfirm}
                  disabled={busy}
                  className="flex items-center gap-1 p-1 text-gray-400 hover:text-blue-600 transition-colors text-xs disabled:opacity-50"
                  title="入金確認を取り消す"
                >
                  <RotateCcw className="w-4 h-4" />
                  確認を取り消す
                </button>
              )}
              {canEdit && (
                <>
                  <button
                    onClick={onEdit}
                    disabled={busy}
                    className="p-1 text-gray-400 hover:text-blue-600 transition-colors disabled:opacity-50"
                    title="編集"
                    aria-label="収入報告を編集"
                  >
                    <Pencil className="w-4 h-4" />
                  </button>
                  <button
                    onClick={onDelete}
                    disabled={busy}
                    className="p-1 text-red-400 hover:text-red-600 transition-colors disabled:opacity-50"
                    title="削除"
                    aria-label="収入報告を削除"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ===== 収入報告書（Word）出力 =====
// public/income_report_template.docx（会計記入様式２（収入）。いただいた様式そのもの）の document.xml に値を差し込む。
// 表の並び: [0] 部門・記入者・記入日・入金確認者 / [1] 押印欄（空欄のまま）/ [2] 収入明細（見出し + 12 行 + 小計）/
//           [3] 区分別集計（見出し + 3 区分 + 合計）/ [4] 添付書類・特記事項（添付書類の行は出力時に外す）
// 12 件を超える場合は本文一式を複製して 2 枚目以降を作り、右上の No. に通し番号を入れる。
// 区分別集計は報告書全体の集計（各ページ同じ）、小計はそのページ分。
const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';

const toFullWidthDigits = (n: number): string =>
  String(n).replace(/[0-9]/g, (d) => String.fromCharCode(0xff10 + Number(d)));

const wChildren = (el: Element, localName: string): Element[] =>
  Array.from(el.childNodes).filter((n): n is Element =>
    n.nodeType === 1 && (n as Element).localName === localName && (n as Element).namespaceURI === W_NS);

// 段落の文字を差し替える（最初の run の書式を残し、他の run は消す。改行は <w:br/>）
function setParagraphText(p: Element, text: string) {
  const doc = p.ownerDocument;
  const runs = wChildren(p, 'r');
  let run = runs[0];
  if (!run) {
    run = doc.createElementNS(W_NS, 'w:r');
    p.appendChild(run);
  }
  runs.slice(1).forEach(r => p.removeChild(r));
  Array.from(run.childNodes).forEach(n => {
    if (!(n.nodeType === 1 && (n as Element).localName === 'rPr')) run.removeChild(n);
  });
  text.split('\n').forEach((line, i) => {
    if (i > 0) run.appendChild(doc.createElementNS(W_NS, 'w:br'));
    const t = doc.createElementNS(W_NS, 'w:t');
    t.setAttributeNS(XML_NS, 'xml:space', 'preserve');
    t.textContent = line;
    run.appendChild(t);
  });
}

function setParagraphAlign(p: Element, align: 'left' | 'center' | 'right') {
  const pPr = wChildren(p, 'pPr')[0];
  const jc = pPr ? wChildren(pPr, 'jc')[0] : undefined;
  if (jc) jc.setAttributeNS(W_NS, 'w:val', align);
}

// セルの文字を差し替える（最初の段落だけ残す）
function setCellText(tc: Element, text: string, align?: 'left' | 'center' | 'right') {
  const paragraphs = wChildren(tc, 'p');
  if (paragraphs.length === 0) return;
  paragraphs.slice(1).forEach(p => tc.removeChild(p));
  setParagraphText(paragraphs[0], text);
  if (align) setParagraphAlign(paragraphs[0], align);
}

// セル内のチェック欄「□ラベル」を「■ラベル」にする
function checkBoxes(tc: Element, labels: string[]) {
  Array.from(tc.getElementsByTagNameNS(W_NS, 't')).forEach(t => {
    let s = t.textContent || '';
    labels.forEach(label => { s = s.split(`□${label}`).join(`■${label}`); });
    t.textContent = s;
  });
}

const rowsOf = (tbl: Element) => wChildren(tbl, 'tr');
const cellsOf = (tr: Element) => wChildren(tr, 'tc');

function fillIncomeReportPage(nodes: Element[], report: IncomeReport, organizationName: string, pageIndex: number, totalPages: number) {
  const paragraphs = nodes.filter(n => n.localName === 'p');
  const tables = nodes.filter(n => n.localName === 'tbl');
  if (tables.length < 5 || paragraphs.length < 2) throw new Error('収入報告書のテンプレートの形式が想定と異なります');

  // 右上の No.（複数枚のときだけ通し番号）と表題（年度は記入日の年度。4 月始まり）
  if (totalPages > 1) setParagraphText(paragraphs[0], `No.　${pageIndex + 1}　　　　`);
  const { y, m, d } = splitDate(report.report_date);
  const fiscalReiwa = (m < 4 ? y - 1 : y) - 2018;
  const eventName = organizationName.replace(/実行委員会$/, '') || organizationName;
  setParagraphText(paragraphs[1], `令和${toFullWidthDigits(fiscalReiwa)}年度 ${eventName}　収入報告書`);

  // 部門（担当）・記入者 / 記入日・入金確認者
  const [headRow1, headRow2] = rowsOf(tables[0]);
  setCellText(cellsOf(headRow1)[1], report.department || '');
  setCellText(cellsOf(headRow1)[3], report.created_by_name || '');
  setCellText(cellsOf(headRow2)[1], `令和${y - 2018}年${m}月${d}日`);
  setCellText(cellsOf(headRow2)[3], report.confirmed_by_name || '');

  // １．収入明細（このページ分）。空いた行はテンプレートのまま（手書き用の「／」「□」を残す）
  const itemRows = rowsOf(tables[2]);
  const pageItems = report.items.slice(pageIndex * INCOME_ITEMS_PER_PAGE, (pageIndex + 1) * INCOME_ITEMS_PER_PAGE);
  pageItems.forEach((item, i) => {
    const cells = cellsOf(itemRows[1 + i]);
    const md = splitDate(item.date);
    setCellText(cells[0], `${md.m}／${md.d}`, 'center');
    checkBoxes(cells[1], [categoryOption(item.category).label]);
    setCellText(cells[2], item.source);
    checkBoxes(cells[3], [methodLabel(item.method)]);
    setCellText(cells[4], (Number(item.amount) || 0).toLocaleString('ja-JP'), 'right');
    setCellText(cells[5], item.note || '');
  });
  const pageTotal = pageItems.reduce((s, it) => s + (Number(it.amount) || 0), 0);
  setCellText(cellsOf(itemRows[1 + INCOME_ITEMS_PER_PAGE])[1], pageTotal.toLocaleString('ja-JP'), 'right');

  // ２．区分別集計（報告書全体）
  const summaryRows = rowsOf(tables[3]);
  const summary = summarizeIncomeItems(report.items);
  INCOME_CATEGORY_OPTIONS.forEach((opt, i) => {
    const cells = cellsOf(summaryRows[1 + i]);
    setCellText(cells[2], String(summary[opt.value].count), 'center');
    setCellText(cells[3], summary[opt.value].amount.toLocaleString('ja-JP'), 'right');
  });
  const totalCells = cellsOf(summaryRows[1 + INCOME_CATEGORY_OPTIONS.length]);
  setCellText(totalCells[1], String(report.items.length), 'center');
  setCellText(totalCells[2], (Number(report.total_amount) || 0).toLocaleString('ja-JP'), 'right');

  // ３．特記事項: 添付書類は廃止したので、見出しを「３．特記事項」にし、表から添付書類の見出し行とチェック欄を外す。
  // 枠内は見出しと重なる「特記事項：」を付けず本文だけ（空なら手書き用の空欄。行の最小高さは様式のまま）
  const sectionHeading = paragraphs.find(p => (p.textContent || '').includes('添付書類・特記事項'));
  if (sectionHeading) setParagraphText(sectionHeading, '３．特記事項');
  const [attachHeaderRow, remarksRow] = rowsOf(tables[4]);
  tables[4].removeChild(attachHeaderRow);
  const remarksCell = cellsOf(remarksRow)[0];
  const remarksCellParagraphs = wChildren(remarksCell, 'p');
  const remarksParagraph = remarksCellParagraphs[remarksCellParagraphs.length - 1];
  remarksCellParagraphs.slice(0, -1).forEach(p => remarksCell.removeChild(p));
  setParagraphText(remarksParagraph, report.remarks || '');
}

export async function exportIncomeReportDocx(report: IncomeReport, organizationName: string) {
  // 動的インポート: JSZip は初回ロード時には読み込まず、出力時にのみ取得
  const JSZip = (await import('jszip')).default;
  const response = await fetch('/income_report_template.docx');
  if (!response.ok) throw new Error(`template HTTP ${response.status}`);
  const zip = await JSZip.loadAsync(await response.arrayBuffer());
  const docFile = zip.file('word/document.xml');
  if (!docFile) throw new Error('document.xml not found');

  const doc = new DOMParser().parseFromString(await docFile.async('string'), 'application/xml');
  if (doc.getElementsByTagName('parsererror').length > 0) throw new Error('document.xml parse error');
  const body = doc.getElementsByTagNameNS(W_NS, 'body')[0];
  const sectPr = wChildren(body, 'sectPr')[0] || null;

  // 本文（sectPr 以外）をひな形として取り外し、ページ数分だけ複製して差し込む
  const templateNodes = Array.from(body.childNodes).filter(n => n !== sectPr);
  templateNodes.forEach(n => body.removeChild(n));
  const totalPages = Math.max(1, Math.ceil(report.items.length / INCOME_ITEMS_PER_PAGE));
  for (let page = 0; page < totalPages; page++) {
    const nodes = templateNodes.map(n => n.cloneNode(true));
    nodes.forEach(n => body.insertBefore(n, sectPr));
    const elements = nodes.filter((n): n is Element => n.nodeType === 1);
    fillIncomeReportPage(elements, report, organizationName, page, totalPages);
    // 2 枚目以降は新しいページから始める（pPr の子要素は順序が決まっており、pageBreakBefore は spacing・jc より前）
    if (page > 0) {
      const first = elements.find(n => n.localName === 'p');
      if (first) {
        let pPr = wChildren(first, 'pPr')[0];
        if (!pPr) {
          pPr = doc.createElementNS(W_NS, 'w:pPr');
          first.insertBefore(pPr, first.firstChild);
        }
        pPr.insertBefore(doc.createElementNS(W_NS, 'w:pageBreakBefore'), pPr.firstChild);
      }
    }
  }

  let xml = new XMLSerializer().serializeToString(doc);
  if (!xml.startsWith('<?xml')) xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${xml}`;
  zip.file('word/document.xml', xml);
  const blob = await zip.generateAsync({
    type: 'blob',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    compression: 'DEFLATE', // 既定は無圧縮（STORE）でファイルが 10 倍近くになる
  });

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  const { y, m, d } = splitDate(report.report_date);
  const dateStamp = `${y}${String(m).padStart(2, '0')}${String(d).padStart(2, '0')}`;
  const safeDepartment = (report.department || '').replace(/[\\/:*?"<>|]/g, '_');
  a.download = `収入報告書_${safeDepartment ? `${safeDepartment}_` : ''}${dateStamp}.docx`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
