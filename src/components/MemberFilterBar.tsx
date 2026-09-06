/**
 * メンバー絞り込みフィルタ
 * - 部門（部門が1つ以上登録されている全団体）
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
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Filter, X } from 'lucide-react';
import { createClient } from '../utils/supabase/client';

export interface FilterableMember {
  id: string;
  name: string;
  role?: 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager' | string;
  position?: string;
}

interface UseMemberFilterParams {
  organizationId: string;
  organizationName: string;
  members: FilterableMember[];
}

// localStorage に部門マップをキャッシュして、初回マウント時に
// ネットワーク往復なしで即時表示できるようにする (TTL 10 分)
const DEPT_CACHE_PREFIX = 'kw-deptmap:';
const DEPT_CACHE_TTL_MS = 10 * 60 * 1000;
function loadDeptCache(orgId: string): Map<string, string[]> | null {
  try {
    const raw = localStorage.getItem(DEPT_CACHE_PREFIX + orgId);
    if (!raw) return null;
    const { data, timestamp } = JSON.parse(raw);
    if (Date.now() - timestamp > DEPT_CACHE_TTL_MS) return null;
    return new Map(data);
  } catch { return null; }
}
function saveDeptCache(orgId: string, map: Map<string, string[]>) {
  try {
    localStorage.setItem(
      DEPT_CACHE_PREFIX + orgId,
      JSON.stringify({ data: Array.from(map.entries()), timestamp: Date.now() }),
    );
  } catch {}
}

// 部門リスト（部門名の配列）のキャッシュ
const DEPT_LIST_CACHE_PREFIX = 'kw-deptlist:';
function loadDeptListCache(orgId: string): string[] | null {
  try {
    const raw = localStorage.getItem(DEPT_LIST_CACHE_PREFIX + orgId);
    if (!raw) return null;
    const { data, timestamp } = JSON.parse(raw);
    if (Date.now() - timestamp > DEPT_CACHE_TTL_MS) return null;
    return Array.isArray(data) ? data : null;
  } catch { return null; }
}
function saveDeptListCache(orgId: string, list: string[]) {
  try {
    localStorage.setItem(
      DEPT_LIST_CACHE_PREFIX + orgId,
      JSON.stringify({ data: list, timestamp: Date.now() }),
    );
  } catch {}
}

// API スロットル間隔。直近フェッチから 30 秒以内なら再フェッチをスキップ
const FETCH_THROTTLE_MS = 30 * 1000;

export function useMemberFilter({ organizationId, organizationName, members }: UseMemberFilterParams) {
  // localStorage キャッシュから初期化 (初回表示が即時)
  const [deptMap, setDeptMap] = useState<Map<string, string[]>>(() =>
    loadDeptCache(organizationId) || new Map()
  );
  // この団体に登録されている部門名リスト（順序保持）
  const [departments, setDepartments] = useState<string[]>(() =>
    loadDeptListCache(organizationId) || []
  );
  const [selectedDept, setSelectedDept] = useState<string | null>(null);
  const [selectedRole, setSelectedRole] = useState<string | null>(null);
  const [showFilter, setShowFilter] = useState(false);
  const lastFetchRef = useRef<number>(0);
  const supabase = createClient();

  // 部門が1つ以上登録されている団体で部門フィルタを有効化（全団体共通）
  const hasDepartments = departments.length > 0;
  // 後方互換: 旧コードが参照する isFujiryusai
  const isFujiryusai = organizationName === '藤龍祭実行委員会';

  // 部門データ取得 (全団体共通)
  // - force=true で強制取得 (memberDepartmentsUpdated 等)
  // - それ以外は 30 秒スロットル (短時間の重複呼び出しをスキップ)
  // - Direct Supabase access: organization_departments / organization_member_departments
  const fetchDepartments = useCallback(async (force: boolean = false) => {
    const now = Date.now();
    if (!force && now - lastFetchRef.current < FETCH_THROTTLE_MS) return;
    lastFetchRef.current = now;
    try {
      // 部門リスト（部門の定義）と所属割り当てを並行取得
      const [listRes, assignRes] = await Promise.all([
        supabase
          .from('organization_departments')
          .select('name, created_at')
          .eq('organization_id', organizationId)
          .order('created_at', { ascending: true }),
        supabase
          .from('organization_member_departments')
          .select('user_id, department')
          .eq('organization_id', organizationId),
      ]);
      if (listRes.error) throw listRes.error;
      if (assignRes.error) throw assignRes.error;

      const list = (listRes.data || []).map((r: any) => r.name as string);
      setDepartments(list);
      saveDeptListCache(organizationId, list);

      const m = new Map<string, string[]>();
      for (const a of (assignRes.data || []) as { user_id: string; department: string }[]) {
        const arr = m.get(a.user_id) || [];
        arr.push(a.department);
        m.set(a.user_id, arr);
      }
      setDeptMap(m);
      saveDeptCache(organizationId, m);
    } catch (e) {
      console.error('[MemberFilter] fetch dept error:', e);
    }
  }, [organizationId]);

  // 初回マウント (キャッシュがあればバックグラウンド更新のみ)
  useEffect(() => {
    fetchDepartments();
  }, [fetchDepartments]);

  // 他画面 (DepartmentManagement) が部門を更新したら強制再取得
  useEffect(() => {
    const onUpdated = () => fetchDepartments(true); // force
    const onVisible = () => {
      if (document.visibilityState === 'visible') fetchDepartments();
    };
    window.addEventListener('memberDepartmentsUpdated', onUpdated);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', () => fetchDepartments());
    return () => {
      window.removeEventListener('memberDepartmentsUpdated', onUpdated);
      document.removeEventListener('visibilitychange', onVisible);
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
    if (r === 'secretary') return '書記';
    if (r === 'attendance_manager') return '出席管理';
    if (r === 'member') return 'メンバー';
    return r;
  };

  // フィルタUI
  const FilterBar = () => {
    // 部門が無く、役職も1種類しかない場合はフィルタ自体を出さない
    if (!hasDepartments && availableRoles.length <= 1) return null;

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
            {/* 部門 (部門が登録されている団体のみ) */}
            {hasDepartments && (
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
                  {departments.map(d => (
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
    departments,
    hasDepartments,
    isFujiryusai,
    selectedDept,
    selectedRole,
    setSelectedDept,
    setSelectedRole,
  };
}
