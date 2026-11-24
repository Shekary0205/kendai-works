// 会計管理の「収入」: 協賛金・企画売上などの収入を、収入報告（会計記入様式２（収入）の項目）単位で登録・入金確認する。
// 画面遷移と履歴（戻るボタン）は AccountingManagement が持ち、このファイルは
//   - 収入報告の一覧取得と更新（useIncomeReports）
//   - 各画面（収入一覧 / 収入登録・編集 / 収入報告の詳細。会計管理トップの「収入」ボタンから収入一覧を開く）
// を受け持つ。
// ※ index.css は静的ビルド済みで未収録のクラスは無音で効かないため、色・太さ等は既存の会計画面と同じクラスか inline style で指定する
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronLeft, MoreHorizontal, X, Plus, Loader2, CheckCircle2, Clock, Trash2, Download, Pencil, RotateCcw, Receipt } from 'lucide-react';
import { createPortal } from 'react-dom';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { usePcLayout } from '../hooks/usePcLayout';
import { PcPageHead, pcWide } from './PcPageHead';
import { PcMenuButton } from './PcMenuButton';
import { getCached, updateCachedData, writeCache } from '../utils/dataCache';
import { authedFetch } from '../utils/authedFetch';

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
  title: string | null;      // タイトル（例: 協賛金（10月分））。登録・編集では必須（migration 040 より前の報告にも補ってある）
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
// listUrl: 一覧の取得先（過去の年度を見ているときは年度つき）。キャッシュもこの URL ごとに分かれる
export function useIncomeReports(apiBase: string, listUrl?: string) {
  const url = listUrl || `${apiBase}/incomes`;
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

// ===== 登録・編集フォームの state =====

// 入力中の明細 1 行（金額は入力中の文字列で持つ）
export type IncomeFormItem = { id?: string; date: string; category: IncomeCategory; source: string; method: IncomeMethod; amount: string; note: string };
export type IncomeFormState = {
  title: string;
  reportDate: string;
  items: IncomeFormItem[];
  remarks: string;
};
export type IncomePayload = {
  title: string;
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
  title: '',
  reportDate: todayString(),
  items: [newIncomeFormItem()],
  remarks: '',
});

export const incomeFormFromReport = (r: IncomeReport): IncomeFormState => ({
  title: r.title || '',
  reportDate: r.report_date,
  items: r.items.length > 0
    ? r.items.map(it => ({ id: it.id, date: it.date, category: it.category, source: it.source, method: it.method, amount: String(it.amount), note: it.note || '' }))
    : [newIncomeFormItem()],
  remarks: r.remarks || '',
});

// 入力チェックと送信内容の組み立て。不備があれば alert して null を返す
export function buildIncomePayload(form: IncomeFormState): IncomePayload | null {
  if (!form.title.trim()) {
    alert('タイトルを入力してください');
    return null;
  }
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
    title: form.title.trim(),
    reportDate: form.reportDate,
    items,
    remarks: form.remarks.trim(),
  };
}

// ===== 表示部品 =====

export function IncomeStatusBadge({ status }: { status: IncomeReport['status'] }) {
  return status === 'confirmed'
    ? <span className="kw-pill is-ok" style={{ flex: 'none' }}>入金確認済み</span>
    : <span className="kw-pill is-wait" style={{ flex: 'none' }}>入金確認待ち</span>;
}

// 区分のラベル（会計カテゴリのチップと同じ見た目）
function IncomeCategoryChip({ category }: { category: IncomeCategory }) {
  const opt = categoryOption(category);
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, height: 24, padding: '0 10px', borderRadius: 999, fontSize: 12, fontWeight: 700, backgroundColor: `${opt.color}1F`, color: '#2B303A', whiteSpace: 'nowrap', flex: 'none' }}>
      <span style={{ width: 8, height: 8, borderRadius: '50%', backgroundColor: opt.color, flex: 'none' }} />
      {opt.summaryLabel}
    </span>
  );
}

// 明細の内容・入金元をまとめた 1 行（一覧用）。例: 「株式会社〇〇 ほか2件」
const itemsHeadline = (items: IncomeItem[]) =>
  items.length === 0 ? '—' : items.length === 1 ? items[0].source : `${items[0].source} ほか${items.length - 1}件`;

