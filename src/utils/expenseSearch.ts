import { searchWordAsExpenseNumber } from './expenseNumber';

interface SearchableExpense {
  title: string;
  request_number?: number | null;
  budget_item_name?: string | null;
  created_by_name?: string | null;
  category_name?: string | null;
}

const normalize = (value: string) => value.normalize('NFKC').toLocaleLowerCase('ja');

export function matchesExpenseSearch(expense: SearchableExpense, query: string): boolean {
  const words = normalize(query).trim().split(/\s+/).filter(Boolean);
  const fields = [expense.title, expense.budget_item_name, expense.created_by_name, expense.category_name]
    .map(value => normalize(value || ''));
  // 「12」「No.12」などは番号の一致でも当てる（件名などに同じ数字があればそれでも当たる）
  return words.every(word => {
    const n = searchWordAsExpenseNumber(word);
    if (n !== null && expense.request_number === n) return true;
    return fields.some(field => field.includes(word));
  });
}
