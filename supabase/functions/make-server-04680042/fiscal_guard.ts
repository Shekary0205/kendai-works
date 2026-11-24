// =====================================================
// 年度の判定 (純粋関数のみ。Deno / DB に依存しない)
// =====================================================
// index.ts の FISCAL_GUARD と各ハンドラーから使う。vitest (src/utils/fiscalGuard.test.ts) で単体テストする。
//
// 過去の年度の記録は原則として変更できない。ただし年度の切り替えをまたいで「途中のまま」残ったものは、
// 最後まで進められるようにする（団体代表の決定）:
//   予算項目 (budget_items)
//     - 承認待ち (pending)             → 承認 / 却下
//     - 却下済み (rejected)            → 削除申請 (後始末)
//     - 削除申請中 (delete_requested)  → 削除承認 / 削除却下
//     - 承認済み (approved) の削除申請・内容の変更は不可 (確定済み)
//   収入報告 (income_reports)
//     - 入金確認待ち (pending)         → 入金確認 / 削除 (後始末)
//     - 入金確認済み (confirmed)       → 入金確認の取り消し / 協賛金領収書の発行
//     - 内容の編集 (PUT) は状態によらず不可。入金確認済みの削除も不可
//     - 協賛金領収書の取り消しは /accounting/:org/receipts/:id/void で、もともと年度の対象外
//   案件・議事録・予定・ボードの投稿は、これまでどおり過去の年度ではすべて不可。
// 新規登録 (POST /budget-items, POST /incomes など) は ID を含まないので、ここでは扱わない
// (登録時のトリガーが今の年度を付けるため、過去の年度へは登録しようがない)。

export type FiscalGuardTable =
  | 'budget_items'
  | 'income_reports'
  | 'projects'
  | 'meeting_minutes'
  | 'events'
  | 'board_posts';

export type FiscalGuardTarget = {
  table: FiscalGuardTable;
  // 対象の行の ID (URL の中の位置で取り出したもの。UUID かどうかは呼び出し側で確かめる)
  id: string;
  // ID の後ろの 1 段目 (approve, confirm, receipts など)。無ければ null
  action: string | null;
  // 過去の年度でも状態しだいで許す操作がある表か (status 列を読む必要があるか)
  statusAware: boolean;
};

const TARGETS: Array<{ pattern: RegExp; table: FiscalGuardTable; statusAware: boolean }> = [
  { pattern: /\/accounting\/[^/]+\/budget-items\/([^/]+)(?:\/([^/]+))?/, table: 'budget_items', statusAware: true },
  { pattern: /\/accounting\/[^/]+\/incomes\/([^/]+)(?:\/([^/]+))?/, table: 'income_reports', statusAware: true },
  { pattern: /\/projects\/[^/]+\/([^/]+)(?:\/([^/]+))?/, table: 'projects', statusAware: false },
  { pattern: /\/meeting-minutes\/[^/]+\/([^/]+)(?:\/([^/]+))?/, table: 'meeting_minutes', statusAware: false },
  // migration 045: 予定 (出席・参加希望・関連議事録を含む) とボードの投稿 (ピン留め・リアクションを含む)
  { pattern: /\/events\/[^/]+\/([^/]+)(?:\/([^/]+))?/, table: 'events', statusAware: false },
  { pattern: /\/board\/[^/]+\/([^/]+)(?:\/([^/]+))?/, table: 'board_posts', statusAware: false },
];

// 要求のパスから、年度を確かめる対象を取り出す。対象外なら null。
// 読み取り (GET/HEAD/OPTIONS) は対象外。
export function matchFiscalGuardTarget(method: string, path: string): FiscalGuardTarget | null {
  const m = String(method || '').toUpperCase();
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return null;
  for (const target of TARGETS) {
    const match = path.match(target.pattern);
    if (!match) continue;
    return { table: target.table, id: match[1], action: match[2] ?? null, statusAware: target.statusAware };
  }
  return null;
}

// 過去の年度の行に対して、この操作を許すか。
//   status: 対象の行の今の状態 (statusAware でない表では使わない)
export function isPastYearOperationAllowed(
  table: FiscalGuardTable,
  method: string,
  action: string | null,
  status: string | null | undefined,
): boolean {
  const m = String(method || '').toUpperCase();
  const s = status ?? '';
  if (table === 'budget_items') {
    if (m !== 'POST') return false;
    switch (action) {
      case 'approve':
      case 'reject':
        return s === 'pending';
      case 'request-delete':
        return s === 'rejected';
      case 'approve-delete':
      case 'reject-delete':
        return s === 'delete_requested';
      default:
        return false;
    }
  }
  if (table === 'income_reports') {
    if (m === 'DELETE' && action === null) return s === 'pending';
    if (m !== 'POST') return false;
    switch (action) {
      case 'confirm':
        return s === 'pending';
      case 'unconfirm':
        return s === 'confirmed';
      case 'receipts':
        return s === 'confirmed';
      default:
        return false;
    }
  }
  return false;
}

// 行の年度が今の年度より前か。年度が入っていない行 (移行前) は過去扱いにしない。
export function isPastFiscalYear(rowYear: unknown, currentYear: number): boolean {
  if (rowYear === null || rowYear === undefined || rowYear === '') return false;
  const y = Number(rowYear);
  if (!Number.isInteger(y)) return false;
  return y < currentYear;
}

// 支出伺いの予算項目を付け替えてよいか (付け替え先が元の予算項目と同じ年度か)。
// どちらかの年度が分からない (移行前の行) 場合は、これまでどおり許す。
export function isSameFiscalYearForBudgetMove(originalYear: unknown, nextYear: unknown): boolean {
  const known = (v: unknown) => v !== null && v !== undefined && v !== '' && Number.isInteger(Number(v));
  if (!known(originalYear) || !known(nextYear)) return true;
  return Number(originalYear) === Number(nextYear);
}

// 協賛金領収書の番号に使う年度。収入報告自身の年度 (団体の年度) を使い、
// 年度が入っていない古い行だけ発行日の暦の年度 (4 月始まり) にする。
export function receiptFiscalYear(incomeFiscalYear: unknown, issuedDate: string): number {
  const y = Number(incomeFiscalYear);
  if (incomeFiscalYear !== null && incomeFiscalYear !== undefined && incomeFiscalYear !== '' && Number.isInteger(y)) {
    return y;
  }
  const [yy, mm] = String(issuedDate).split('-').map(Number);
  return mm < 4 ? yy - 1 : yy;
}
