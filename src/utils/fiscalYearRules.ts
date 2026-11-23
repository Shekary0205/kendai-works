// 年度の判定（過去の年度で許す操作など）。Edge Function と同じ関数を使い、画面とサーバーの線引きをそろえる。
// 実体は supabase/functions/make-server-04680042/fiscal_guard.ts（Deno / DB に依存しない純粋関数だけ）
export {
  isPastYearOperationAllowed,
  isPastFiscalYear,
  isSameFiscalYearForBudgetMove,
  receiptFiscalYear,
} from '../../supabase/functions/make-server-04680042/fiscal_guard.ts';
export type { FiscalGuardTable } from '../../supabase/functions/make-server-04680042/fiscal_guard.ts';
