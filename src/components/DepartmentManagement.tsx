/**
 * 部門管理画面（全団体共通、管理者のみ）
 *
 * - 部門を作成 / 削除（管理者のみ）
 * - 部門を1つ選択 → メンバー一覧表示 → チェックで所属/解除
 * - 名前検索可能
 * - 兼任可能（1人が複数部門に所属可）
 */

import { useState, useEffect, useCallback, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, Search, Loader2, Check, Building2, Plus, Trash2, X } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { useAnimatedModal } from '../hooks/useAnimatedModal';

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
  const createModal = useAnimatedModal(showCreateModal, () => setShowCreateModal(false));
  const deleteModal = useAnimatedModal(showDeleteModal, () => setShowDeleteModal(false));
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

  const root: React.CSSProperties = { overflow: 'visible', minHeight: '100%', maxWidth: 672, margin: '0 auto', background: 'transparent' };
  const sheetStyle: React.CSSProperties = { gap: 16, maxHeight: '90%', paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' };

  return (
    <div className="kw" style={{ background: 'transparent', overflow: 'visible' }}>
      <div className="kw kw-enter" style={root}>
        <header className="kw-top is-sub">
          <button className="kw-icon-btn" aria-label="戻る" onClick={onBack}><ChevronLeft /></button>
          <h1>部門管理</h1>
          {isAdmin ? (
            <button
              className="kw-icon-btn"
              aria-label="部門を作成"
              onClick={() => { setNewDeptName(''); setShowCreateModal(true); }}
            ><Plus /></button>
          ) : (
            <span className="kw-top-space" />
          )}
        </header>

        <main className="kw-body" style={{ gap: 16 }}>
          <p className="kw-sub kw-ellip" style={{ padding: '0 4px' }}>{organizationName}</p>

          {/* 部門選択 */}
          <section className="kw-sec">
            <div className="kw-sec-h">
              <h2>部門を選択</h2>
              {isAdmin && (
                <button
                  className="kw-more"
                  onClick={() => setShowDeleteModal(true)}
                  disabled={departments.length === 0}
                  style={{ color: 'var(--kw-ng)', opacity: departments.length === 0 ? 0.4 : 1 }}
                >
                  部門を削除
                </button>
              )}
            </div>
            {loading && departments.length === 0 ? (
              <div style={{ display: 'flex', justifyContent: 'center', padding: 24 }}>
                <Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} />
              </div>
            ) : departments.length === 0 ? (
              <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center' }}>
                <Building2 style={{ color: '#A3A9B5' }} />
                <p className="kw-sub">
                  部門が登録されていません{isAdmin ? '。「部門を作成」から追加してください' : ''}
                </p>
              </div>
            ) : (
              <div className="kw-chips">
                {departments.map(dept => {
                  const count = deptCountMap.get(dept.name) || 0;
                  const isSelected = selectedDept === dept.name;
                  return (
                    <button
                      key={dept.id}
                      className={`kw-chip${isSelected ? ' is-on' : ''}`}
                      style={isSelected ? undefined : { background: 'var(--kw-surface)' }}
                      onClick={() => setSelectedDept(dept.name)}
                    >
                      {dept.name}
                      <span className="kw-sub kw-num" style={{ color: 'inherit', opacity: 0.7 }}>{count}名</span>
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          {/* メンバー一覧 */}
          {selectedDept && (
            <section className="kw-sec kw-swap" key={selectedDept}>
              <div className="kw-sec-h">
                <h2>{selectedDept} のメンバー</h2>
                <span className="kw-pill is-info">{deptCountMap.get(selectedDept) || 0}名所属中</span>
              </div>

              <label className="kw-search">
                <Search />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="名前で検索..."
                />
              </label>

              {loading ? (
                <div style={{ display: 'flex', justifyContent: 'center', padding: 24 }}>
                  <Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} />
                </div>
              ) : filteredMembers.length === 0 ? (
                <p className="kw-sub" style={{ textAlign: 'center', padding: 24 }}>
                  {searchQuery ? '該当するメンバーがいません' : 'メンバーがいません'}
                </p>
              ) : (
                <div className="kw-group">
                  {filteredMembers.map(member => {
                    const memberDepts = userDeptMap.get(member.id) || [];
                    const isInThisDept = memberDepts.includes(selectedDept);
                    const updating = updatingUserIds.has(member.id);
                    const others = memberDepts.filter(d => d !== selectedDept);
                    return (
                      <button
                        key={member.id}
                        className="kw-row"
                        onClick={() => toggleMemberDepartment(member.id, selectedDept)}
                        disabled={updating}
                        style={{ textAlign: 'left', opacity: updating ? 0.6 : 1 }}
                      >
                        {member.profileImageUrl ? (
                          <img src={member.profileImageUrl} alt={member.name} style={{ width: 40, height: 40, borderRadius: '50%', objectFit: 'cover', flex: 'none' }} />
                        ) : (
                          <span className="kw-avatar">{member.name.charAt(0)}</span>
                        )}
                        <span className="kw-row-main">
                          <b className="kw-ellip">
                            {member.name}
                            {member.role === 'admin' && (
                              <span className="kw-pill is-info" style={{ marginLeft: 8, verticalAlign: 'middle' }}>管理者</span>
                            )}
                          </b>
                          {others.length > 0 && <span className="kw-ellip">{others.join('・')}</span>}
                        </span>
                        {updating && <Loader2 className="animate-spin" style={{ width: 18, height: 18, color: 'var(--kw-p)' }} />}
                        <span className={`kw-check${isInThisDept ? ' is-on' : ''}`}>
                          {isInThisDept && <Check />}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {!selectedDept && departments.length > 0 && (
            <p className="kw-sub" style={{ textAlign: 'center', padding: 16 }}>部門を選択してメンバーを管理してください</p>
          )}
        </main>
      </div>

      {/* 部門作成シート */}
      {createModal.render && createPortal(
        <div className={`kw${createModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 200, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={createModal.requestClose} disabled={creating} />
          <div className="kw-sheet" style={sheetStyle}>
            <span className="kw-grab" />
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <h2 style={{ flex: 1 }}>部門を作成</h2>
              <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={createModal.requestClose} disabled={creating}><X /></button>
            </div>
            <div className="kw-field">
              <div className="kw-label">部門名</div>
              <input
                type="text"
                className="kw-input"
                value={newDeptName}
                onChange={(e) => setNewDeptName(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') handleCreateDepartment(); }}
                maxLength={30}
                autoFocus
                placeholder="例: 広報、企画 など"
              />
              <div className="kw-hint">30文字以内</div>
            </div>
            <button
              className="kw-btn is-primary is-block"
              onClick={handleCreateDepartment}
              disabled={creating || !newDeptName.trim()}
            >
              {creating ? <Loader2 className="animate-spin" /> : <Plus />}
              作成
            </button>
          </div>
        </div>, document.body)}

      {/* 部門削除シート (現在の部門一覧から選んで削除) */}
      {deleteModal.render && createPortal(
        <div className={`kw${deleteModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 200, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={deleteModal.requestClose} disabled={!!deletingDeptId} />
          <div className="kw-sheet" style={sheetStyle}>
            <span className="kw-grab" />
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <h2 style={{ flex: 1 }}>部門を削除</h2>
              <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={deleteModal.requestClose} disabled={!!deletingDeptId}><X /></button>
            </div>
            {departments.length === 0 ? (
              <p className="kw-sub" style={{ textAlign: 'center', padding: 16 }}>削除できる部門がありません</p>
            ) : (
              <div className="kw-scroll">
                <div className="kw-group">
                  {departments.map(dept => {
                    const count = deptCountMap.get(dept.name) || 0;
                    const isDeleting = deletingDeptId === dept.id;
                    return (
                      <div key={dept.id} className="kw-row">
                        <span className="kw-row-main">
                          <b className="kw-ellip">{dept.name}</b>
                          <span>{count}名所属</span>
                        </span>
                        <button
                          className="kw-btn is-danger is-sm"
                          onClick={() => handleDeleteDepartment(dept)}
                          disabled={!!deletingDeptId}
                        >
                          {isDeleting ? <Loader2 className="animate-spin" /> : <Trash2 />}
                          削除
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
            <button className="kw-btn is-secondary is-block" onClick={deleteModal.requestClose}>閉じる</button>
          </div>
        </div>, document.body)}
    </div>
  );
}