// 画面の土台（会計管理と同じ）
const incRoot: React.CSSProperties = { overflow: 'visible', minHeight: '100%', maxWidth: 672, margin: '0 auto', background: 'transparent' };
// 上のバーはスクロールしても上に残す(ほかのタブと同じ)
const incTop: React.CSSProperties = { position: 'sticky', top: 'env(safe-area-inset-top, 0px)', zIndex: 3, background: 'var(--kw-bg)', boxShadow: '0 -80px 0 0 var(--kw-bg)' };
const incBar: React.CSSProperties = { position: 'sticky', bottom: 0, background: 'linear-gradient(to top, var(--kw-bg) 70%, transparent)', paddingBottom: 'calc(16px + env(safe-area-inset-bottom, 0px))', zIndex: 2 };
const incKv = (label: string, value: React.ReactNode) => (
  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, fontSize: 15 }}>
    <span style={{ color: 'var(--kw-sub)', flex: 'none' }}>{label}</span>
    <b className="kw-num" style={{ fontWeight: 600, textAlign: 'right', minWidth: 0, overflowWrap: 'anywhere' }}>{value}</b>
  </div>
);

// 日付入力の見た目。iOS Safari は日付入力を端末独自の見た目で描き、幅の指定を無視して固有の幅・高さになるため、
// 独自の見た目を外して幅を明示する。議事録の日時入力と同じ対処
const DATE_INPUT_STYLE: React.CSSProperties = {
  minWidth: 0, boxSizing: 'border-box', WebkitAppearance: 'none', appearance: 'none', textAlign: 'right', flex: '0 1 auto', marginLeft: 'auto',
};

