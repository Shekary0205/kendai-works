import React from 'react';
import { Search, X } from 'lucide-react';
import './ExpenseSearchInput.css';

export function ExpenseSearchInput({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <div className="kw-expense-search kw-search" style={{ paddingRight: value ? 6 : undefined }}>
      <Search aria-hidden="true" />
      <input
        type="text"
        role="searchbox"
        enterKeyHint="search"
        value={value}
        onChange={event => onChange(event.target.value)}
        placeholder="支出伺いを検索"
        aria-label="支出伺いを検索"
        autoComplete="off"
      />
      {value && (
        <button type="button" onClick={() => onChange('')} aria-label="検索をクリア" style={{ width: 40, height: 40, display: 'grid', placeItems: 'center', flex: 'none' }}>
          <X style={{ width: 18, height: 18 }} />
        </button>
      )}
    </div>
  );
}
