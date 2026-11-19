interface SearchableExpense {
  title: string;
  budget_item_name?: string | null;
  created_by_name?: string | null;
  category_name?: string | null;
}

const normalize = (value: string) => value.normalize('NFKC').toLocaleLowerCase('ja');

export function matchesExpenseSearch(expense: SearchableExpense, query: string): boolean {
  const words = normalize(query).trim().split(/\s+/).filter(Boolean);
  const fields = [expense.title, expense.budget_item_name, expense.created_by_name, expense.category_name]
    .map(value => normalize(value || ''));
  return words.every(word => fields.some(field => field.includes(word)));
}
