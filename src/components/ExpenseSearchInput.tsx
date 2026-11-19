import React from 'react';
import { Search, X } from 'lucide-react';
import './ExpenseSearchInput.css';

export function ExpenseSearchInput({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <div className="kw-expense-search flex items-center gap-2 border border-gray-300 rounded-lg px-3 bg-white">
      <Search className="w-5 h-5 flex-shrink-0" aria-hidden="true" />
      <input
        type="text"
        role="searchbox"
        enterKeyHint="search"
        value={value}
        onChange={event => onChange(event.target.value)}
        placeholder="支出伺いを検索"
        aria-label="支出伺いを検索"
        autoComplete="off"
        className="w-full py-3 bg-transparent text-gray-900"
        style={{ minWidth: 0, fontSize: 16, flex: 1 }}
      />
      {value && (
        <button type="button" onClick={() => onChange('')} aria-label="検索をクリア" className="p-2 flex-shrink-0">
          <X className="w-4 h-4" />
        </button>
      )}
    </div>
  );
}
