/**
 * メンバー絞り込みフィルタ
 * - 氏名・学籍番号の検索欄 (MemberSearchInput。打つたびに絞り込む)
 * - 部門（部門が1つ以上登録されている全団体）
 * - 役職（管理者 / 会計 / メンバー / 役職入力値）
 * 検索と部門・役職は同時に効く (全部に合う人だけ filterMember が true)。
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
import { MemberSearchInput } from './MemberSearchInput';
import { memberMatchesQuery, useMemberStudentIds } from '../utils/memberSearch';

export interface FilterableMember {
  id: string;
  name: string;
  email?: string;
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
  const [query, setQuery] = useState('');
  const studentIds = useMemberStudentIds(organizationId);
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
    // 氏名・学籍番号の検索
    if (!memberMatchesQuery(m, query, studentIds)) return false;
    return true;
  }, [selectedDept, selectedRole, deptMap, query, studentIds]);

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
  // FilterBar は毎回作り直すと検索欄が作り直されて入力中に文字入力が途切れる
  // (キーボードが閉じる) ため、関数自体は1度だけ作り、中身は最新の値を ref から読む。
  // 呼び出し側は今までどおり <FilterBar /> と書けばよい。
  const renderBar = () => {
    const hasChips = hasDepartments || availableRoles.length > 1;

    const chip = (key: string, label: string, on: boolean, onClick: () => void) => (
      <button key={key} type="button" className={`kw-chip${on ? ' is-on' : ''}`} aria-pressed={on} style={{ height: 36 }} onClick={onClick}>
        {label}
      </button>
    );
    return (
      <div className="kw" style={{ background: 'transparent', overflow: 'visible', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <MemberSearchInput value={query} onChange={setQuery} style={{ flex: 1, minWidth: 0 }} />
          {hasChips && (
            <div className="kw-chips is-outline" style={{ flex: 'none' }}>
              <button
                type="button"
                className={`kw-chip${hasActiveFilter ? ' is-on' : ''}`}
                aria-expanded={showFilter}
                style={{ height: 44 }}
                onClick={() => setShowFilter(!showFilter)}
              >
                <Filter style={{ width: 16, height: 16 }} />
                絞り込み
                {hasActiveFilter && <span className="kw-num">{[selectedDept, selectedRole].filter(Boolean).length}</span>}
              </button>
            </div>
          )}
        </div>

        {hasChips && showFilter && (
          <div className="kw-swap" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {/* 部門 (部門が登録されている団体のみ) */}
            {hasDepartments && (
              <div className="kw-field">
                <div className="kw-label">部門</div>
                <div className="kw-chips is-outline">
                  {chip('__all', 'すべて', !selectedDept, () => setSelectedDept(null))}
                  {departments.map(d => chip(d, d, selectedDept === d, () => setSelectedDept(selectedDept === d ? null : d)))}
                </div>
              </div>
            )}

            {/* 役職 */}
            {availableRoles.length > 0 && (
              <div className="kw-field">
                <div className="kw-label">役職</div>
                <div className="kw-chips is-outline">
                  {chip('__all', 'すべて', !selectedRole, () => setSelectedRole(null))}
                  {availableRoles.map(r => chip(r, roleLabel(r), selectedRole === r, () => setSelectedRole(selectedRole === r ? null : r)))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    );
  };
  const renderRef = useRef(renderBar);
  renderRef.current = renderBar;
  const FilterBar = useMemo(() => function MemberFilterBar() { return renderRef.current(); }, []);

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
    query,
    setQuery,
  };
}
