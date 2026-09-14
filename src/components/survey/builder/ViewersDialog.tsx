/**
 * 結果の閲覧者を選ぶシート（UX 仕様 §7.2）
 *
 * - 自団体メンバー → 接続団体メンバー（団体名の見出しでグループ化）の順。
 * - 作成者自身は常に閲覧できるため一覧に出さない。
 * - 保存は onSave（呼び出し側が updateViewers を叩く）。成功で閉じる。
 *
 * 絶対規則: 収録済み Tailwind クラスのみ／history 直接操作なし（BottomSheet = useAnimatedModal）／
 *          alert・confirm を使わない（toast）。
 */
import React, { useEffect, useMemo, useState } from 'react';
import { Building2, Search, Users } from 'lucide-react';
import { Avatar, BottomSheet, Button, EmptyState, TextInput, toast } from '../ui';
import { ApiError } from '../api';

export interface ViewersDialogProps {
  open: boolean;
  onClose: () => void;
  selected: string[];
  onSave: (ids: string[]) => Promise<void>;
  members: { id: string; name: string }[];
  crossOrgMemberGroups: { organizationName: string; members: { id: string; name: string }[] }[];
  currentUserId: string;
}

interface Row {
  id: string;
  name: string;
}

function matches(name: string, q: string): boolean {
  if (!q) return true;
  return name.toLowerCase().includes(q.toLowerCase());
}

function MemberRow({ row, checked, onToggle }: { row: Row; checked: boolean; onToggle: () => void }) {
  return (
    <label
      className="flex items-center gap-3 px-4 py-3 cursor-pointer"
      style={{ minHeight: 44, borderBottom: '1px solid var(--color-gray-100)' }}
    >
      <input type="checkbox" className="w-5 h-5 flex-shrink-0" checked={checked} onChange={onToggle} />
      <Avatar name={row.name} size={32} />
      <span className="text-sm text-gray-900 truncate">{row.name}</span>
    </label>
  );
}

export function ViewersDialog({
  open, onClose, selected, onSave, members, crossOrgMemberGroups, currentUserId,
}: ViewersDialogProps) {
  const [ids, setIds] = useState<string[]>(selected);
  const [query, setQuery] = useState('');
  const [saving, setSaving] = useState(false);

  // 開くたびに現在値へ戻す（キャンセル＝閉じるだけ、で破棄される）
  useEffect(() => {
    if (open) {
      setIds(selected);
      setQuery('');
      setSaving(false);
    }
    // selected は開いた瞬間の値だけを見る
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const ownRows = useMemo(
    () => members.filter((m) => m.id !== currentUserId && matches(m.name, query)),
    [members, currentUserId, query],
  );
  const crossGroups = useMemo(
    () => crossOrgMemberGroups
      .map((g) => ({ organizationName: g.organizationName, members: g.members.filter((m) => m.id !== currentUserId && matches(m.name, query)) }))
      .filter((g) => g.members.length > 0),
    [crossOrgMemberGroups, currentUserId, query],
  );

  const toggle = (id: string) => {
    setIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await onSave(ids);
      onClose();
    } catch (e) {
      toast(e instanceof ApiError ? e.message : '通信できませんでした。しばらくしてからお試しください', { tone: 'error' });
    } finally {
      setSaving(false);
    }
  };

  const empty = ownRows.length === 0 && crossGroups.length === 0;

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="結果の閲覧者"
      subtitle="あなたと団体の管理者はいつでも見られます"
      footer={
        <Button variant="primary" full loading={saving} onClick={() => { void handleSave(); }}>
          {`保存（${ids.length} 人）`}
        </Button>
      }
    >
      <div className="space-y-3">
        <div className="relative">
          <Search className="w-4 h-4 text-gray-400 absolute pointer-events-none" style={{ left: 12, top: '50%', transform: 'translateY(-50%)' }} />
          <TextInput
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="名前で検索"
            className="pl-10"
            autoComplete="off"
          />
        </div>

        {empty ? (
          <EmptyState icon={<Users className="w-16 h-16 text-gray-300" />} title="メンバーが見つかりません" />
        ) : (
          <div className="border border-gray-200 rounded-xl overflow-hidden">
            {ownRows.map((m) => (
              <MemberRow key={m.id} row={m} checked={ids.includes(m.id)} onToggle={() => toggle(m.id)} />
            ))}
            {crossGroups.map((g) => (
              <div key={g.organizationName}>
                <div className="bg-gray-50 px-4 py-2 text-xs text-gray-500 flex items-center gap-1">
                  <Building2 className="w-3 h-3 text-purple-500" />
                  {g.organizationName}
                </div>
                {g.members.map((m) => (
                  <MemberRow key={m.id} row={m} checked={ids.includes(m.id)} onToggle={() => toggle(m.id)} />
                ))}
              </div>
            ))}
          </div>
        )}
      </div>
    </BottomSheet>
  );
}

export default ViewersDialog;