// 選択式のボタン群（支出伺いフォームの「支払方法」と同じ見た目）
function SegmentedButtons<T extends string>({ options, value, onChange }: {
  options: { value: T; label: string }[];
  value: T;
  onChange: (v: T) => void;
}) {
  return (
    <div className="kw-seg">
      {options.map(opt => (
        <button key={opt.value} type="button" className={value === opt.value ? 'is-on' : ''} onClick={() => onChange(opt.value)} aria-pressed={value === opt.value}>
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
    <div className="kw-group">
      {INCOME_CATEGORY_OPTIONS.map(opt => (
        <div key={opt.value} className="kw-row" style={{ minHeight: 54 }}>
          <span style={{ width: 8, height: 8, borderRadius: '50%', backgroundColor: opt.color, flex: 'none' }} />
          <span className="kw-row-main"><b>{opt.summaryLabel}</b></span>
          <span className="kw-sub kw-num">{summary[opt.value].count}件</span>
          <b className="kw-num" style={{ width: 104, textAlign: 'right', flex: 'none' }}>{formatYen(summary[opt.value].amount)}</b>
        </div>
      ))}
      <div className="kw-row" style={{ minHeight: 54 }}>
        <span className="kw-row-main"><b>合計</b></span>
        <span className="kw-sub kw-num">{items.length}件</span>
        <b className="kw-num" style={{ width: 104, textAlign: 'right', flex: 'none', fontSize: 17 }}>{formatYen(total)}</b>
      </div>
    </div>
  );
}

// ===== 収入一覧 =====

type IncomeStatusFilter = 'all' | 'pending' | 'confirmed';

export function IncomeListView({ rootRef, incomes, loading, onBack, onAdd, onOpen }: {
  rootRef: React.Ref<HTMLDivElement>;
  organizationName: string;
  incomes: IncomeReport[];
  loading: boolean;
  onBack: () => void;
  onAdd?: () => void;
  onOpen: (report: IncomeReport) => void;
}) {
  const isPc = usePcLayout();
  const [filter, setFilter] = useState<IncomeStatusFilter>('all');
  const pending = incomes.filter(r => r.status === 'pending');
  const pendingCount = pending.length;
  const confirmedCount = incomes.length - pendingCount;
  const filtered = incomes.filter(r => filter === 'all' || r.status === filter);
  const filters: { value: IncomeStatusFilter; label: string; count: number }[] = [
    { value: 'all', label: 'すべて', count: incomes.length },
    { value: 'pending', label: '入金確認待ち', count: pendingCount },
    { value: 'confirmed', label: '入金確認済み', count: confirmedCount },
  ];
  // 入金確認済みの合計と区分別の内訳、確認待ちの件数・金額
  const confirmed = incomes.filter(r => r.status === 'confirmed');
  const confirmedTotal = confirmed.reduce((s, r) => s + (Number(r.total_amount) || 0), 0);
  const pendingTotal = pending.reduce((s, r) => s + (Number(r.total_amount) || 0), 0);
  const summary = summarizeIncomeItems(confirmed.flatMap(r => r.items));

  return (
    <div ref={rootRef} key="acc-incomeList" className="kw kw-enter" style={isPc ? pcWide(incRoot) : incRoot}>
      {isPc ? (
        <PcPageHead title="収入" backLabel="会計" onBack={onBack}>
          {onAdd && <button type="button" className="kw-btn is-primary" onClick={onAdd}><Plus />収入登録</button>}
        </PcPageHead>
      ) : (
      <header className="kw-top is-sub" style={incTop}>
        <button className="kw-icon-btn" aria-label="戻る" onClick={onBack}><ChevronLeft /></button>
        <h1>収入</h1>
        <span className="kw-top-space" />
      </header>
      )}
      <main className="kw-body" style={{ gap: 16 }}>
        {/* 入金確認済みの収入（区分別） */}
        {isPc ? (
          <div className="kw-card pc-accws-sum">
            <div><span>入金確認済みの収入</span><b className="is-big">{formatYen(confirmedTotal)}</b></div>
            {INCOME_CATEGORY_OPTIONS.map(opt => (
              <div key={opt.value}><span>{opt.summaryLabel}</span><b>{formatYen(summary[opt.value].amount)}</b></div>
            ))}
            <span style={{ flex: 1 }} />
            {pendingCount > 0 && (
              <span className="pc-accws-todo" style={{ alignItems: 'center' }}>
                <span className="kw-pill is-wait">入金確認待ち {pendingCount}件</span>
                <span className="kw-num">{formatYen(pendingTotal)}</span>
              </span>
            )}
          </div>
        ) : (
        <div className="kw-card" style={{ gap: 14 }}>
          <div>
            <span className="kw-sub">入金確認済みの収入</span>
            <div className="kw-amount">{formatYen(confirmedTotal)}</div>
          </div>
          <div style={{ display: 'flex', gap: 8, paddingTop: 14, borderTop: '1px solid var(--kw-line)' }}>
            {INCOME_CATEGORY_OPTIONS.map(opt => (
              <div key={opt.value} style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                <span className="kw-sub" style={{ fontWeight: 600 }}>{opt.summaryLabel}</span>
                <b className="kw-num" style={{ fontSize: 15 }}>{formatYen(summary[opt.value].amount)}</b>
              </div>
            ))}
          </div>
          {pendingCount > 0 && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="kw-pill is-wait">入金確認待ち {pendingCount}件</span>
              <span className="kw-sub kw-num">{formatYen(pendingTotal)}</span>
            </div>
          )}
          {onAdd && !isPc && <button className="kw-btn is-primary is-block" onClick={onAdd}><Plus />収入登録</button>}
        </div>
        )}

        <section className="kw-sec">
          <div className="kw-sec-h"><h2>収入報告一覧</h2></div>
          {incomes.length > 0 && (
            <div className="kw-chips is-white is-scroll" style={isPc ? undefined : { margin: '0 -16px', padding: '2px 16px' }}>
              {filters.map(f => (
                <button key={f.value} type="button" className={`kw-chip${filter === f.value ? ' is-on' : ''}`} aria-pressed={filter === f.value} onClick={() => setFilter(f.value)}>
                  {f.label}<span className="kw-num">{f.count}</span>
                </button>
              ))}
            </div>
          )}
          {loading && incomes.length === 0 ? (
            <div style={{ display: 'grid', placeItems: 'center', padding: 32, color: 'var(--kw-sub)' }}><Loader2 className="animate-spin" /></div>
          ) : isPc && filtered.length > 0 ? (
            <div className="kw-group kw-swap" key={filter}>
              <table className="pc-tbl is-dense">
                <thead>
                  <tr><th>件名</th><th>内容</th><th>区分</th><th>記入日</th><th>記入者</th><th>状態</th><th className="is-num">金額</th></tr>
                </thead>
                <tbody>
                  {filtered.map(report => {
                    const categories = INCOME_CATEGORY_OPTIONS.filter(opt => report.items.some(it => it.category === opt.value));
                    return (
                      <tr key={report.id} role="button" tabIndex={0} onClick={() => onOpen(report)} onKeyDown={(e) => { if (e.key === 'Enter') onOpen(report); }}>
                        <td><b className="kw-ellip" style={{ display: 'block', maxWidth: 260 }}>{report.title || '収入報告'}</b></td>
                        <td className="is-grow"><span className="kw-ellip" style={{ display: 'block' }}>{itemsHeadline(report.items)}</span></td>
                        <td><span style={{ display: 'flex', gap: 6 }}>{categories.map(opt => <IncomeCategoryChip key={opt.value} category={opt.value} />)}</span></td>
                        <td className="is-nowrap">{formatDateJa(report.report_date)}</td>
                        <td className="is-nowrap">{report.created_by_name || '—'}</td>
                        <td><IncomeStatusBadge status={report.status} /></td>
                        <td className="is-num"><b>{formatYen(report.total_amount)}</b></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="kw-group kw-swap" key={filter}>
              {filtered.length === 0 ? (
                <div className="kw-row"><span className="kw-row-main"><span>{incomes.length === 0 ? '収入の登録はありません' : '該当する収入報告はありません'}</span></span></div>
              ) : filtered.map(report => {
                const categories = INCOME_CATEGORY_OPTIONS.filter(opt => report.items.some(it => it.category === opt.value));
                return (
                  <button key={report.id} type="button" className="kw-row" style={{ width: '100%', textAlign: 'left', alignItems: 'flex-start', paddingTop: 14, paddingBottom: 14 }} onClick={() => onOpen(report)}>
                    <span className="kw-row-main" style={{ gap: 3 }}>
                      <b style={{ overflowWrap: 'anywhere' }}>{report.title || '収入報告'}</b>
                      <span className="kw-ellip">{itemsHeadline(report.items)}</span>
                      <span>{formatDateJa(report.report_date)} ・ {report.created_by_name || '—'}</span>
                      {categories.length > 0 && (
                        <span style={{ marginTop: 3, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {categories.map(opt => <IncomeCategoryChip key={opt.value} category={opt.value} />)}
                        </span>
                      )}
                    </span>
                    <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4, flex: 'none' }}>
                      <b className="kw-num">{formatYen(report.total_amount)}</b>
                      <IncomeStatusBadge status={report.status} />
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </section>
      </main>
    </div>
  );
}

// ===== 収入登録 / 収入報告の編集 =====

export function IncomeFormView({ form, onChange, editTarget, creatorName, submitting, onBack, onSubmit }: {
  form: IncomeFormState;
  onChange: (next: IncomeFormState) => void;
  editTarget: IncomeReport | null;     // 編集中の収入報告（登録時は null）
  creatorName: string;                 // 記入者（登録時は自分、編集時は元の記入者）
  submitting: boolean;
  onBack: () => void;
  onSubmit: () => void;
}) {
  const isPc = usePcLayout();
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

  return (
    <div key={editTarget ? 'acc-editIncome' : 'acc-addIncome'} className={`kw kw-enter${isPc ? ' pc-acc-form is-split' : ''}`} style={isPc ? pcWide(incRoot) : incRoot}>
      {isPc ? <PcPageHead title={editTarget ? '収入報告の編集' : '収入登録'} backLabel="キャンセル" onBack={onBack} /> : (
      <header className="kw-top is-sub" style={incTop}>
        <button className="kw-icon-btn" aria-label="閉じる" onClick={onBack}><X /></button>
        <h1>{editTarget ? '収入報告の編集' : '収入登録'}</h1>
        <span className="kw-top-space" />
      </header>
      )}
      <main className="kw-body" style={{ gap: 16 }}>
        {editTarget?.status === 'confirmed' && (
          <div className="kw-note">保存すると入金確認待ちに戻ります</div>
        )}

        <div className="kw-form">
          <div className="kw-form-row">
            <input type="text" aria-label="タイトル" value={form.title} onChange={(e) => setField('title', e.target.value)} placeholder="タイトル" maxLength={100} style={{ textAlign: 'left', fontWeight: 600 }} />
          </div>
          <div className="kw-form-row">
            <label>記入日</label>
            <input type="date" aria-label="記入日" value={form.reportDate} onChange={(e) => setField('reportDate', e.target.value)} style={DATE_INPUT_STYLE} />
          </div>
          <div className="kw-form-row">
            <label>記入者</label>
            <span className="kw-ellip" style={{ flex: 1, textAlign: 'right', color: 'var(--kw-sub)' }}>{creatorName || '—'}</span>
          </div>
        </div>

        {/* １．収入明細 */}
        <section className="kw-sec">
          <div className="kw-sec-h">
            <h2>収入明細</h2>
            <button type="button" className="kw-btn is-text" style={{ margin: '-8px -4px -8px 0' }} onClick={addItem}><Plus />明細を追加</button>
          </div>
          {form.items.map((item, index) => {
            const opt = categoryOption(item.category);
            return (
              <div key={index} className="kw-form">
                <div className="kw-form-row" style={{ paddingRight: 6 }}>
                  <input type="text" aria-label="内容・入金元" value={item.source} onChange={(e) => updateItem(index, { source: e.target.value })} placeholder={opt.placeholder} maxLength={100} style={{ textAlign: 'left', fontWeight: 600 }} />
                  <button type="button" className="kw-icon-btn is-bare" aria-label={`明細${index + 1}を削除`} onClick={() => removeItem(index)} disabled={form.items.length <= 1}>
                    <Trash2 />
                  </button>
                </div>
                <div className="kw-form-row">
                  <label>入金日</label>
                  <input type="date" aria-label="入金日" value={item.date} onChange={(e) => updateItem(index, { date: e.target.value })} style={DATE_INPUT_STYLE} />
                </div>
                <div className="kw-form-row">
                  <label>金額</label>
                  <input type="number" inputMode="numeric" aria-label="金額（円）" value={item.amount} onChange={(e) => updateItem(index, { amount: e.target.value })} placeholder="0" min="1" step="1" />
                </div>
                <div style={{ padding: '12px 18px', display: 'flex', flexDirection: 'column', gap: 8, borderTop: '1px solid var(--kw-line)' }}>
                  <span style={{ fontSize: 14, fontWeight: 600 }}>区分</span>
                  <SegmentedButtons
                    options={INCOME_CATEGORY_OPTIONS.map(o => ({ value: o.value, label: o.label }))}
                    value={item.category}
                    onChange={(v) => updateItem(index, { category: v })}
                  />
                </div>
                <div style={{ padding: '12px 18px', display: 'flex', flexDirection: 'column', gap: 8, borderTop: '1px solid var(--kw-line)' }}>
                  <span style={{ fontSize: 14, fontWeight: 600 }}>入金方法</span>
                  <SegmentedButtons options={INCOME_METHOD_OPTIONS} value={item.method} onChange={(v) => updateItem(index, { method: v })} />
                </div>
                <div className="kw-form-row" style={{ borderTop: '1px solid var(--kw-line)' }}>
                  <label>備考</label>
                  {/* 様式の注意書き: 振込による入金は振込日・振込名義を備考欄に記入する */}
                  <input type="text" aria-label="備考" value={item.note} onChange={(e) => updateItem(index, { note: e.target.value })} placeholder={item.method === 'transfer' ? '振込日・振込名義' : '任意'} maxLength={100} />
                </div>
              </div>
            );
          })}
          <div className="kw-card" style={{ gap: 8, padding: '16px 18px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
              <span className="kw-sub">合計</span>
              <b className="kw-num" style={{ fontSize: 22 }}>{formatYen(total)}</b>
            </div>
            {/* ２．区分別集計（入力中の内訳） */}
            {countedItems.length > 0 && INCOME_CATEGORY_OPTIONS.filter(o => summary[o.value].count > 0).map(o => (
              <div key={o.value} className="kw-sub kw-num" style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                <span>{o.summaryLabel} {summary[o.value].count}件</span>
                <span>{formatYen(summary[o.value].amount)}</span>
              </div>
            ))}
          </div>
        </section>

        {/* ３．特記事項 */}
        <div className="kw-field">
          <div className="kw-label">特記事項</div>
          <textarea className="kw-input" value={form.remarks} onChange={(e) => setField('remarks', e.target.value)} rows={3} maxLength={1000} placeholder="任意" style={{ background: 'var(--kw-surface)', resize: 'none', height: 'auto', padding: '14px 16px', lineHeight: 1.7 }} />
        </div>
      </main>
      <div className="kw-actionbar" style={incBar}>
        <button className="kw-btn is-primary" onClick={onSubmit} disabled={submitting}>
          {editTarget ? (submitting ? '保存中...' : '保存する') : (submitting ? '登録中...' : '収入を登録')}
        </button>
      </div>
    </div>
  );
}

// ===== 会計設定: 協賛金領収書の番号 =====

// 年度の分からない（サーバーが年度に未対応の）ときだけ使う、暦の上の年度（4 月始まり）
const fiscalYearOfDate = (s: string) => {
  const { y, m } = splitDate(s);
  return m < 4 ? y - 1 : y;
};

// 次に発行する番号の確認と変更（会計設定モーダル内。会計担当・管理者）。
// 番号の年度は団体の今の年度（領収書はその収入報告の年度で採番される。年度を始めるまでは前の年度のまま）
export function ReceiptNumberSettings({ apiBase, fiscalYear: orgFiscalYear }: { apiBase: string; fiscalYear?: number | null }) {
  const fiscalYear = orgFiscalYear ?? fiscalYearOfDate(todayString());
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
    <div className="kw-field">
      <div className="kw-label">協賛金領収書の次の番号</div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <div className="kw-input" style={{ flex: 1, minWidth: 0, gap: 4, justifyContent: 'flex-start' }}>
          <span className="kw-num" style={{ color: 'var(--kw-sub)', flex: 'none' }}>{fiscalYear}-</span>
          <input
            type="number"
            inputMode="numeric"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            style={{ flex: 1, minWidth: 0, border: 0, outline: 0, background: 'none', font: 'inherit', fontSize: 16, color: 'inherit' }}
            min="1"
            aria-label="次に発行する領収書番号"
          />
        </div>
        <button type="button" className="kw-btn is-tonal" style={{ flex: 'none' }} onClick={save} disabled={saving || !info || input === String(info.nextSeq)}>
          {saving && <Loader2 className="animate-spin" />}
          変更
        </button>
      </div>
      {info?.lastNumber && <span className="kw-sub kw-num" style={{ padding: '0 4px' }}>最後に発行した番号 {info.lastNumber}</span>}
    </div>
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
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingTop: 12, borderTop: '1px solid var(--kw-line)' }}>
      {active && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span className="kw-pill is-ok">領収書 {active.receipt_number}</span>
          <span style={{ flex: 1 }} />
          {canVoid && (
            <button className="kw-btn is-text is-sub" onClick={() => onVoid(active)} disabled={busy}>取り消す</button>
          )}
          <button className="kw-btn is-text" onClick={() => onDownload(active)}><Download />PDF</button>
        </div>
      )}
      {canShowIssue && !open && (
        <button className="kw-btn is-tonal is-sm" onClick={() => setOpen(true)}><Receipt />領収書を発行</button>
      )}
      {canShowIssue && open && (
        <div className="kw-swap" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="kw-field">
            <div className="kw-label">宛名</div>
            <input type="text" className="kw-input" aria-label="宛名" value={recipient} onChange={(e) => setRecipient(e.target.value)} maxLength={60} />
          </div>
          <div className="kw-field">
            <div className="kw-label">敬称</div>
            <SegmentedButtons options={RECEIPT_HONORIFIC_OPTIONS} value={honorific} onChange={setHonorific} />
          </div>
          <div className="kw-field">
            <div className="kw-label">発行日</div>
            <input type="date" className="kw-input" aria-label="発行日" value={issuedDate} onChange={(e) => setIssuedDate(e.target.value)} style={{ ...DATE_INPUT_STYLE, textAlign: 'left', flex: undefined, marginLeft: undefined }} />
          </div>
          <div style={{ display: 'flex', gap: 10 }}>
            <button className="kw-btn is-secondary is-sm" style={{ flex: 1 }} onClick={() => setOpen(false)} disabled={busy}>キャンセル</button>
            <button className="kw-btn is-tonal is-sm" style={{ flex: 1 }} onClick={submit} disabled={busy || !recipient.trim() || !issuedDate}><Download />PDFで発行</button>
          </div>
        </div>
      )}
      {voided.map(v => (
        <span key={v.id} className="kw-sub">取消済み {v.receipt_number}（{v.recipient} {v.honorific}）</span>
      ))}
    </div>
  );
}

// ===== 収入報告の詳細 =====

export function IncomeDetailView({ rootRef, report, canManage, canEdit, canDelete: canDeleteProp, busy, onBack, onConfirm, onUnconfirm, onEdit, onDelete, receiptsEnabled, canIssueReceipt, onIssueReceipt, onDownloadReceipt, onVoidReceipt }: {
  rootRef: React.Ref<HTMLDivElement>;
  report: IncomeReport;
  canManage: boolean;  // 入金確認・確認の取り消し・領収書の取り消し（会計担当・管理者）
  canEdit: boolean;    // 編集・削除（会計担当・管理者 / 入金確認前の登録者本人）
  canDelete?: boolean; // 削除だけ別に決めるとき（過去の年度: 編集は不可、入金確認待ちの削除だけ可）。省略時は canEdit
  busy: boolean;
  onBack: () => void;
  onConfirm: () => void;
  onUnconfirm: () => void;
  onEdit: () => void;
  onDelete: () => void;
  receiptsEnabled: boolean;   // 協賛金領収書を使う団体か（様式が藤龍祭のもの）
  canIssueReceipt: boolean;   // 領収書の発行（会計担当・管理者 / 登録者本人）
  onIssueReceipt: (input: ReceiptIssueInput) => Promise<boolean>;
  onDownloadReceipt: (receipt: IncomeReceipt) => void;
  onVoidReceipt: (receipt: IncomeReceipt) => void;
}) {
  const isPc = usePcLayout();
  const receipts = report.receipts || [];
  const hasSponsorship = report.items.some(it => it.category === 'sponsorship');
  // 編集で明細が消えた領収書（控えは残る）
  const orphanReceipts = receipts.filter(r => !r.voided_at && !report.items.some(it => it.id && it.id === r.item_id));

  const [menu, setMenu] = useState(false);
  const menuModal = useAnimatedModal(menu, () => setMenu(false));
  const canUnconfirm = canManage && report.status === 'confirmed';
  const canDelete = canDeleteProp ?? canEdit;
  const hasMenu = canUnconfirm || canEdit || canDelete;
  const closeMenuThen = (fn: () => void) => { setMenu(false); fn(); };
  const menuRow: React.CSSProperties = { width: '100%', textAlign: 'left' };

  return (
    <div ref={rootRef} key="acc-incomeDetail" className={`kw kw-enter${isPc ? ' pc-acc-form pc-acc-detail' : ''}`} style={isPc ? pcWide(incRoot) : incRoot}>
      {isPc ? (
        <PcPageHead title="収入報告" backLabel="収入" onBack={onBack}>
          {hasMenu && (
            <PcMenuButton
              label="メニュー"
              className="kw-btn is-secondary"
              style={{ background: 'var(--kw-surface)' }}
              disabled={busy}
              items={[
                ...(canUnconfirm ? [{ label: '入金確認を取り消す', icon: <RotateCcw style={{ width: 20, height: 20, flex: 'none' }} />, onSelect: onUnconfirm }] : []),
                ...(canEdit ? [{ label: '編集', icon: <Pencil style={{ width: 20, height: 20, flex: 'none' }} />, onSelect: onEdit }] : []),
                ...(canDelete ? [{ label: '削除', icon: <Trash2 style={{ width: 20, height: 20, flex: 'none' }} />, danger: true, onSelect: onDelete }] : []),
              ]}
            />
          )}
        </PcPageHead>
      ) : (
      <header className="kw-top is-sub" style={incTop}>
        <button className="kw-icon-btn" aria-label="戻る" onClick={onBack}><ChevronLeft /></button>
        <h1>収入報告</h1>
        {hasMenu ? (
          <button className="kw-icon-btn" aria-label="操作" onClick={() => setMenu(true)} disabled={busy}><MoreHorizontal /></button>
        ) : <span className="kw-top-space" />}
      </header>
      )}
      <main className="kw-body" style={{ gap: 16 }}>
        <div className="kw-card" style={{ gap: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <IncomeStatusBadge status={report.status} />
            {busy && <Loader2 className="animate-spin" style={{ width: 16, height: 16, color: 'var(--kw-sub)' }} />}
          </div>
          <h2 style={{ fontSize: 20, fontWeight: 700, lineHeight: 1.4, overflowWrap: 'anywhere' }}>{report.title || '収入報告'}</h2>
          <div className="kw-amount">{formatYen(report.total_amount)}</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingTop: 14, borderTop: '1px solid var(--kw-line)' }}>
            {incKv('記入日', formatDateJa(report.report_date))}
            {incKv('記入者', report.created_by_name || '—')}
            {incKv('入金確認者', report.confirmed_by_name || '—')}
            {report.confirmed_at && incKv('確認日', formatDateJa(toDateInputValue(new Date(report.confirmed_at))))}
          </div>
        </div>

        {/* １．収入明細 */}
        <section className="kw-sec">
          <div className="kw-sec-h"><h2>収入明細</h2></div>
          {report.items.map((item, i) => (
            <div key={i} className="kw-card" style={{ gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
                <b style={{ fontSize: 16, minWidth: 0, overflowWrap: 'anywhere' }}>{item.source}</b>
                <b className="kw-num" style={{ fontSize: 16, flex: 'none' }}>{formatYen(item.amount)}</b>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <IncomeCategoryChip category={item.category} />
                <span className="kw-sub">入金日 {formatMonthDay(item.date)} ・ {methodLabel(item.method)}</span>
              </div>
              {item.note && <span className="kw-sub" style={{ overflowWrap: 'anywhere' }}>備考 {item.note}</span>}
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
          {orphanReceipts.length > 0 && (
            <div className="kw-group">
              {orphanReceipts.map(r => (
                <div key={r.id} className="kw-row">
                  <span className="kw-row-main">
                    <b>領収書 {r.receipt_number}</b>
                    <span style={{ overflowWrap: 'anywhere' }}>{r.recipient} {r.honorific} ・ {formatYen(r.amount)} ・ 明細は削除済み</span>
                  </span>
                  <button className="kw-btn is-text" onClick={() => onDownloadReceipt(r)}><Download />PDF</button>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* ２．区分別集計 */}
        <section className="kw-sec">
          <div className="kw-sec-h"><h2>区分別集計</h2></div>
          <IncomeCategorySummaryTable items={report.items} />
        </section>

        {/* ３．特記事項 */}
        <section className="kw-sec">
          <div className="kw-sec-h"><h2>特記事項</h2></div>
          <div className="kw-card">
            <p style={{ fontSize: 15, lineHeight: 1.8, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{report.remarks || 'なし'}</p>
          </div>
        </section>

        {!canManage && report.status === 'pending' && (
          <div className="kw-note"><Clock />会計担当の入金確認待ちです</div>
        )}
      </main>

      {/* 会計担当・管理者の入金確認 */}
      {canManage && report.status === 'pending' && (
        <div className="kw-actionbar" style={incBar}>
          <button className="kw-btn is-primary" onClick={onConfirm} disabled={busy}><CheckCircle2 />入金を確認する</button>
        </div>
      )}

      {/* 「…」の操作: 入金確認の取り消し・編集・削除 */}
      {menuModal.render && createPortal(
        <div className={`kw${menuModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={menuModal.requestClose} />
          <div className="kw-sheet" style={{ gap: 16, paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <div className="kw-group" style={{ background: 'var(--kw-soft)' }}>
              {canUnconfirm && (
                <button type="button" className="kw-row" style={menuRow} onClick={() => closeMenuThen(onUnconfirm)}>
                  <RotateCcw style={{ width: 20, height: 20, flex: 'none' }} /><span className="kw-row-main"><b>入金確認を取り消す</b></span>
                </button>
              )}
              {canEdit && (
                <button type="button" className="kw-row" style={menuRow} onClick={() => closeMenuThen(onEdit)}>
                  <Pencil style={{ width: 20, height: 20, flex: 'none' }} /><span className="kw-row-main"><b>編集</b></span>
                </button>
              )}
              {canDelete && (
                <button type="button" className="kw-row" style={{ ...menuRow, color: 'var(--kw-ng)' }} onClick={() => closeMenuThen(onDelete)}>
                  <Trash2 style={{ width: 20, height: 20, flex: 'none' }} /><span className="kw-row-main"><b>削除</b></span>
                </button>
              )}
            </div>
          </div>
        </div>
      , document.body)}
    </div>
  );
}
