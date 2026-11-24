/**
 * メンバー一覧の検索欄 (全画面共通)
 *
 * 打つたびにその場で絞り込む。判定は utils/memberSearch.ts の memberMatchesQuery。
 * 見た目は既存の .kw-search (各テーマ対応済み) を使う。
 *
 * 使い方:
 *   const search = useMemberSearch(organizationId);
 *   const visible = members.filter(m => search.matches(m) && 部門の条件);
 *   <MemberSearchInput value={search.query} onChange={search.setQuery} />
 *
 * 検索で見えなくなった人の選択(チェック)は、呼び出し側の選択状態をそのまま残す
 * (このコンポーネントは選択状態に触らない)。
 */
import { useCallback, useState } from 'react';
import type { CSSProperties } from 'react';
import { Search, X } from 'lucide-react';
import { memberMatchesQuery, useMemberStudentIds, type SearchableMember } from '../utils/memberSearch';

export function MemberSearchInput({
  value,
  onChange,
  placeholder = '氏名・学籍番号で検索',
  style,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  style?: CSSProperties;
}) {
  return (
    <label className="kw-search kw-member-search" style={{ height: 44, padding: '0 6px 0 14px', ...style }}>
      <Search />
      <input
        type="search"
        inputMode="search"
        enterKeyHint="search"
        autoComplete="off"
        value={value}
        onChange={e => onChange(e.target.value)}
        onKeyDown={e => {
          // フォームの中に置かれても Enter で送信されないようにする
          if (e.key === 'Enter') e.preventDefault();
          if (e.key === 'Escape' && value) { e.preventDefault(); e.stopPropagation(); onChange(''); }
        }}
        placeholder={placeholder}
        aria-label="メンバーを氏名で検索"
      />
      {value && (
        <button
          type="button"
          className="kw-icon-btn is-bare"
          style={{ width: 32, height: 32, flex: 'none' }}
          aria-label="検索の文字を消す"
          onClick={() => onChange('')}
        >
          <X style={{ width: 18, height: 18 }} />
        </button>
      )}
    </label>
  );
}

/** 検索語の状態と判定をまとめたもの */
export function useMemberSearch(organizationId?: string | null) {
  const [query, setQuery] = useState('');
  const studentIds = useMemberStudentIds(organizationId);
  const matches = useCallback(
    (m: SearchableMember) => memberMatchesQuery(m, query, studentIds),
    [query, studentIds],
  );
  return { query, setQuery, matches, isActive: query.trim() !== '' };
}
