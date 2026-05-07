/**
 * メンバー絞り込みフィルタ
 * - 部門（藤龍祭実行委員会のみ）
 * - 役職（管理者 / 会計 / メンバー / 役職入力値）
 *
 * 使い方:
 *   const { filterMember, FilterBar } = useMemberFilter({
 *     organizationId, organizationName, members
 *   });
 *   const filtered = members.filter(filterMember);
 *   <FilterBar />
 *   { filtered.map(...) }
 */
import { useState, useEffect, useCallback, useMemo } from 'react';
import { Filter, X } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';

const FUJIRYUSAI_DEPARTMENTS = ['内部', '外部', '広報', '企画', '門', '花火', '会計', '書記'] as const;

export interface FilterableMember {
  id: string;
  name: string;
  role?: 'admin' | 'member' | 'accountant' | string;
  position?: string;
}

interface UseMemberFilterParams {
  organizationId: string;
  organizationName: string;
  members: FilterableMember[];
}

export function useMemberFilter({ organizationId, organizationName, members }: UseMemberFilterParams) {
  const isFujiryusai = organizationName === '藤龍祭実行委員会';
  const [deptMap, setDeptMap] = useState<Map<string, string[]>>(new Map());
  const [selectedDept, setSelectedDept] = useState<string | null>(null);
  const [selectedRole, setSelectedRole] = useState<string | null>(null);
  const [showFilter, setShowFilter] = useState(false);
  const supabase = createClient();
  const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;

  // 部門データ取得 (藤龍祭実行委員会のみ)
  // 取得タイミング:
  // - 初回マウント時
  // - フィルタパネルを開いた時 (showFilter=true)
  // - 'memberDepartmentsUpdated' カスタムイベント受信時
  //   (DepartmentManagement で部門を変更したら他の開いてる画面にも反映)
  // - visibilitychange / focus (タブやアプリ復帰時)
  const fetchDepartments = useCallback(async () => {
    if (!isFujiryusai) return;
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(`${apiBase}/organizations/${organizationId}/departments`, {
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });
      const r = await res.json();
      if (res.ok && r.success) {
        const m = new Map<string, string[]>();
        for (const a of r.assignments || []) {
          const arr = m.get(a.user_id) || [];
          arr.push(a.department);
          m.set(a.user_id, arr);
        }
        setDeptMap(m);
      }
    } catch (e) {
      console.error('[MemberFilter] fetch dept error:', e);
    }
  }, [organizationId, isFujiryusai]);

  // 初回マウント
  useEffect(() => {
    fetchDepartments();
  }, [fetchDepartments]);

  // フィルタを開いた時に再取得 (ユーザーが操作する直前なので最新を保証)
  useEffect(() => {
    if (showFilter) fetchDepartments();
  }, [showFilter, fetchDepartments]);

  // 他画面 (DepartmentManagement) が部門を更新したら追従
  useEffect(() => {
    const onUpdated = () => fetchDepartments();
    window.addEventListener('memberDepartmentsUpdated', onUpdated);
    const onVisible = () => {
      if (document.visibilityState === 'visible') fetchDepartments();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onUpdated);
    return () => {
      window.removeEventListener('memberDepartmentsUpdated', onUpdated);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onUpdated);
    };
  }, [fetchDepartments]);

  // 利用可能な役職一覧（重複排除）
  const availableRoles = useMemo(() => {
    const set = new Set<string>();
    for (const m of members) {
      if (m.role) set.add(m.role);
    }
    return Array.from(set);
  }, [members]);

  // フィルタ条件に合致するか判定
  const filterMember = useCallback((m: FilterableMember) => {
    // 部門フィルタ
    if (selectedDept) {
      const userDepts = deptMap.get(m.id) || [];
      if (!userDepts.includes(selectedDept)) return false;
    }
    // 役職フィルタ
    if (selectedRole && m.role !== selectedRole) return false;
    return true;
  }, [selectedDept, selectedRole, deptMap]);

  const hasActiveFilter = !!(selectedDept || selectedRole);

  const roleLabel = (r: string) => {
    if (r === 'admin') return '管理者';
    if (r === 'accountant') return '会計';
    if (r === 'member') return 'メンバー';
    return r;
  };

  // フィルタUI
  const FilterBar = () => {
    // 藤龍祭実行委員会以外で役職が1種類しかない場合はフィルタ自体を出さない
    if (!isFujiryusai && availableRoles.length <= 1) return null;

    return (
      <div className="mb-2">
        <button
          type="button"
          onClick={() => setShowFilter(!showFilter)}
          className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded-lg border transition-colors ${
            hasActiveFilter
              ? 'bg-blue-100 text-blue-700 border-blue-300 font-bold'
              : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'
          }`}
        >
          <Filter className="w-3 h-3" />
          絞り込み
          {hasActiveFilter && (
            <span className="ml-0.5 px-1.5 py-0.5 bg-blue-600 text-white rounded-full text-[10px] leading-none">
              {[selectedDept, selectedRole].filter(Boolean).length}
            </span>
          )}
        </button>

        {showFilter && (
          <div className="mt-2 p-3 bg-gray-50 rounded-lg border border-gray-200 space-y-3">
            {/* 部門 (藤龍祭のみ) */}
            {isFujiryusai && (
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-xs font-bold text-gray-700">部門</span>
                  {selectedDept && (
                    <button
                      type="button"
                      onClick={() => setSelectedDept(null)}
                      className="text-[10px] text-gray-500 hover:text-gray-700 inline-flex items-center gap-0.5"
                    >
                      <X className="w-2.5 h-2.5" />
                      クリア
                    </button>
                  )}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {FUJIRYUSAI_DEPARTMENTS.map(d => (
                    <button
                      key={d}
                      type="button"
                      onClick={() => setSelectedDept(selectedDept === d ? null : d)}
                      className={`px-2.5 py-1 text-xs rounded-full border transition-colors ${
                        selectedDept === d
                          ? 'bg-purple-100 text-purple-800 border-purple-400 font-bold'
                          : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-100'
                      }`}
                    >
                      {d}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* 役職 */}
            {availableRoles.length > 0 && (
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-xs font-bold text-gray-700">役職</span>
                  {selectedRole && (
                    <button
                      type="button"
                      onClick={() => setSelectedRole(null)}
                      className="text-[10px] text-gray-500 hover:text-gray-700 inline-flex items-center gap-0.5"
                    >
                      <X className="w-2.5 h-2.5" />
                      クリア
                    </button>
                  )}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {availableRoles.map(r => (
                    <button
                      key={r}
                      type="button"
                      onClick={() => setSelectedRole(selectedRole === r ? null : r)}
                      className={`px-2.5 py-1 text-xs rounded-full border transition-colors ${
                        selectedRole === r
                          ? 'bg-blue-100 text-blue-800 border-blue-400 font-bold'
                          : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-100'
                      }`}
                    >
                      {roleLabel(r)}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  return {
    filterMember,
    FilterBar,
    deptMap,
    isFujiryusai,
    selectedDept,
    selectedRole,
    setSelectedDept,
    setSelectedRole,
  };
}
