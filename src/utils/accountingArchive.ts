/**
 * 会計の控え（全年度）を 1 つの Excel にまとめて書き出す。
 *
 * 団体を削除する前の控え用。会計画面は選んだ年度しか出さないので、過去の年度の控えを取り忘れないよう、
 * 団体が始めたすべての年度について 予算項目・支出伺い・収入（明細と協賛金領収書）を年度ごとのシートに並べる。
 * 取得先は会計画面と同じ一覧 API（?fiscalYear=年度）。Excel は会計画面と同じ ExcelJS（動的インポート）で作る。
 * 支出伺い票・決算報告書などの様式どおりの Excel や、領収書の画像はここには含まない（会計画面の各詳細から保存する）。
 */
import { projectId } from './supabase/info';
import { authedFetch } from './authedFetch';
import { INCOME_CATEGORY_OPTIONS, methodLabel } from '../components/AccountingIncome';

const apiRoot = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;

const BUDGET_STATUS: Record<string, string> = {
  pending: '承認待ち',
  approved: '承認済み',
  rejected: '却下',
  delete_requested: '削除申請中',
};
const EXPENSE_STATUS: Record<string, string> = {
  pending: '承認待ち',
  approved: '承認済み',
  rejected: '却下',
  delete_requested: '削除申請中',
  settlement_pending: '決算待ち',
  settlement_review: '決算承認待ち',
  settled: '決算済み',
};
const PAYMENT_METHOD: Record<string, string> = { cash: '現金引き出し', transfer: '振込', remittance: '送金' };
const INCOME_STATUS: Record<string, string> = { pending: '入金確認待ち', confirmed: '入金確認済み' };

const categoryLabel = (c: string) => INCOME_CATEGORY_OPTIONS.find(o => o.value === c)?.label || c;
const dateOnly = (v: unknown) => (typeof v === 'string' && v ? v.slice(0, 10) : '');
const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v) || 0);

// 支出伺いの内訳（JSON の配列。旧データは文字列のまま）を 1 つのセルに入る文字にする
export function describeExpenseItems(items: unknown): string {
  if (typeof items !== 'string' || !items) return '';
  try {
    const parsed = JSON.parse(items);
    if (Array.isArray(parsed)) {
      return parsed.map((it: any) => {
        const name = String(it?.name ?? '');
        const qty = Number(it?.quantity) || 0;
        const amount = Number(it?.amount) || 0;
        return `${name}${qty > 1 ? ` ×${qty}` : ''} ¥${amount.toLocaleString()}`;
      }).join('\n');
    }
  } catch {
    // 旧データ（テキスト形式）
  }
  return items;
}

async function getJson(url: string): Promise<any> {
  const res = await authedFetch(url);
  const result = await res.json().catch(() => null);
  if (!res.ok || !result) throw new Error(result?.error || `HTTP ${res.status}`);
  return result;
}

export interface AccountingArchiveProgress {
  done: number;
  total: number;
}

