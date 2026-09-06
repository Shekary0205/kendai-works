/**
 * 部門管理画面（全団体共通、管理者のみ）
 *
 * - 部門を作成 / 削除（管理者のみ）
 * - 部門を1つ選択 → メンバー一覧表示 → チェックで所属/解除
 * - 名前検索可能
 * - 兼任可能（1人が複数部門に所属可）
 */

import { useState, useEffect, useCallback, useMemo } from 'react';
import { ArrowLeft, Search, Users, Loader2, Check, Building2, Plus, Trash2, X } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';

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

interface DepartmentItem {
  id: string;
  name: string;
  created_at?: string;
}

interface DepartmentManagementProps {
  organizationId: string;
  organizationName: string;
  currentUserRole: 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager';
  onBack: () => void;
}

export function DepartmentManagement({ organizationId, organizationName, currentUserRole, onBack }: DepartmentManagementProps) {
  const [members, setMembers] = useState<Member[]>([]);
  const [assignments, setAssignments] = useState<DepartmentAssignment[]>([]);
  const [departments, setDepartments] = useState<DepartmentItem[]>([]);
  const [selectedDept, setSelectedDept] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [updatingUserIds, setUpdatingUserIds] = useState<Set<string>>(new Set());
  // 部門作成
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [newDeptName, setNewDeptName] = useState('');
  const [creating, setCreating] = useState(false);
  // 部門削除
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [deletingDeptId, setDeletingDeptId] = useState<string | null>(null);
  const supabase = createClient();
  const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;
  const isAdmin = currentUserRole === 'admin';

  // メンバー＋部門リスト＋部門所属の取得
  const fetchData = useCallback(async () => {
    try {
      setLoading(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const headers = { 'Authorization': `Bearer ${session.access_token}` };

      const [memRes, listRes, deptRes] = await Promise.all([
        fetch(`${apiBase}/organizations/${organizationId}/members`, { headers }),
        fetch(`${apiBase}/organizations/${organizationId}/department-list`, { headers }),
        fetch(`${apiBase}/organizations/${organizationId}/departments`, { headers }),
      ]);

      const memResult = await memRes.json();
      if (memRes.ok && memResult.members) {
        setMembers(memResult.members.map((m: any) => ({
          id: m.id,
          name: m.name,
          profileImageUrl: m.profileImageUrl,
          role: m.role,
        })));
      }

      const listResult = await listRes.json();
      if (listRes.ok && listResult.success) {
        setDepartments(listResult.departments || []);
      }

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

  // 部門作成
  const handleCreateDepartment = async () => {
    const name = newDeptName.trim();
    if (!name) return;
    if (name.length > 30) {
      alert('部門名は30文字以内で入力してください');
      return;
    }
    if (departments.some(d => d.name === name)) {
      alert('同じ名前の部門が既に存在します');
      return;
    }
    try {
      setCreating(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(`${apiBase}/organizations/${organizationId}/department-list`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${session.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name }),
      });
      const result = await res.json();
      if (!res.ok) {
        alert(result.error || '部門の作成に失敗しました');
        return;
      }
      setNewDeptName('');
      setShowCreateModal(false);
      await fetchData();
      try { window.dispatchEvent(new CustomEvent('memberDepartmentsUpdated')); } catch {}
    } catch (e) {
      console.error('[Department] create error:', e);
      alert('部門作成中にエラーが発生しました');
    } finally {
      setCreating(false);
    }
  };

  // 部門削除
  const handleDeleteDepartment = async (dept: DepartmentItem) => {
    const count = deptCountMap.get(dept.name) || 0;
    const msg = count > 0
      ? `「${dept.name}」を削除しますか？\nこの部門に所属している${count}名の割り当ても解除されます。`
      : `「${dept.name}」を削除しますか？`;
    if (!confirm(msg)) return;
    try {
      setDeletingDeptId(dept.id);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(`${apiBase}/organizations/${organizationId}/department-list/${dept.id}`, {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });
      const result = await res.json();
      if (!res.ok) {
        alert(result.error || '部門の削除に失敗しました');
        return;
      }
      if (selectedDept === dept.name) setSelectedDept(null);
      await fetchData();
      try { window.dispatchEvent(new CustomEvent('memberDepartmentsUpdated')); } catch {}
    } catch (e) {
      console.error('[Department] delete error:', e);
      alert('部門削除中にエラーが発生しました');
    } finally {
      setDeletingDeptId(null);
    }
  };

  // メンバーの部門所属をトグル（兼任可）
  const toggleMemberDepartment = async (userId: string, dept: string) => {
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
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
          <h3 className="text-gray-900 font-bold">部門を選択</h3>
          {isAdmin && (
            <div className="flex items-center gap-2 flex-shrink-0">
              <button
                onClick={() => { setNewDeptName(''); setShowCreateModal(true); }}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-bold bg-blue-600 text-white rounded-lg shadow-sm hover:bg-blue-700 active:bg-blue-800 transition-colors"
              >
                <Plus className="w-4 h-4" />
                部門を作成
              </button>
              <button
                onClick={() => setShowDeleteModal(true)}
                disabled={departments.length === 0}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-bold bg-white text-red-600 border-2 border-red-200 rounded-lg hover:bg-red-50 active:bg-red-100 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Trash2 className="w-4 h-4" />
                部門を削除
              </button>
            </div>
          )}
        </div>

        {loading && departments.length === 0 ? (
          <div className="flex items-center justify-center py-8">
            <Loader2 className="w-6 h-6 animate-spin text-blue-500" />
          </div>
        ) : departments.length === 0 ? (
          <div className="text-center py-10 px-4">
            <Building2 className="w-12 h-12 text-gray-300 mx-auto mb-3" />
            <p className="text-gray-500 text-sm">
              部門が登録されていません{isAdmin ? '。「部門を作成」から追加してください' : ''}
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            {departments.map(dept => {
              const count = deptCountMap.get(dept.name) || 0;
              const isSelected = selectedDept === dept.name;
              return (
                <button
                  key={dept.id}
                  onClick={() => setSelectedDept(dept.name)}
                  className={`flex flex-col items-center justify-center gap-1 px-3 py-4 rounded-xl border-2 transition-all ${
                    isSelected
                      ? 'bg-purple-50 border-purple-500 shadow-md'
                      : 'bg-white border-gray-200 hover:border-purple-300 hover:bg-purple-50/50'
                  }`}
                >
                  <span className={`text-sm font-bold text-center break-words leading-tight ${isSelected ? 'text-purple-900' : 'text-gray-800'}`}>
                    {dept.name}
                  </span>
                  <span className={`text-xs ${isSelected ? 'text-purple-600' : 'text-gray-400'}`}>
                    {count}名
                  </span>
                </button>
              );
            })}
          </div>
        )}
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

      {!selectedDept && departments.length > 0 && (
        <div className="bg-white rounded-2xl shadow-lg p-8 text-center">
          <Building2 className="w-12 h-12 text-gray-300 mx-auto mb-3" />
          <p className="text-gray-500 text-sm">部門を選択してメンバーを管理してください</p>
        </div>
      )}

      {/* 部門作成モーダル */}
      {showCreateModal && (
        <div
          className="fixed inset-0 bg-black/50 flex items-center justify-center p-4"
          style={{ zIndex: 200 }}
          onClick={() => !creating && setShowCreateModal(false)}
        >
          <div
            className="bg-white rounded-2xl shadow-xl w-full max-w-sm p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between mb-5">
              <h3 className="text-gray-900 font-bold flex items-center gap-2">
                <span className="w-8 h-8 bg-blue-100 rounded-lg flex items-center justify-center">
                  <Plus className="w-4 h-4 text-blue-600" />
                </span>
                部門を作成
              </h3>
              <button
                onClick={() => !creating && setShowCreateModal(false)}
                className="p-1.5 -mr-1.5 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-lg transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <label className="block text-sm font-medium text-gray-700 mb-1.5">部門名</label>
            <input
              type="text"
              value={newDeptName}
              onChange={(e) => setNewDeptName(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') handleCreateDepartment(); }}
              maxLength={30}
              autoFocus
              placeholder="例: 広報、企画 など"
              className="w-full px-3.5 py-2.5 border-2 border-gray-200 rounded-lg focus:ring-2 focus:ring-blue-200 focus:border-blue-500 focus:outline-none text-sm text-gray-900 placeholder:text-gray-400"
            />
            <p className="text-[11px] text-gray-400 mt-1.5">30文字以内</p>
            <div className="flex gap-3 mt-6">
              <button
                onClick={() => !creating && setShowCreateModal(false)}
                className="flex-1 px-5 py-3 text-sm font-bold text-gray-700 bg-gray-100 rounded-xl hover:bg-gray-200 transition-colors"
              >
                キャンセル
              </button>
              <button
                onClick={handleCreateDepartment}
                disabled={creating || !newDeptName.trim()}
                className="flex-1 px-5 py-3 text-sm font-bold text-white bg-blue-600 rounded-xl shadow-sm hover:bg-blue-700 active:bg-blue-800 transition-colors disabled:opacity-50 inline-flex items-center justify-center gap-1.5"
              >
                {creating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
                作成
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 部門削除モーダル (現在の部門一覧から選んで削除) */}
      {showDeleteModal && (
        <div
          className="fixed inset-0 bg-black/50 flex items-center justify-center p-4"
          style={{ zIndex: 200 }}
          onClick={() => !deletingDeptId && setShowDeleteModal(false)}
        >
          <div
            className="bg-white rounded-2xl shadow-xl w-full max-w-sm p-6 flex flex-col"
            style={{ maxHeight: '80vh' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between mb-5">
              <h3 className="text-gray-900 font-bold flex items-center gap-2">
                <span className="w-8 h-8 bg-red-100 rounded-lg flex items-center justify-center">
                  <Trash2 className="w-4 h-4 text-red-600" />
                </span>
                部門を削除
              </h3>
              <button
                onClick={() => !deletingDeptId && setShowDeleteModal(false)}
                className="p-1.5 -mr-1.5 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-lg transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {departments.length === 0 ? (
              <div className="text-center py-8">
                <Building2 className="w-10 h-10 text-gray-300 mx-auto mb-2" />
                <p className="text-gray-500 text-sm">削除できる部門がありません</p>
              </div>
            ) : (
              <>
                <p className="text-xs text-gray-500 mb-3">
                  削除する部門の「削除」を押してください。所属している割り当ても解除されます。
                </p>
                <div className="flex-1 overflow-y-auto -mx-1 px-1 space-y-2">
                  {departments.map(dept => {
                    const count = deptCountMap.get(dept.name) || 0;
                    const isDeleting = deletingDeptId === dept.id;
                    return (
                      <div
                        key={dept.id}
                        className="flex items-center justify-between gap-3 px-3.5 py-3 bg-gray-50 border border-gray-200 rounded-xl"
                      >
                        <div className="min-w-0">
                          <p className="text-sm font-bold text-gray-800 truncate">{dept.name}</p>
                          <p className="text-xs text-gray-400 mt-0.5">{count}名所属</p>
                        </div>
                        <button
                          onClick={() => handleDeleteDepartment(dept)}
                          disabled={!!deletingDeptId}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-bold text-red-600 bg-white border-2 border-red-200 rounded-lg hover:bg-red-50 active:bg-red-100 transition-colors disabled:opacity-40 flex-shrink-0"
                        >
                          {isDeleting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                          削除
                        </button>
                      </div>
                    );
                  })}
                </div>
              </>
            )}

            <button
              onClick={() => !deletingDeptId && setShowDeleteModal(false)}
              className="mt-5 w-full px-5 py-3 text-sm font-bold text-gray-700 bg-gray-100 rounded-xl hover:bg-gray-200 transition-colors"
            >
              閉じる
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
