import React, { useState, useEffect, useMemo } from 'react';
import { Users, Shield, Trash2, Activity, ArrowLeft, Loader2, User, Briefcase, Check, X, Building2, ChevronRight, Filter, Wallet, Search } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { ConfirmDialog } from './ConfirmDialog';
import { useBackButtonClose } from '../hooks/useBackButtonClose';
import { UserProfile } from './UserProfile';
import { DepartmentManagement } from './DepartmentManagement';
import { getCached, endpoints } from '../utils/dataCache';

interface Member {
  id: string;
  name: string;
  email: string;
  role: 'admin' | 'member' | 'accountant' | 'secretary';
  busynessLevel: number;
  joinedDate: string;
  profileImageUrl?: string;
  position?: string;
}

interface MemberManagementProps {
  organizationName: string;
  organizationId: string;
  currentUser: string;
  currentUserId: string;
  currentUserRole: 'admin' | 'member' | 'accountant' | 'secretary';
  onBack: () => void;
  onModalOpenChange?: (open: boolean) => void;
}

export function MemberManagement({
  organizationName,
  organizationId,
  currentUser,
  currentUserId,
  currentUserRole,
  onBack,
  onModalOpenChange,
}: MemberManagementProps) {
  const [members, setMembers] = useState<Member[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // 権限変更確認ダイアログ用の状態
  const [showRoleConfirm, setShowRoleConfirm] = useState(false);
  const [roleChangeTarget, setRoleChangeTarget] = useState<{ id: string; name: string; newRole: 'admin' | 'member' | 'accountant' | 'secretary' } | null>(null);
  const [isChangingRole, setIsChangingRole] = useState(false);

  // 役職編集用の状態
  const [editingPositionId, setEditingPositionId] = useState<string | null>(null);
  const [editingPositionValue, setEditingPositionValue] = useState<string>('');
  const [isSavingPosition, setIsSavingPosition] = useState(false);

  // プロフィール表示用の状態
  const [selectedMember, setSelectedMember] = useState<{ id: string; name: string } | null>(null);

  // 部門管理画面表示用
  const [showDepartmentManagement, setShowDepartmentManagement] = useState(false);

  // 戻るボタンで部門管理画面 / メンバー詳細画面を閉じる
  useBackButtonClose(showDepartmentManagement, () => setShowDepartmentManagement(false));
  useBackButtonClose(!!selectedMember, () => setSelectedMember(null));

  // 部門管理画面/メンバー詳細表示中はタブバーを非表示にする (Dashboard 経由)
  useEffect(() => {
    onModalOpenChange?.(showDepartmentManagement || !!selectedMember);
  }, [showDepartmentManagement, selectedMember, onModalOpenChange]);

  useEffect(() => {
    return () => onModalOpenChange?.(false);
  }, [onModalOpenChange]);

  // 部門所属マップ（user_id -> department[]）
  const [departmentMap, setDepartmentMap] = useState<Map<string, string[]>>(new Map());
  // この団体に登録されている部門名リスト（順序保持）
  const [departments, setDepartments] = useState<string[]>([]);

  // 部門が登録されている団体か（全団体共通）
  const hasDepartments = departments.length > 0;

  // 絞り込みフィルタ (部門が登録されている団体のみ)
  // - filterDepartment: '' = すべて / '__none__' = 未所属 / 部門名 = 該当部門のみ
  // - filterRole: '' = すべて / 'admin' / 'accountant' / 'member' のいずれか
  const [filterDepartment, setFilterDepartment] = useState<string>('');
  const [filterRole, setFilterRole] = useState<string>('');
  // 名前検索 (全団体共通)
  const [filterName, setFilterName] = useState<string>('');

  const getBusynessLabel = (level: number) => {
    const labels = ['とても余裕', '余裕', '普通', '忙しい', 'とても忙しい'];
    return labels[level - 1] || '普通';
  };

  const getBusynessColor = (level: number) => {
    const colors = [
      'from-green-400 to-green-600',
      'from-blue-400 to-blue-600',
      'from-yellow-400 to-yellow-600',
      'from-orange-400 to-orange-600',
      'from-red-400 to-red-600',
    ];
    return colors[level - 1] || colors[2];
  };

  // メンバー一覧を取得 (直接 Supabase 経由 + public_user_profiles ビューと結合)
  useEffect(() => {
    const fetchMembers = async () => {
      try {
        const supabase = createClient();

        // 1. 団体メンバー一覧
        const { data: memberRows, error: memberErr } = await supabase
          .from('organization_members')
          .select('id, user_id, role, position, joined_at')
          .eq('organization_id', organizationId);
        if (memberErr) throw memberErr;

        // 2. プロフィール情報を一括取得
        const userIds = (memberRows || []).map((m: any) => m.user_id);
        let profileMap = new Map<string, any>();
        if (userIds.length > 0) {
          const { data: profiles } = await supabase
            .from('public_user_profiles')
            .select('id, email, name, profile_image_url, busyness_level')
            .in('id', userIds);
          for (const p of profiles || []) profileMap.set(p.id, p);
        }

        const enrichedMembers: Member[] = (memberRows || []).map((m: any) => {
          const p = profileMap.get(m.user_id) || {};
          return {
            id: m.user_id,
            name: p.name || 'Unknown',
            email: p.email || '',
            role: m.role,
            busynessLevel: p.busyness_level ?? 3,
            joinedDate: m.joined_at,
            profileImageUrl: p.profile_image_url || undefined,
            position: m.position || '',
          };
        });

        // 忙しさは KV 保存のため public_user_profiles には反映されない
        // (一覧が全員「普通」になる原因)。団体メンバーAPI(KVのbusynessを返す)で上書き。
        const applyBusyness = (list: Member[], apiMembers: any[]): Member[] => {
          const byId = new Map<string, number>();
          (apiMembers || []).forEach((am: any) => { if (am?.id) byId.set(am.id, am.busynessLevel ?? 3); });
          return list.map(m => ({ ...m, busynessLevel: byId.get(m.id) ?? m.busynessLevel }));
        };
        const cachedMembers = getCached<any>(endpoints.organizationMembers(organizationId));
        setMembers(cachedMembers?.members ? applyBusyness(enrichedMembers, cachedMembers.members) : enrichedMembers);
        // 最新の busyness を取得して上書き
        (async () => {
          try {
            const { data: { session } } = await supabase.auth.getSession();
            if (!session) return;
            const res = await fetch(endpoints.organizationMembers(organizationId), {
              headers: { Authorization: `Bearer ${session.access_token}` },
            });
            const r = await res.json();
            if (res.ok && r.success && Array.isArray(r.members)) {
              setMembers(prev => applyBusyness(prev, r.members));
            }
          } catch { /* ignore */ }
        })();

        // 3. 部門リスト（定義）と所属情報を取得（全団体共通）
        try {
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
          setDepartments((listRes.data || []).map((r: any) => r.name as string));
          const map = new Map<string, string[]>();
          for (const a of (assignRes.data || []) as { user_id: string; department: string }[]) {
            const arr = map.get(a.user_id) || [];
            arr.push(a.department);
            map.set(a.user_id, arr);
          }
          setDepartmentMap(map);
        } catch (e) {
          console.error('[MemberMgmt] fetch departments error:', e);
        }
      } catch (err) {
        console.error('Fetch members error:', err);
        setError('メンバーの取得に失敗しました');
      } finally {
        setLoading(false);
      }
    };

    fetchMembers();
  }, [organizationId, showDepartmentManagement]);

  // 権限変更の確認ダイアログを表示
  const handleChangeRole = (memberId: string, newRole: 'admin' | 'member' | 'accountant' | 'secretary') => {
    if (currentUserRole !== 'admin') {
      alert('権限の変更は管理者のみが行えます');
      return;
    }

    const member = members.find(m => m.id === memberId);
    if (!member) return;

    if (member.role === newRole) return;

    setRoleChangeTarget({ id: memberId, name: member.name, newRole });
    setShowRoleConfirm(true);
  };

  // 権限変更を実行
  const executeRoleChange = async () => {
    if (!roleChangeTarget) return;

    setIsChangingRole(true);

    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();

      if (!session?.access_token) {
        alert('ログインセッションが切れています');
        return;
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/members/${roleChangeTarget.id}`,
        {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${session.access_token}`,
          },
          body: JSON.stringify({ role: roleChangeTarget.newRole }),
        }
      );

      const result = await response.json();

      if (response.ok) {
        setMembers(members.map(m =>
          m.id === roleChangeTarget.id ? { ...m, role: roleChangeTarget.newRole } : m
        ));
        const roleLabelMap: Record<string, string> = { admin: '管理者', member: '一般メンバー', accountant: '会計', secretary: '書記' };
        alert(`${roleChangeTarget.name}さんの役割を${roleLabelMap[roleChangeTarget.newRole]}に変更しました`);
      } else {
        alert(`エラー: ${result.error}`);
      }
    } catch (err) {
      console.error('Toggle role error:', err);
      alert('役割の変更に失敗しました');
    } finally {
      setIsChangingRole(false);
      setShowRoleConfirm(false);
      setRoleChangeTarget(null);
    }
  };

  // 権限変更をキャンセル
  const cancelRoleChange = () => {
    setShowRoleConfirm(false);
    setRoleChangeTarget(null);
  };

  // 役職編集開始
  const startEditingPosition = (member: Member) => {
    setEditingPositionId(member.id);
    setEditingPositionValue(member.position || '');
  };

  // 役職編集キャンセル
  const cancelEditingPosition = () => {
    setEditingPositionId(null);
    setEditingPositionValue('');
  };

  // 役職保存
  const savePosition = async (memberId: string) => {
    setIsSavingPosition(true);
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();

      if (!session?.access_token) {
        alert('ログインセッションが切れています');
        return;
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/members/${memberId}/position`,
        {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${session.access_token}`,
          },
          body: JSON.stringify({ position: editingPositionValue.trim() }),
        }
      );

      const result = await response.json();

      if (response.ok && result.success) {
        setMembers(members.map(m =>
          m.id === memberId ? { ...m, position: editingPositionValue.trim() } : m
        ));
        setEditingPositionId(null);
        setEditingPositionValue('');
      } else {
        alert(result.error || '役職の更新に失敗しました');
      }
    } catch (err) {
      console.error('Save position error:', err);
      alert('役職の更新に失敗しました');
    } finally {
      setIsSavingPosition(false);
    }
  };

  const handleDeleteMember = async (memberId: string, memberName: string) => {
    if (currentUserRole !== 'admin' && memberId !== currentUserId) {
      alert('メンバーの削除は管理者のみが行えます');
      return;
    }

    const confirmMessage = memberId === currentUserId
      ? `${organizationName}から退出しますか？`
      : `${memberName}さんを${organizationName}から削除しますか？`;

    if (!confirm(confirmMessage)) return;

    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();

      if (!session?.access_token) {
        alert('ログインセッションが切れています');
        return;
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/members/${memberId}`,
        {
          method: 'DELETE',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();

      if (response.ok) {
        setMembers(members.filter(m => m.id !== memberId));
        if (memberId === currentUserId) {
          alert(`${organizationName}から退出しました`);
          onBack();
        } else {
          alert(`${memberName}さんを削除しました`);
        }
      } else {
        alert(`エラー: ${result.error}`);
      }
    } catch (err) {
      console.error('Delete member error:', err);
      alert('メンバーの削除に失敗しました');
    }
  };

  const adminCount = members.filter(m => m.role === 'admin').length;
  const memberCount = members.filter(m => m.role === 'member').length;
  const accountantCount = members.filter(m => m.role === 'accountant').length;

  // 利用可能な部門一覧 (団体に登録された部門リストの順序を使用)
  const availableDepartments = useMemo(() => {
    return departments;
  }, [departments]);

  // 絞り込み後のメンバー
  // - 名前検索は全団体で有効 (部分一致・大小無視)
  // - 部門 / 権限フィルタは部門が登録されている団体のみ
  const filteredMembers = useMemo(() => {
    const nameQuery = filterName.trim().toLowerCase();
    return members.filter(m => {
      // 名前検索 (部分一致)
      if (nameQuery) {
        const name = (m.name || '').toLowerCase();
        if (!name.includes(nameQuery)) return false;
      }
      // 部門が登録されている団体の追加フィルタ
      if (hasDepartments) {
        if (filterDepartment) {
          const userDepts = departmentMap.get(m.id) || [];
          if (filterDepartment === '__none__') {
            if (userDepts.length > 0) return false;
          } else {
            if (!userDepts.includes(filterDepartment)) return false;
          }
        }
        if (filterRole) {
          if (m.role !== filterRole) return false;
        }
      }
      return true;
    });
  }, [members, departmentMap, filterDepartment, filterRole, filterName, hasDepartments]);

  const isFiltering = !!filterName || (hasDepartments && (!!filterDepartment || !!filterRole));

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <div className="text-center">
          <Loader2 className="w-8 h-8 animate-spin text-indigo-600 mx-auto mb-2" />
          <p className="text-gray-600">メンバー情報を読み込み中...</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="bg-white rounded-2xl shadow-lg p-6">
        <button
          onClick={onBack}
          className="flex items-center gap-2 text-gray-600 hover:text-gray-900 mb-4 transition-colors"
        >
          <ArrowLeft className="w-5 h-5" />
          ダッシュボードに戻る
        </button>
        <div className="text-center py-8">
          <p className="text-red-600">{error}</p>
        </div>
      </div>
    );
  }

  // プロフィール画面を表示
  if (selectedMember) {
    return (
      <UserProfile
        userId={selectedMember.id}
        userName={selectedMember.name}
        departments={departmentMap.get(selectedMember.id) || []}
        onBack={() => setSelectedMember(null)}
      />
    );
  }

  // 部門管理画面表示時
  if (showDepartmentManagement) {
    return (
      <DepartmentManagement
        organizationId={organizationId}
        organizationName={organizationName}
        currentUserRole={currentUserRole}
        onBack={() => setShowDepartmentManagement(false)}
      />
    );
  }

  return (
    <div className="space-y-6">
      {/* ヘッダー */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <button
          onClick={onBack}
          className="flex items-center gap-2 text-gray-600 hover:text-gray-900 mb-4 transition-colors"
        >
          <ArrowLeft className="w-5 h-5" />
          ダッシュボードに戻る
        </button>
        <div className="flex flex-col gap-4">
          <div>
            <h2 className="text-gray-900">メンバー管理</h2>
            <p className="text-gray-600 mt-1 text-sm sm:text-base">
              {organizationName}のメンバーを管理
            </p>
          </div>

          {/* 管理者のみ部門管理ボタンを表示（全団体共通） */}
          {currentUserRole === 'admin' && (
            <button
              onClick={() => setShowDepartmentManagement(true)}
              className="group flex items-center gap-3 w-full sm:w-auto px-4 py-3 bg-purple-50 hover:bg-purple-100 border-2 border-purple-200 hover:border-purple-400 rounded-xl transition-all text-left"
            >
              <div className="w-10 h-10 bg-purple-200 rounded-lg flex items-center justify-center flex-shrink-0">
                <Building2 className="w-5 h-5 text-purple-700" />
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-sm font-bold text-purple-900">部門管理</p>
                <p className="text-xs text-purple-700 mt-0.5">部門の作成・所属の管理</p>
              </div>
              <ChevronRight className="w-5 h-5 text-purple-600 group-hover:translate-x-0.5 transition-transform flex-shrink-0" />
            </button>
          )}

          <p className="text-xs text-gray-500">
            招待コード・招待リンクは設定画面から生成できます
          </p>
        </div>
      </div>

      {/* 統計情報 (コンパクト横並びチップ)
         旧 3 列カードはスペースを取りすぎていたため、1 行に圧縮。
         会計権限のカウントも追加。 */}
      <div className="bg-white rounded-xl shadow-md px-3 py-2.5 sm:px-4 sm:py-3 flex items-center justify-around gap-2 sm:gap-3 flex-wrap">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-7 h-7 sm:w-8 sm:h-8 bg-blue-100 rounded-lg flex items-center justify-center flex-shrink-0">
            <Users className="w-4 h-4 text-blue-600" />
          </div>
          <div className="leading-tight">
            <p className="text-[10px] sm:text-xs text-gray-500">総メンバー</p>
            <p className="text-base sm:text-lg font-semibold text-gray-900">{members.length}</p>
          </div>
        </div>

        <div className="w-px h-8 bg-gray-200" aria-hidden />

        <div className="flex items-center gap-2 min-w-0">
          <div className="w-7 h-7 sm:w-8 sm:h-8 bg-purple-100 rounded-lg flex items-center justify-center flex-shrink-0">
            <Shield className="w-4 h-4 text-purple-600" />
          </div>
          <div className="leading-tight">
            <p className="text-[10px] sm:text-xs text-gray-500">管理者</p>
            <p className="text-base sm:text-lg font-semibold text-gray-900">{adminCount}</p>
          </div>
        </div>

        <div className="w-px h-8 bg-gray-200" aria-hidden />

        <div className="flex items-center gap-2 min-w-0">
          <div className="w-7 h-7 sm:w-8 sm:h-8 bg-amber-100 rounded-lg flex items-center justify-center flex-shrink-0">
            <Wallet className="w-4 h-4 text-amber-600" />
          </div>
          <div className="leading-tight">
            <p className="text-[10px] sm:text-xs text-gray-500">会計</p>
            <p className="text-base sm:text-lg font-semibold text-gray-900">{accountantCount}</p>
          </div>
        </div>

        <div className="w-px h-8 bg-gray-200" aria-hidden />

        <div className="flex items-center gap-2 min-w-0">
          <div className="w-7 h-7 sm:w-8 sm:h-8 bg-green-100 rounded-lg flex items-center justify-center flex-shrink-0">
            <Users className="w-4 h-4 text-green-600" />
          </div>
          <div className="leading-tight">
            <p className="text-[10px] sm:text-xs text-gray-500">一般</p>
            <p className="text-base sm:text-lg font-semibold text-gray-900">{memberCount}</p>
          </div>
        </div>
      </div>

      {/* メンバーリスト */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <div className="flex items-center justify-between gap-2 mb-3 flex-wrap">
          <h3 className="text-gray-900">
            メンバー一覧
            {isFiltering && (
              <span className="ml-2 text-sm text-gray-500 font-normal">
                {filteredMembers.length} / {members.length}件
              </span>
            )}
          </h3>
        </div>

        {/* 名前検索 (全団体共通)
           注:
           - プリコンパイル済み Tailwind に pl-9 / pr-9 / pr-10 が含まれていない
             ため、左は pl-10 クラス、右パディングはインラインスタイルで指定する。
           - font-size を 16px (1rem) にしているのは iOS Safari の入力フォーカス時
             自動ズームを防ぐため。Safari は 16px 未満の input にフォーカスすると
             視認性のためにビューポートをズームしてしまう。 */}
        <div className="relative mb-3">
          <Search className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={filterName}
            onChange={(e) => setFilterName(e.target.value)}
            placeholder="名前で検索"
            className="w-full pl-10 py-2 border border-gray-200 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
            style={{
              paddingRight: filterName ? '2.5rem' : '0.75rem',
              fontSize: '16px',
            }}
          />
          {filterName && (
            <button
              type="button"
              onClick={() => setFilterName('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-gray-400 hover:text-gray-600 rounded"
              aria-label="検索をクリア"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        {/* 絞り込みフィルタ (部門が登録されている団体のみ) */}
        {hasDepartments && (
          <div className="mb-4 p-3 bg-purple-50 border border-purple-100 rounded-lg">
            <div className="flex items-center gap-2 mb-2">
              <Filter className="w-4 h-4 text-purple-600" />
              <span className="text-sm font-bold text-purple-900">絞り込み</span>
              {(filterDepartment || filterRole) && (
                <button
                  type="button"
                  onClick={() => { setFilterDepartment(''); setFilterRole(''); }}
                  className="ml-auto text-xs text-purple-700 hover:text-purple-900 underline"
                >
                  クリア
                </button>
              )}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {/* 部門フィルタ */}
              <div>
                <label className="block text-xs text-gray-600 mb-1">部門</label>
                <select
                  value={filterDepartment}
                  onChange={(e) => setFilterDepartment(e.target.value)}
                  className="w-full px-3 py-2 border-2 border-gray-200 rounded-lg text-sm bg-white focus:border-purple-400 focus:outline-none"
                >
                  <option value="">すべての部門</option>
                  {availableDepartments.map(d => (
                    <option key={d} value={d}>{d}</option>
                  ))}
                  <option value="__none__">部門未所属</option>
                </select>
              </div>
              {/* 権限フィルタ */}
              <div>
                <label className="block text-xs text-gray-600 mb-1">権限</label>
                <select
                  value={filterRole}
                  onChange={(e) => setFilterRole(e.target.value)}
                  className="w-full px-3 py-2 border-2 border-gray-200 rounded-lg text-sm bg-white focus:border-purple-400 focus:outline-none"
                >
                  <option value="">すべての権限</option>
                  <option value="admin">管理者</option>
                  <option value="accountant">会計</option>
                  <option value="secretary">書記</option>
                  <option value="member">一般メンバー</option>
                </select>
              </div>
            </div>
          </div>
        )}

        {members.length === 0 ? (
          <p className="text-center text-gray-500 py-8">
            メンバーがいません
          </p>
        ) : filteredMembers.length === 0 ? (
          <div className="text-center py-8">
            <p className="text-gray-500 text-sm">条件に一致するメンバーが見つかりません</p>
            <button
              type="button"
              onClick={() => { setFilterDepartment(''); setFilterRole(''); setFilterName(''); }}
              className="mt-2 text-sm text-purple-700 hover:text-purple-900 underline"
            >
              絞り込みをクリア
            </button>
          </div>
        ) : (
          <div className="space-y-4">
            {filteredMembers.map((member) => (
              <div
                key={member.id}
                className="border-2 border-gray-200 rounded-lg p-4 hover:border-blue-300 transition-colors cursor-pointer"
                onClick={() => setSelectedMember({ id: member.id, name: member.name })}
              >
                <div className="flex flex-col lg:flex-row lg:items-center gap-4">
                  {/* プロフィール画像 */}
                  <div className="flex-shrink-0">
                    {member.profileImageUrl ? (
                      <img
                        src={member.profileImageUrl}
                        alt={member.name}
                        className="w-12 h-12 rounded-full object-cover"
                      />
                    ) : (
                      <div className="w-12 h-12 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-full flex items-center justify-center">
                        <User className="w-6 h-6 text-white" />
                      </div>
                    )}
                  </div>

                  {/* メンバー情報 */}
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-2">
                      <h4 className="text-gray-900">{member.name}</h4>
                      {member.id === currentUserId && (
                        <span className="px-2 py-1 bg-blue-100 text-blue-700 rounded text-xs">
                          あなた
                        </span>
                      )}
                      <span
                        className={`px-2 py-1 rounded text-xs ${
                          member.role === 'admin'
                            ? 'bg-purple-100 text-purple-700'
                            : member.role === 'accountant'
                            ? 'bg-emerald-100 text-emerald-700'
                            : member.role === 'secretary'
                            ? 'bg-blue-100 text-blue-700'
                            : 'bg-gray-100 text-gray-700'
                        }`}
                      >
                        {member.role === 'admin' ? '管理者' : member.role === 'accountant' ? '会計' : member.role === 'secretary' ? '書記' : '一般'}
                      </span>
                    </div>
                    <p className="text-gray-600 text-sm mb-2">{member.email}</p>

                    {/* 役職表示・編集 */}
                    <div className="flex items-center gap-2 mb-2" onClick={(e) => e.stopPropagation()}>
                      <Briefcase className="w-4 h-4 text-gray-400" />
                      {editingPositionId === member.id ? (
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            value={editingPositionValue}
                            onChange={(e) => setEditingPositionValue(e.target.value)}
                            className="px-2 py-1 text-sm border border-gray-300 rounded focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                            placeholder="役職名を入力"
                            autoFocus
                          />
                          <button
                            onClick={() => savePosition(member.id)}
                            disabled={isSavingPosition}
                            className="p-1 text-green-600 hover:bg-green-50 rounded transition-colors"
                            title="保存"
                          >
                            {isSavingPosition ? (
                              <Loader2 className="w-4 h-4 animate-spin" />
                            ) : (
                              <Check className="w-4 h-4" />
                            )}
                          </button>
                          <button
                            onClick={cancelEditingPosition}
                            disabled={isSavingPosition}
                            className="p-1 text-gray-600 hover:bg-gray-100 rounded transition-colors"
                            title="キャンセル"
                          >
                            <X className="w-4 h-4" />
                          </button>
                        </div>
                      ) : (
                        <div className="flex items-center gap-2">
                          <span className="text-gray-600 text-sm">
                            {member.position || '一般メンバー'}
                          </span>
                          {currentUserRole === 'admin' && (
                            <button
                              onClick={() => startEditingPosition(member)}
                              className="text-blue-500 hover:text-blue-700 text-xs underline"
                            >
                              編集
                            </button>
                          )}
                        </div>
                      )}
                    </div>

                    <p className="text-gray-500 text-xs">
                      参加日: {new Date(member.joinedDate).toLocaleDateString('ja-JP')}
                    </p>

                    {/* 所属部門バッジ */}
                    {hasDepartments && (departmentMap.get(member.id) || []).length > 0 && (
                      <div className="flex flex-wrap gap-1 mt-1.5">
                        {(departmentMap.get(member.id) || []).map(dept => (
                          <span
                            key={dept}
                            className="inline-flex items-center gap-0.5 text-[10px] px-1.5 py-0.5 bg-purple-100 text-purple-700 rounded font-medium"
                          >
                            <Building2 className="w-2.5 h-2.5" />
                            {dept}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* 忙しさメーター */}
                  <div className="flex-shrink-0">
                    <div className="flex items-center gap-2">
                      <Activity className="w-4 h-4 text-gray-500" />
                      <span className="text-gray-600 text-sm">忙しさ:</span>
                      <span
                        className={`px-3 py-1 bg-gradient-to-r ${getBusynessColor(
                          member.busynessLevel
                        )} text-white rounded-lg text-sm shadow-sm`}
                      >
                        {getBusynessLabel(member.busynessLevel)}
                      </span>
                    </div>
                  </div>

                  {/* アクション */}
                  <div className="flex flex-wrap gap-2" onClick={(e) => e.stopPropagation()}>
                    {currentUserRole === 'admin' && member.id !== currentUserId && (
                      <select
                        value={member.role}
                        onChange={(e) => handleChangeRole(member.id, e.target.value as 'admin' | 'member' | 'accountant' | 'secretary')}
                        className="px-3 py-1 border-2 border-purple-500 text-purple-500 rounded-lg hover:bg-purple-50 transition-colors text-sm bg-white"
                      >
                        <option value="member">一般</option>
                        <option value="admin">管理者</option>
                        <option value="accountant">会計</option>
                        <option value="secretary">書記</option>
                      </select>
                    )}
                    {(currentUserRole === 'admin' || member.id === currentUserId) && (
                      <button
                        onClick={() => handleDeleteMember(member.id, member.name)}
                        className="p-2 text-red-600 hover:bg-red-50 rounded-lg transition-colors"
                        title={member.id === currentUserId ? '退出する' : 'メンバーを削除'}
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 権限変更確認ダイアログ */}
      <ConfirmDialog
        isOpen={showRoleConfirm}
        title="権限変更の確認"
        message={
          roleChangeTarget
            ? roleChangeTarget.newRole === 'admin'
              ? `${roleChangeTarget.name}さんを管理者に変更してよろしいですか？\n管理者はメンバーの追加・削除、権限変更などが可能になります。`
              : roleChangeTarget.newRole === 'accountant'
              ? `${roleChangeTarget.name}さんを会計担当に変更してよろしいですか？\n会計担当は予算項目・支出伺いの承認が可能になります。`
              : roleChangeTarget.newRole === 'secretary'
              ? `${roleChangeTarget.name}さんを書記に変更してよろしいですか？\n書記は議事録の編集と、議事録カテゴリの追加が可能になります。`
              : `${roleChangeTarget.name}さんを一般メンバーに変更してよろしいですか？\n現在の権限が削除されます。`
            : ''
        }
        confirmText={isChangingRole ? '変更中...' : '変更する'}
        cancelText="キャンセル"
        onConfirm={executeRoleChange}
        onCancel={cancelRoleChange}
      />
    </div>
  );
}