/** 団体のすべての年度の会計を 1 つの Excel にしてダウンロードする。書き出した年度の一覧を返す */
export async function downloadAccountingArchive(
  organizationId: string,
  organizationName: string,
  onProgress?: (p: AccountingArchiveProgress) => void,
): Promise<number[]> {
  // 年度の一覧（サーバーが年度に未対応なら、年度を付けずに今の分だけ）
  let years: Array<number | null>;
  try {
    const fy = await getJson(`${apiRoot}/organizations/${organizationId}/fiscal-years`);
    const list = Array.isArray(fy?.years) ? fy.years.map((y: any) => Number(y.year)).filter((y: number) => Number.isInteger(y)) : [];
    years = list.length > 0 ? [...list].sort((a, b) => a - b) : [null];
  } catch {
    years = [null];
  }

  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  wb.creator = 'KENDAI WORKS';
  wb.created = new Date();

  const base = `${apiRoot}/accounting/${organizationId}`;
  const q = (y: number | null) => (y === null ? '' : `?fiscalYear=${y}`);
  const written: number[] = [];
  let done = 0;
  onProgress?.({ done, total: years.length });

  const addSheet = (name: string, columns: Array<{ header: string; key: string; width: number; money?: boolean; wrap?: boolean }>, rows: any[]) => {
    const ws = wb.addWorksheet(name.slice(0, 31));
    ws.columns = columns.map(c => ({ header: c.header, key: c.key, width: c.width }));
    ws.getRow(1).font = { bold: true };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    rows.forEach(r => ws.addRow(r));
    columns.forEach((c, i) => {
      const col = ws.getColumn(i + 1);
      if (c.money) col.numFmt = '#,##0';
      if (c.wrap) col.alignment = { wrapText: true, vertical: 'top' };
    });
    return ws;
  };

  for (const year of years) {
    const label = year === null ? '今の年度' : `${year}年度`;
    const [budget, expenses, incomes] = await Promise.all([
      getJson(`${base}/budget-items${q(year)}`),
      getJson(`${base}/expenses${q(year)}`),
      getJson(`${base}/incomes${q(year)}`),
    ]);

    const budgetItems: any[] = Array.isArray(budget?.items) ? budget.items : [];
    addSheet(`${label} 予算項目`, [
      { header: '予算項目', key: 'name', width: 28 },
      { header: '状態', key: 'status', width: 12 },
      { header: '予算額', key: 'budget', width: 14, money: true },
      { header: '支出済', key: 'spent', width: 14, money: true },
      { header: '残高', key: 'remaining', width: 14, money: true },
      { header: '説明', key: 'description', width: 36, wrap: true },
      { header: '登録者', key: 'createdBy', width: 14 },
      { header: '承認者', key: 'approvedBy', width: 14 },
      { header: '承認日', key: 'approvedAt', width: 12 },
    ], budgetItems.map(b => ({
      name: b.name || '',
      status: BUDGET_STATUS[b.status] || b.status || '',
      budget: num(b.budget_amount),
      spent: b.status === 'approved' ? num(b.spent_amount) : null,
      remaining: b.status === 'approved' ? num(b.remaining) : null,
      description: b.description || '',
      createdBy: b.created_by_name || '',
      approvedBy: b.approved_by_name || '',
      approvedAt: dateOnly(b.approved_at),
    })));

    const expenseRows: any[] = Array.isArray(expenses?.expenses) ? expenses.expenses : [];
    addSheet(`${label} 支出伺い`, [
      { header: '番号', key: 'no', width: 8 },
      { header: '登録日', key: 'createdAt', width: 12 },
      { header: '名目', key: 'title', width: 28, wrap: true },
      { header: '予算項目', key: 'budget', width: 20 },
      { header: '状態', key: 'status', width: 12 },
      { header: '申請額', key: 'amount', width: 14, money: true },
      { header: '決算額', key: 'settled', width: 14, money: true },
      { header: 'お釣り', key: 'change', width: 12, money: true },
      { header: '支払方法', key: 'method', width: 12 },
      { header: 'カテゴリ', key: 'category', width: 14 },
      { header: '内訳', key: 'items', width: 40, wrap: true },
      { header: '申請者', key: 'createdBy', width: 14 },
      { header: '承認者', key: 'approvedBy', width: 14 },
      { header: '決算者', key: 'settledBy', width: 14 },
      { header: '決算日', key: 'settledAt', width: 12 },
    ], expenseRows.map(e => ({
      no: typeof e.request_number === 'number' ? e.request_number : null,
      createdAt: dateOnly(e.created_at),
      title: e.title || '',
      budget: e.budget_item_name || '',
      status: EXPENSE_STATUS[e.status] || e.status || '',
      amount: num(e.amount),
      settled: num(e.settled_amount),
      change: e.status === 'settled' ? num(e.change_amount) : null,
      method: PAYMENT_METHOD[e.payment_method] || '',
      category: e.category_name || '',
      items: describeExpenseItems(e.items),
      createdBy: e.created_by_name || '',
      approvedBy: e.approved_by_name || '',
      settledBy: e.settled_by_name || '',
      settledAt: dateOnly(e.settled_at),
    })));

    // 収入は明細 1 行ずつ（収入報告の情報と、その明細から発行した協賛金領収書の番号を並べる）
    const incomeReports: any[] = Array.isArray(incomes?.incomes) ? incomes.incomes : [];
    const incomeLines: any[] = [];
    for (const r of incomeReports) {
      const receipts: any[] = Array.isArray(r.receipts) ? r.receipts : [];
      const items: any[] = Array.isArray(r.items) && r.items.length > 0 ? r.items : [null];
      for (const it of items) {
        const itemReceipts = it ? receipts.filter(rc => rc.item_id === it.id) : [];
        incomeLines.push({
          reportDate: dateOnly(r.report_date),
          title: r.title || '',
          status: INCOME_STATUS[r.status] || r.status || '',
          date: it ? dateOnly(it.date) : '',
          category: it ? categoryLabel(it.category) : '',
          source: it ? (it.source || '') : '',
          method: it ? methodLabel(it.method) : '',
          amount: it ? num(it.amount) : null,
          note: it ? (it.note || '') : '',
          receipts: itemReceipts
            .map(rc => `${rc.receipt_number} ${rc.recipient || ''}${rc.honorific || ''}${rc.voided_at ? '（取り消し）' : ''}`)
            .join('\n'),
          createdBy: r.created_by_name || '',
          confirmedBy: r.confirmed_by_name || '',
          remarks: r.remarks || '',
        });
      }
    }
    addSheet(`${label} 収入`, [
      { header: '記入日', key: 'reportDate', width: 12 },
      { header: 'タイトル', key: 'title', width: 24, wrap: true },
      { header: '状態', key: 'status', width: 14 },
      { header: '入金日', key: 'date', width: 12 },
      { header: '区分', key: 'category', width: 12 },
      { header: '内容・入金元', key: 'source', width: 28, wrap: true },
      { header: '入金方法', key: 'method', width: 12 },
      { header: '金額', key: 'amount', width: 14, money: true },
      { header: '備考', key: 'note', width: 24, wrap: true },
      { header: '協賛金領収書', key: 'receipts', width: 28, wrap: true },
      { header: '記入者', key: 'createdBy', width: 14 },
      { header: '入金確認者', key: 'confirmedBy', width: 14 },
      { header: '特記事項', key: 'remarks', width: 30, wrap: true },
    ], incomeLines);

    if (year !== null) written.push(year);
    done += 1;
    onProgress?.({ done, total: years.length });
  }

  const buffer = await wb.xlsx.writeBuffer();
  const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const range = written.length > 0 ? `_${written[0]}-${written[written.length - 1]}年度` : '';
  a.href = url;
  a.download = `${organizationName}_会計の控え${range}_${stamp}.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return written;
}
