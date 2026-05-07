/**
 * 部門管理画面（藤龍祭実行委員会専用、管理者のみ）
 *
 * - 8つの部門から1つ選択 → メンバー一覧表示 → チェックで所属/解除
 * - 名前検索可能
 * - 兼任可能（1人が複数部門に所属可）
 */

import { useState, useEffect, useCallback, useMemo } from 'react';
import { ArrowLeft, Search, Users, Loader2, Check, Building2 } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';

const DEPARTMENTS = ['内部', '外部', '広報', '企画', '門', '花火', '会計', '書記'] as const;
type Department = typeof DEPARTMENTS[number];

interface Member {
  id: string;
  name: string;
  profileImageUrl?: string;
  role?: 'admin' | 'member';
}

interface DepartmentAssignment {
  user_id: string;
  department: string;
}

interface DepartmentManagementProps {
  organizationId: string;
  organizationName: string;
  onBack: () => void;
}

export function DepartmentManagement({ organizationId, organizationName, onBack }: DepartmentManagementProps) {
  const [members, setMembers] = useState<Member[]>([]);
  const [assignments, setAssignments] = useState<DepartmentAssignment[]>([]);
  const [selectedDept, setSelectedDept] = useState<Department | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [updatingUserIds, setUpdatingUserIds] = useState<Set<string>>(new Set());
  const supabase = createClient();
  const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;

  // メンバー＋部門所属の取得
  const fetchData = useCallback(async () => {
    try {
      setLoading(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const headers = { 'Authorization': `Bearer ${session.access_token}` };

      // メンバー取得
      const memRes = await fetch(`${apiBase}/organizations/${organizationId}/members`, { headers });
      const memResult = await memRes.json();
      if (memRes.ok && memResult.members) {
        setMembers(memResult.members.map((m: any) => ({
          id: m.id,
          name: m.name,
          profileImageUrl: m.profileImageUrl,
          role: m.role,
        })));
      }

      // 部門所属取得
      const deptRes = await fetch(`${apiBase}/organizations/${organizationId}/departments`, { headers });
      const deptResult = await deptRes.json();
      if (deptRes.ok && deptResult.success) {
        setAssignments(deptResult.assignments || []);
      }
    } catch (e) {
      console.error('[Department] fetch error:', e);
    } finally {
      setLoading(false);
    }
  }, [organizationId]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // user_id -> 所属部門配列のマップ
  const userDeptMap = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const a of assignments) {
      const arr = map.get(a.user_id) || [];
      arr.push(a.department);
      map.set(a.user_id, arr);
    }
    return map;
  }, [assignments]);

  // 各部門の人数
  const deptCountMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const a of assignments) {
      map.set(a.department, (map.get(a.department) || 0) + 1);
    }
    return map;
  }, [assignments]);

  // 検索フィルタ済みメンバー
  const filteredMembers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return members;
    return members.filter(m => m.name.toLowerCase().includes(q));
  }, [members, searchQuery]);

  // メンバーの部門所属をトグル（兼任可）
  const toggleMemberDepartment = async (userId: string, dept: Department) => {
    if (updatingUserIds.has(userId)) return;
    const currentDepts = userDeptMap.get(userId) || [];
    const isCurrent = currentDepts.includes(dept);
    const newDepts = isCurrent
      ? currentDepts.filter(d => d !== dept)
      : [...currentDepts, dept];

    // 楽観的UI更新
    setUpdatingUserIds(prev => new Set(prev).add(userId));
    setAssignments(prev => {
      const others = prev.filter(a => a.user_id !== userId);
      const mine = newDepts.map(d => ({ user_id: userId, department: d }));
      return [...others, ...mine];
    });

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(
        `${apiBase}/organizations/${organizationId}/users/${userId}/departments`,
        {
          method: 'PUT',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ departments: newDepts }),
        }
      );
      if (!res.ok) {
        const result = await res.json();
        alert(result.error || '部門の更新に失敗しました');
        // 失敗時はリロード
        await fetchData();
      } else {
        // 他画面 (useMemberFilter 等) のキャッシュ更新を促す
        try {
          window.dispatchEvent(new CustomEvent('memberDepartmentsUpdated'));
        } catch {}
      }
    } catch (e) {
      console.error('[Department] toggle error:', e);
      alert('部門更新中にエラーが発生しました');
      await fetchData();
    } finally {
      setUpdatingUserIds(prev => {
        const next = new Set(prev);
        next.delete(userId);
        return next;
      });
    }
  };

  return (
    <div className="space-y-6">
      {/* ヘッダー */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <button
          onClick={onBack}
          className="flex items-center gap-2 text-gray-600 hover:text-gray-900 mb-4 transition-colors"
        >
          <ArrowLeft className="w-5 h-5" />
          メンバー管理に戻る
        </button>
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 bg-purple-100 rounded-lg flex items-center justify-center">
            <Building2 className="w-5 h-5 text-purple-600" />
          </div>
          <div>
            <h2 className="text-gray-900">部門管理</h2>
            <p className="text-gray-600 text-sm">{organizationName} の部門所属を管理</p>
          </div>
        </div>
      </div>

      {/* 部門選択 */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <h3 className="text-gray-900 font-medium mb-3">部門を選択</h3>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {DEPARTMENTS.map(dept => {
            const count = deptCountMap.get(dept) || 0;
            const isSelected = selectedDept === dept;
            return (
              <button
                key={dept}
                onClick={() => setSelectedDept(dept)}
                className={`px-3 py-3 rounded-lg border-2 transition-all text-sm font-medium ${
                  isSelected
                    ? 'bg-purple-100 text-purple-900 border-purple-600 shadow-md'
                    : 'bg-white text-gray-700 border-gray-200 hover:border-purple-300 hover:bg-purple-50'
                }`}
              >
                <div>{dept}</div>
                <div className={`text-xs mt-0.5 ${isSelected ? 'text-purple-700' : 'text-gray-500'}`}>
                  {count}名
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* メンバー一覧 */}
      {selectedDept && (
        <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <Users className="w-5 h-5 text-purple-600" />
              <h3 className="text-gray-900 font-medium">{selectedDept} のメンバー</h3>
              <span className="text-xs text-gray-500">（{deptCountMap.get(selectedDept) || 0}名所属中）</span>
            </div>
          </div>

          {/* 検索バー */}
          <div className="relative mb-3">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="名前で検索..."
              className="w-full pl-10 pr-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-purple-500 focus:border-transparent text-sm text-gray-900 placeholder:text-gray-400"
            />
          </div>

          {/* メンバーリスト */}
          {loading ? (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="w-6 h-6 animate-spin text-purple-500" />
            </div>
          ) : filteredMembers.length === 0 ? (
            <div className="text-center py-8 text-gray-400 text-sm">
              {searchQuery ? '該当するメンバーがいません' : 'メンバーがいません'}
            </div>
          ) : (
            <div className="space-y-1.5 max-h-96 overflow-y-auto">
              {filteredMembers.map(member => {
                const memberDepts = userDeptMap.get(member.id) || [];
                const isInThisDept = memberDepts.includes(selectedDept);
                const updating = updatingUserIds.has(member.id);
                return (
                  <button
                    key={member.id}
                    onClick={() => toggleMemberDepartment(member.id, selectedDept)}
                    disabled={updating}
                    className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg border-2 transition-colors text-left disabled:opacity-50 ${
                      isInThisDept
                        ? 'bg-purple-50 border-purple-400 hover:bg-purple-100'
                        : 'bg-white border-gray-200 hover:border-purple-200 hover:bg-gray-50'
                    }`}
                  >
                    {/* チェックボックス的UI */}
                    <div className={`w-5 h-5 rounded flex items-center justify-center flex-shrink-0 border-2 ${
                      isInThisDept ? 'bg-purple-100 border-purple-600' : 'bg-gray-50 border-gray-300'
                    }`}>
                      {isInThisDept && <Check className="w-3.5 h-3.5 text-purple-700" strokeWidth={3} />}
                    </div>

                    {/* アバター */}
                    {member.profileImageUrl ? (
                      <img src={member.profileImageUrl} alt={member.name} className="w-8 h-8 rounded-full object-cover flex-shrink-0" />
                    ) : (
                      <div className="w-8 h-8 bg-purple-200 rounded-full flex items-center justify-center flex-shrink-0">
                        <span className="text-purple-700 text-xs font-bold">{member.name.charAt(0)}</span>
                      </div>
                    )}

                    {/* 名前 + 所属部門 */}
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-sm text-gray-900 truncate">{member.name}</span>
                        {member.role === 'admin' && (
                          <span className="text-[10px] px-1.5 py-0.5 bg-blue-100 text-blue-700 rounded">管理者</span>
                        )}
                      </div>
                      {memberDepts.length > 0 && (
                        <div className="flex flex-wrap gap-1 mt-1">
                          {memberDepts.map(d => (
                            <span
                              key={d}
                              className={`text-[10px] px-1.5 py-0.5 rounded ${
                                d === selectedDept ? 'bg-purple-200 text-purple-800 font-medium' : 'bg-gray-100 text-gray-600'
                              }`}
                            >
                              {d}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>

                    {updating && <Loader2 className="w-4 h-4 animate-spin text-purple-500 flex-shrink-0" />}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {!selectedDept && (
        <div className="bg-white rounded-2xl shadow-lg p-8 text-center">
          <Building2 className="w-12 h-12 text-gray-300 mx-auto mb-3" />
          <p className="text-gray-500 text-sm">部門を選択してメンバーを管理してください</p>
        </div>
      )}
    </div>
  );
}
