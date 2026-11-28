/**
 * 支出伺いの番号（団体・年度ごとの連番。重なってもよい。migration 061 の request_number）
 */

/** 画面・Excel に出す形（番号が無い古いサーバーの応答では null） */
export function formatExpenseNumber(n: number | null | undefined): string | null {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? `No.${n}` : null;
}

/** 入力欄の文字を番号にする（全角数字も可）。1〜99999 の整数でなければ null */
export function parseExpenseNumberInput(value: string): number | null {
  const s = value.normalize('NFKC').trim();
  if (!/^\d{1,5}$/.test(s)) return null;
  const n = Number(s);
  return n >= 1 && n <= 99999 ? n : null;
}

/**
 * 検索の 1 語が番号の指定か（「12」「No.12」「no12」「#12」「№12」）。番号なら数字、違えば null
 */
export function searchWordAsExpenseNumber(word: string): number | null {
  const m = word.normalize('NFKC').trim().toLowerCase().match(/^(?:no\.?|#|№)?\s*(\d{1,5})$/);
  return m ? Number(m[1]) : null;
}
