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
import { ChevronLeft, Search, Loader2, Check, Building2, Plus, Trash2, X, Pencil } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { MemberSearchInput } from './MemberSearchInput';
import { memberMatchesQuery, useMemberStudentIds } from '../utils/memberSearch';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { ConfirmDialog } from './ConfirmDialog';
import { kwToast } from '../utils/kwToast';
import { usePcLayout } from '../hooks/usePcLayout';
import { PcPageHead, pcWide } from './PcPageHead';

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
  /** PC の左上の「戻る」に出す文字（既定はメンバー管理） */
  backLabel?: string;
}

export function DepartmentManagement({ organizationId, organizationName, currentUserRole, onBack, backLabel = 'メンバー管理' }: DepartmentManagementProps) {
  const [members, setMembers] = useState<Member[]>([]);
  const [assignments, setAssignments] = useState<DepartmentAssignment[]>([]);
  const [departments, setDepartments] = useState<DepartmentItem[]>([]);
  const [selectedDept, setSelectedDept] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const studentIds = useMemberStudentIds(organizationId);
  const [loading, setLoading] = useState(true);
  const [updatingUserIds, setUpdatingUserIds] = useState<Set<string>>(new Set());
  // 部門作成
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [newDeptName, setNewDeptName] = useState('');
  const [creating, setCreating] = useState(false);
  // 部門削除
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [deletingDeptId, setDeletingDeptId] = useState<string | null>(null);
  const [confirmDeleteDept, setConfirmDeleteDept] = useState<DepartmentItem | null>(null);
  // 部門名の変更
  const [renameTarget, setRenameTarget] = useState<DepartmentItem | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [renaming, setRenaming] = useState(false);
  const isPc = usePcLayout();
  const createModal = useAnimatedModal(showCreateModal, () => setShowCreateModal(false));
  const deleteModal = useAnimatedModal(showDeleteModal, () => setShowDeleteModal(false));
  const renameModal = useAnimatedModal(!!renameTarget, () => { if (!renaming) setRenameTarget(null); });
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
    return members.filter(m => memberMatchesQuery(m, searchQuery, studentIds));
  }, [members, searchQuery, studentIds]);

  // 部門名の変更 (所属・ボード・案件の部門名もサーバー側でまとめて書き換わる)
  const handleRenameDepartment = async () => {
    const dept = renameTarget;
    const name = renameValue.trim();
    if (!dept || !name || renaming) return;
    if (name === dept.name) { setRenameTarget(null); return; }
    if (name.length > 30) { kwToast('部門名は30文字以内で入力してください', 'error'); return; }
    if (departments.some(d => d.name === name && d.id !== dept.id)) { kwToast('同じ名前の部門がすでにあります', 'error'); return; }
    try {
      setRenaming(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) { kwToast('ログインセッションが切れています', 'error'); return; }
      const res = await fetch(`${apiBase}/organizations/${organizationId}/department-list/${dept.id}`, {
        method: 'PUT',
        headers: { 'Authorization': `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const result = await res.json().catch(() => ({}));
      if (!res.ok) { kwToast(result.error || '部門名の変更に失敗しました', 'error'); return; }
      if (selectedDept === dept.name) setSelectedDept(name);
      setRenameTarget(null);
      kwToast(`「${dept.name}」を「${name}」に変更しました`);
      await fetchData();
      try { window.dispatchEvent(new CustomEvent('memberDepartmentsUpdated')); } catch {}
    } catch (e) {
      console.error('[Department] rename error:', e);
      kwToast('部門名の変更に失敗しました', 'error');
    } finally {
      setRenaming(false);
    }
  };

  // 部門作成
  const handleCreateDepartment = async () => {
    const name = newDeptName.trim();
    if (!name) return;
    if (name.length > 30) {
      kwToast('部門名は30文字以内で入力してください', 'error');
      return;
    }
    if (departments.some(d => d.name === name)) {
      kwToast('同じ名前の部門がすでにあります', 'error');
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
        kwToast(result.error || '部門の作成に失敗しました', 'error');
        return;
      }
      setNewDeptName('');
      setShowCreateModal(false);
      kwToast(`「${name}」を作成しました`);
      await fetchData();
      try { window.dispatchEvent(new CustomEvent('memberDepartmentsUpdated')); } catch {}
    } catch (e) {
      console.error('[Department] create error:', e);
      kwToast('部門の作成に失敗しました', 'error');
    } finally {
      setCreating(false);
    }
  };

  // 部門削除
  const handleDeleteDepartment = async (dept: DepartmentItem) => {
    setConfirmDeleteDept(null);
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
        kwToast(result.error || '部門の削除に失敗しました', 'error');
        return;
      }
      if (selectedDept === dept.name) setSelectedDept(null);
      kwToast(`「${dept.name}」を削除しました`);
      await fetchData();
      try { window.dispatchEvent(new CustomEvent('memberDepartmentsUpdated')); } catch {}
    } catch (e) {
      console.error('[Department] delete error:', e);
      kwToast('部門の削除に失敗しました', 'error');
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
        kwToast(result.error || '部門の更新に失敗しました', 'error');
        // 失敗時はリロード
        await fetchData();
      } else {
        const who = members.find(m => m.id === userId)?.name || 'メンバー';
        kwToast(isCurrent ? `${who}さんを${dept}から外しました` : `${who}さんを${dept}に入れました`);
        // 他画面 (useMemberFilter 等) のキャッシュ更新を促す
        try {
          window.dispatchEvent(new CustomEvent('memberDepartmentsUpdated'));
        } catch {}
      }
    } catch (e) {
      console.error('[Department] toggle error:', e);
      kwToast('部門の更新に失敗しました', 'error');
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
      <div className="kw kw-enter" style={isPc ? pcWide(root) : root}>
        {isPc ? (
          <PcPageHead title="部門管理" backLabel={backLabel} onBack={onBack}>
            {isAdmin && departments.length > 0 && (
              <button type="button" className="kw-btn is-secondary" style={{ background: 'var(--kw-surface)', color: 'var(--kw-ng)' }} onClick={() => setShowDeleteModal(true)}><Trash2 />部門を削除</button>
            )}
            {isAdmin && (
              <button type="button" className="kw-btn is-primary" onClick={() => { setNewDeptName(''); setShowCreateModal(true); }}><Plus />部門を作成</button>
            )}
          </PcPageHead>
        ) : (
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
        )}

        <main className="kw-body" style={{ gap: 16 }}>
          {!isPc && <p className="kw-sub kw-ellip" style={{ padding: '0 4px' }}>{organizationName}</p>}

          {/* 部門選択 */}
          <section className="kw-sec">
            <div className="kw-sec-h">
              <h2>部門を選択</h2>
              {isAdmin && !isPc && (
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
                <h2 className="kw-ellip" style={{ minWidth: 0 }}>{selectedDept}</h2>
                <span className="kw-pill is-info" style={{ flex: 'none' }}>{deptCountMap.get(selectedDept) || 0}人</span>
                {isAdmin && (() => {
                  const d = departments.find(x => x.name === selectedDept);
                  return d ? (
                    <button type="button" className="kw-btn is-secondary is-sm" style={{ background: 'var(--kw-surface)', marginLeft: 'auto', flex: 'none' }} onClick={() => { setRenameValue(d.name); setRenameTarget(d); }}>
                      <Pencil />名前を変更
                    </button>
                  ) : null;
                })()}
              </div>

              <MemberSearchInput value={searchQuery} onChange={setSearchQuery} placeholder="名前で検索..." />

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

      {/* 部門名の変更シート */}
      {renameModal.render && createPortal(
        <div className={`kw${renameModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 200, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={renameModal.requestClose} disabled={renaming} />
          <div className="kw-sheet" style={sheetStyle}>
            <span className="kw-grab" />
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <h2 style={{ flex: 1 }}>部門名を変更</h2>
              <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={renameModal.requestClose} disabled={renaming}><X /></button>
            </div>
            <div className="kw-field">
              <div className="kw-label">新しい部門名</div>
              <input
                type="text"
                className="kw-input"
                value={renameValue}
                onChange={(e) => setRenameValue(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) handleRenameDepartment(); }}
                maxLength={30}
                autoFocus
              />
              <div className="kw-hint">メンバーの所属や、ボード・案件の部門名も新しい名前に変わります。</div>
            </div>
            <button
              className="kw-btn is-primary is-block"
              onClick={handleRenameDepartment}
              disabled={renaming || !renameValue.trim() || renameValue.trim() === renameTarget?.name}
            >
              {renaming && <Loader2 className="animate-spin" />}
              変更する
            </button>
          </div>
        </div>, document.body)}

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
                          onClick={() => setConfirmDeleteDept(dept)}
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
      <ConfirmDialog
        isOpen={!!confirmDeleteDept}
        title="部門を削除しますか"
        message={confirmDeleteDept ? ((deptCountMap.get(confirmDeleteDept.name) || 0) > 0
          ? `「${confirmDeleteDept.name}」を削除します。所属している${deptCountMap.get(confirmDeleteDept.name)}人の割り当ても外れます。`
          : `「${confirmDeleteDept.name}」を削除します。`) : ''}
        confirmText="削除する"
        danger
        onConfirm={() => { if (confirmDeleteDept) handleDeleteDepartment(confirmDeleteDept); }}
        onCancel={() => setConfirmDeleteDept(null)}
      />
    </div>
  );
}
