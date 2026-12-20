import { usePcLayout } from '../hooks/usePcLayout';
import { PcPageHead, pcWide } from './PcPageHead';
import React, { useState, useEffect, useMemo, useRef, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import { Shield, Trash2, Loader2, Briefcase, Check, X, Building2, ChevronRight, ChevronLeft, Download, MoreHorizontal, LogOut, FileSpreadsheet } from 'lucide-react';
import { kwToast } from '../utils/kwToast';
import { saveXlsx, fileStamp } from '../utils/saveXlsx';
import { PcMenuButton } from './PcMenuButton';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { MemberSearchInput } from './MemberSearchInput';
import { memberMatchesQuery, useMemberStudentIds } from '../utils/memberSearch';
import { compareMemberName } from '../utils/profileSetup';
import { ConfirmDialog } from './ConfirmDialog';
import { useBackButtonClose } from '../hooks/useBackButtonClose';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { compareAcademic, academicRank } from '../utils/academicOrder';
import { UserProfile } from './UserProfile';
import { DepartmentManagement } from './DepartmentManagement';
import { getCached, endpoints, fetchSWR, MEMBERS_CHANGED_EVENT } from '../utils/dataCache';
import { fetchJoinRequests, decideJoinRequest, formatRequestedAt, JoinRequest } from '../utils/joinRequests';
import { withExplicitFiscalYear, type FiscalYearState } from './FiscalYear';

interface Member {
  id: string;
  name: string;
  email: string;
  role: 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager';
  busynessLevel: number;
  joinedDate: string;
  profileImageUrl?: string;
  position?: string;
  /** ふりがな (設定で入力した人だけ。団体メンバー API から) */
  nameKana?: string;
}

type Role = Member['role'];

/** 権限の呼び名と説明 (画面のどこでもこの呼び名を使う) */
const ROLE_INFO: Record<Role, { l: string; desc: string; pill: string }> = {
  admin: { l: '管理者', desc: 'メンバーの追加・削除、権限の変更など、団体のすべての管理ができます', pill: 'is-info' },
  accountant: { l: '会計', desc: '予算項目・支出伺いの承認ができます', pill: 'is-ok' },
  secretary: { l: '書記', desc: '議事録の編集と、議事録のカテゴリの追加ができます', pill: 'is-wait' },
  attendance_manager: { l: '出席管理', desc: '出席の訂正、出席マトリクスの出力、日程調整やスケジュールの管理ができます', pill: '' },
  member: { l: '一般', desc: '特別な権限はありません', pill: '' },
};
const ROLE_ORDER: Role[] = ['admin', 'accountant', 'secretary', 'attendance_manager', 'member'];

interface MemberManagementProps {
  organizationName: string;
  organizationId: string;
  currentUser: string;
  currentUserId: string;
  currentUserRole: 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager';
  onBack: () => void;
  /** 自分が団体から退出した後に呼ぶ (団体一覧から外して団体選択へ戻る) */
  onLeftOrganization?: () => void;
  onModalOpenChange?: (open: boolean) => void;
  /** 部門別メンバーなど別の画面が上に重なっているときは false (右側の詳細を出さない) */
  isActive?: boolean;
  /** いま見ている年度。出席マトリクスはこの年度の予定だけで集計する */
  fiscal?: FiscalYearState | null;
  /** 管理者: 管理者設定の「参加と招待」を開く */
  onOpenInvite?: () => void;
  /** 通知から開くメンバー (このメンバーのプロフィールを最初から出す) */
  initialMember?: { id: string; name: string } | null;
  onInitialMemberHandled?: () => void;
}

export function MemberManagement({
  organizationName,
  organizationId,
  currentUser,
  currentUserId,
  currentUserRole,
  onBack,
  onLeftOrganization,
  onModalOpenChange,
  onOpenInvite,
  isActive = true,
  fiscal,
  initialMember,
  onInitialMemberHandled,
}: MemberManagementProps) {
  const [members, setMembers] = useState<Member[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // 全イベント出席マトリクスのExcel出力は管理者に加え「一般メンバー(出席管理)」も可能
  const canExportMatrix = currentUserRole === 'admin' || currentUserRole === 'attendance_manager';
  const [showMatrixCustomize, setShowMatrixCustomize] = useState(false);
  const [matrixExporting, setMatrixExporting] = useState(false);
  const [matrixGroupBy, setMatrixGroupBy] = useState<'department' | 'grade' | 'academic' | 'none'>('none');
  const [matrixCols, setMatrixCols] = useState<{ position: boolean; grade: boolean; faculty: boolean; academic: boolean; course: boolean; living: boolean; dept: boolean; email: boolean }>({
    position: false, grade: false, faculty: false, academic: false, course: false, living: false, dept: false, email: false,
  });
  const [matrixEventScope, setMatrixEventScope] = useState<'ended' | 'all'>('ended');
  const [matrixOnlyWithParticipants, setMatrixOnlyWithParticipants] = useState(true);
  const [matrixSort, setMatrixSort] = useState<'grade' | 'academic' | 'name' | 'rateDesc' | 'rateAsc'>('grade');
  // 参加希望(担当外だが参加希望)のメンバーを△で表示するか
  const [matrixShowHopeful, setMatrixShowHopeful] = useState(true);
  // マトリクスのデータ（モーダルでイベント列を選択するために事前取得し、出力時に再利用）
  const [matrixData, setMatrixData] = useState<{ events: any[]; members: any[]; departments: string[]; fiscalYear: number | null } | null>(null);
  // 出席マトリクスで集計する年度 (年度を取れないあいだは null = サーバーの今の年度)
  const matrixYear = fiscal?.available ? fiscal.viewYear : null;
  const [matrixDataLoading, setMatrixDataLoading] = useState(false);
  // 列に含めないイベントID（空＝全イベントを列にする。既存の挙動を維持）
  const [matrixExcludedEventIds, setMatrixExcludedEventIds] = useState<string[]>([]);

  // まとめて操作 (管理者)
  const [selectMode, setSelectMode] = useState(false);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const [bulkSheet, setBulkSheet] = useState<null | 'dept' | 'role'>(null);
  const [bulkDeptMode, setBulkDeptMode] = useState<'add' | 'remove'>('add');
  const [bulkDepts, setBulkDepts] = useState<string[]>([]);
  const [bulkRole, setBulkRole] = useState<Member['role']>('member');
  const [bulkBusy, setBulkBusy] = useState<null | { done: number; total: number }>(null);
  const [bulkConfirm, setBulkConfirm] = useState<null | 'role' | 'delete'>(null);

  // 名簿の書き出し (管理者・出席管理)
  const [showRoster, setShowRoster] = useState(false);
  const [rosterScope, setRosterScope] = useState<'all' | 'filtered'>('all');
  const [rosterGroupBy, setRosterGroupBy] = useState<'none' | 'department' | 'grade' | 'role'>('none');
  const [rosterExporting, setRosterExporting] = useState(false);

  // 権限変更確認ダイアログ用の状態
  const [showRoleConfirm, setShowRoleConfirm] = useState(false);
  const [roleChangeTarget, setRoleChangeTarget] = useState<{ id: string; name: string; newRole: 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager' } | null>(null);
  const [isChangingRole, setIsChangingRole] = useState(false);

  // 役職編集用の状態
  const [editingPositionId, setEditingPositionId] = useState<string | null>(null);
  const [editingPositionValue, setEditingPositionValue] = useState<string>('');
  const [isSavingPosition, setIsSavingPosition] = useState(false);

  // プロフィール表示用の状態
  const [selectedMember, setSelectedMember] = useState<{ id: string; name: string; profileImageUrl?: string | null } | null>(null);
  // 一覧へ戻るときは戻る向きの動きにする
  const [listAnim, setListAnim] = useState<'kw-enter' | 'kw-back'>('kw-enter');
  const closeMemberDetail = () => { setListAnim('kw-back'); setSelectedMember(null); };

  // 削除・退出の確認
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  // 所属部門の変更 (詳細から)
  const [deptEditId, setDeptEditId] = useState<string | null>(null);
  const [deptDraft, setDeptDraft] = useState<string[]>([]);
  const [isSavingDepts, setIsSavingDepts] = useState(false);
  const lastDeptEditId = useRef<string | null>(null);
  if (deptEditId) lastDeptEditId.current = deptEditId;

  // 部門管理画面表示用
  const [showDepartmentManagement, setShowDepartmentManagement] = useState(false);

  // 戻るボタンで部門管理画面 / メンバー詳細画面を閉じる
  useBackButtonClose(showDepartmentManagement, () => setShowDepartmentManagement(false));
  useBackButtonClose(!!selectedMember, closeMemberDetail);
  // マトリクスのカスタマイズモーダル（開閉アニメーション＋戻るボタン対応）
  const matrixCustomizeModal = useAnimatedModal(showMatrixCustomize, () => setShowMatrixCustomize(false));
  const bulkDeptModal = useAnimatedModal(bulkSheet === 'dept', () => { if (!bulkBusy) setBulkSheet(null); });
  const bulkRoleModal = useAnimatedModal(bulkSheet === 'role', () => { if (!bulkBusy) setBulkSheet(null); });
  useBackButtonClose(selectMode, () => { setSelectMode(false); setCheckedIds(new Set()); });
  const rosterModal = useAnimatedModal(showRoster, () => { if (!rosterExporting) setShowRoster(false); });

  // 操作 / 権限変更 / 役職編集 / 部門変更の下から出る窓
  const [actionId, setActionId] = useState<string | null>(null);
  const [roleSheetId, setRoleSheetId] = useState<string | null>(null);
  const [roleDraft, setRoleDraft] = useState<Member['role']>('member');
  const deptSheet = useAnimatedModal(!!deptEditId, () => setDeptEditId(null));
  const actionSheet = useAnimatedModal(!!actionId, () => setActionId(null));
  const roleSheet = useAnimatedModal(!!roleSheetId, () => setRoleSheetId(null));
  const positionSheet = useAnimatedModal(editingPositionId !== null, () => { setEditingPositionId(null); setEditingPositionValue(''); });
  // 閉じるアニメーション中も中身を保つため、最後に開いた対象を覚えておく
  const lastActionId = useRef<string | null>(null);
  const lastRoleId = useRef<string | null>(null);
  const lastPositionId = useRef<string | null>(null);
  if (actionId) lastActionId.current = actionId;
  if (roleSheetId) lastRoleId.current = roleSheetId;
  if (editingPositionId) lastPositionId.current = editingPositionId;

  // メンバー詳細から戻ったときに一覧のスクロール位置を復元するための保持。
  const listRootRef = useRef<HTMLDivElement>(null);
  const savedScrollRef = useRef(0);
  const getScrollParent = (node: HTMLElement | null): HTMLElement | null => {
    let cur: HTMLElement | null = node?.parentElement || null;
    while (cur) {
      const oy = getComputedStyle(cur).overflowY;
      if ((oy === 'auto' || oy === 'scroll') && cur.scrollHeight > cur.clientHeight) return cur;
      cur = cur.parentElement;
    }
    return null;
  };
  const openMemberDetail = (m: { id: string; name: string; profileImageUrl?: string | null }) => {
    const sp = getScrollParent(listRootRef.current);
    savedScrollRef.current = sp ? sp.scrollTop : 0;
    setSelectedMember(m);
  };
  // 詳細を開いたまま別の人を選んだときは、履歴を増やさずに中身だけ差し替える
  const selectMember = (m: { id: string; name: string; profileImageUrl?: string | null }) => {
    if (selectedMember) setSelectedMember(m); else openMemberDetail(m);
  };
  // 通知から開いたとき: 一覧の読み込みを待たずにプロフィールを出す (名前・写真は分かり次第埋める)
  useEffect(() => {
    if (!initialMember?.id) return;
    const full = members.find(m => m.id === initialMember.id);
    openMemberDetail({ id: initialMember.id, name: full?.name || initialMember.name, profileImageUrl: full?.profileImageUrl });
    onInitialMemberHandled?.();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialMember?.id]);
  useEffect(() => {
    if (!selectedMember) return;
    const full = members.find(m => m.id === selectedMember.id);
    if (full && ((!selectedMember.name && full.name) || (!selectedMember.profileImageUrl && full.profileImageUrl))) {
      setSelectedMember({ id: full.id, name: full.name, profileImageUrl: full.profileImageUrl });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [members]);
  // 詳細→一覧に戻ったら、開く前のスクロール位置へ復元する。
  useLayoutEffect(() => {
    if (selectedMember) return;
    if (savedScrollRef.current <= 0) return;
    const sp = getScrollParent(listRootRef.current);
    if (sp) sp.scrollTop = savedScrollRef.current;
  }, [selectedMember]);

  // 部門管理画面/メンバー詳細表示中はタブバーを非表示にする (Dashboard 経由)
  useEffect(() => {
    onModalOpenChange?.(showDepartmentManagement || !!selectedMember || showMatrixCustomize || showRoster);
  }, [showDepartmentManagement, selectedMember, showMatrixCustomize, showRoster, onModalOpenChange]);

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

  // メンバー一覧を取得 (直接 Supabase 経由 + public_user_profiles ビューと結合)
  // 更新ボタン/プルダウン更新でメンバー一覧を再取得するためのトリガー
  const [memberRefreshTick, setMemberRefreshTick] = useState(0);
  useEffect(() => {
    const onRefresh = () => setMemberRefreshTick(t => t + 1);
    window.addEventListener('appRefresh', onRefresh);
    window.addEventListener(MEMBERS_CHANGED_EVENT, onRefresh);
    return () => {
      window.removeEventListener('appRefresh', onRefresh);
      window.removeEventListener(MEMBERS_CHANGED_EVENT, onRefresh);
    };
  }, []);

  // 参加の承認 (承認制の団体だけ、承認待ちの人がここに並ぶ。管理者のみ)
  const [joinRequests, setJoinRequests] = useState<JoinRequest[]>([]);
  const [joinBusyId, setJoinBusyId] = useState<string | null>(null);
  const [rejectTarget, setRejectTarget] = useState<JoinRequest | null>(null);
  useEffect(() => {
    if (currentUserRole !== 'admin') { setJoinRequests([]); return; }
    let alive = true;
    fetchJoinRequests(organizationId)
      .then(list => { if (alive) setJoinRequests(list); })
      .catch(e => console.warn('Fetch join requests failed:', e));
    return () => { alive = false; };
  }, [organizationId, currentUserRole, memberRefreshTick]);

  const handleDecideJoin = async (r: JoinRequest, decision: 'approve' | 'reject') => {
    setJoinBusyId(r.userId);
    try {
      await decideJoinRequest(organizationId, r.userId, decision);
      setJoinRequests(list => list.filter(x => x.userId !== r.userId));
      kwToast(decision === 'approve' ? `${r.name}さんの参加を承認しました` : `${r.name}さんの参加を見送りました`);
      if (decision === 'approve') setMemberRefreshTick(t => t + 1);
    } catch (e: any) {
      kwToast(e?.message || (decision === 'approve' ? '承認に失敗しました' : '見送りに失敗しました'), 'error');
      // ほかの管理者が対応済みなどで食い違ったときは一覧を取り直す
      fetchJoinRequests(organizationId).then(setJoinRequests).catch(() => {});
    } finally {
      setJoinBusyId(null);
      setRejectTarget(null);
    }
  };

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
        // ふりがな (public_user_profiles のブラウザ向けの列には無い) も同じ API から足す
        const applyBusyness = (list: Member[], apiMembers: any[]): Member[] => {
          const byId = new Map<string, number>();
          const kanaById = new Map<string, string>();
          (apiMembers || []).forEach((am: any) => {
            if (!am?.id) return;
            byId.set(am.id, am.busynessLevel ?? 3);
            if (typeof am.nameKana === 'string') kanaById.set(am.id, am.nameKana);
          });
          return list.map(m => ({ ...m, busynessLevel: byId.get(m.id) ?? m.busynessLevel, nameKana: kanaById.get(m.id) ?? m.nameKana }));
        };
        // getCached は CacheEntry({ data, timestamp }) を返すため .data.members を参照する。
        // ログイン時プリフェッチ済みなら busyness を即座に反映できる(「普通」表示のチラつき防止)。
        const cachedMembers = getCached<any>(endpoints.organizationMembers(organizationId));
        const cachedList = cachedMembers?.data?.members;
        setMembers(Array.isArray(cachedList) ? applyBusyness(enrichedMembers, cachedList) : enrichedMembers);
        // 最新の busyness を取得して上書き
        (async () => {
          try {
            const { data: { session } } = await supabase.auth.getSession();
            if (!session) return;
            // fetchSWR を通して端末の控えも書き換える (ダッシュボードのメンバー一覧=スケジュールの参加者などにも反映される)
            const r = await fetchSWR<any>(endpoints.organizationMembers(organizationId), {
              headers: { Authorization: `Bearer ${session.access_token}` },
            });
            if (r?.success && Array.isArray(r.members)) {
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
  }, [organizationId, showDepartmentManagement, memberRefreshTick]);

  // 権限変更の確認ダイアログを表示
  const handleChangeRole = (memberId: string, newRole: 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager') => {
    if (currentUserRole !== 'admin') {
      kwToast('権限の変更は管理者のみが行えます', 'error');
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
        kwToast('ログインセッションが切れています', 'error');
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
        const t = roleChangeTarget;
        setMembers(prev => prev.map(m => m.id === t.id ? { ...m, role: t.newRole } : m));
        kwToast(`${t.name}さんの権限を「${ROLE_INFO[t.newRole].l}」に変更しました`);
      } else {
        kwToast(result.error || '権限の変更に失敗しました', 'error');
      }
    } catch (err) {
      console.error('Toggle role error:', err);
      kwToast('権限の変更に失敗しました', 'error');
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
        kwToast('ログインセッションが切れています', 'error');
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
        const v = editingPositionValue.trim();
        setMembers(prev => prev.map(m => m.id === memberId ? { ...m, position: v } : m));
        setEditingPositionId(null);
        setEditingPositionValue('');
        kwToast('役職を保存しました');
      } else {
        kwToast(result.error || '役職の更新に失敗しました', 'error');
      }
    } catch (err) {
      console.error('Save position error:', err);
      kwToast('役職の更新に失敗しました', 'error');
    } finally {
      setIsSavingPosition(false);
    }
  };

  // 削除・退出は確認窓を出してから行う
  const handleDeleteMember = (memberId: string, memberName: string) => {
    if (currentUserRole !== 'admin' && memberId !== currentUserId) {
      kwToast('メンバーの削除は管理者のみが行えます', 'error');
      return;
    }
    setDeleteTarget({ id: memberId, name: memberName });
  };

  const executeDeleteMember = async () => {
    if (!deleteTarget || isDeleting) return;
    const { id: memberId, name: memberName } = deleteTarget;
    setIsDeleting(true);
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();

      if (!session?.access_token) {
        kwToast('ログインセッションが切れています', 'error');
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
        setMembers(prev => prev.filter(m => m.id !== memberId));
        setDeleteTarget(null);
        if (selectedMember?.id === memberId) closeMemberDetail();
        if (memberId === currentUserId) {
          kwToast(`${organizationName}から退出しました`);
          // 退出した団体のダッシュボードを開いたままにしない
          if (onLeftOrganization) onLeftOrganization();
          else onBack();
        } else {
          kwToast(`${memberName}さんを削除しました`);
        }
      } else {
        kwToast(result.error || 'メンバーの削除に失敗しました', 'error');
      }
    } catch (err) {
      console.error('Delete member error:', err);
      kwToast('メンバーの削除に失敗しました', 'error');
    } finally {
      setIsDeleting(false);
    }
  };

  // メンバーの所属部門を保存 (詳細の「部門を変更」から)
  const saveMemberDepartments = async () => {
    const userId = lastDeptEditId.current;
    if (!userId || isSavingDepts) return;
    setIsSavingDepts(true);
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) { kwToast('ログインセッションが切れています', 'error'); return; }
      const res = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/users/${userId}/departments`,
        {
          method: 'PUT',
          headers: { 'Authorization': `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ departments: deptDraft }),
        }
      );
      const result = await res.json().catch(() => ({}));
      if (!res.ok) { kwToast(result.error || '部門の更新に失敗しました', 'error'); return; }
      const saved: string[] = Array.isArray(result.departments) ? result.departments : deptDraft;
      setDepartmentMap(prev => { const next = new Map(prev); next.set(userId, saved); return next; });
      try { window.dispatchEvent(new CustomEvent('memberDepartmentsUpdated')); } catch {}
      setDeptEditId(null);
      kwToast('所属部門を保存しました');
    } catch (e) {
      console.error('Save member departments error:', e);
      kwToast('部門の更新に失敗しました', 'error');
    } finally {
      setIsSavingDepts(false);
    }
  };

  // ===== 全イベント出席マトリクスの Excel 出力 =====
  // 列が26を超えても安全な列レター生成（AA, AB...）。罫線等のセルアクセスは
  // 基本的に数値インデックス getCell(i) を使い、レターは mergeCells のみで使う。
  const colLetter = (n: number): string => {
    let s = '';
    while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
    return s;
  };

  // マトリクス用データを取得（イベント一覧＋メンバー＋部門）。モーダル表示時と出力時に使用。
  const loadMatrixData = async (resetSelection = false): Promise<{ events: any[]; members: any[]; departments: string[]; fiscalYear: number | null } | null> => {
    try {
      setMatrixDataLoading(true);
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) { kwToast('ログインセッションが切れています', 'error'); return null; }
      const res = await fetch(
        withExplicitFiscalYear(`https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/attendance-matrix`, fiscal),
        { headers: { Authorization: `Bearer ${session.access_token}` } },
      );
      const r = await res.json();
      if (!res.ok || !r.success) { kwToast(r.error || '出席データの取得に失敗しました', 'error'); return null; }
      const data = {
        events: r.events || [], members: r.members || [], departments: r.departments || [],
        fiscalYear: Number.isInteger(r.fiscalYear) ? r.fiscalYear as number : matrixYear,
      };
      setMatrixData(data);
      // モーダルを開いた時は既定で全イベント未選択にする（全て除外＝全イベントのidを除外集合へ）
      if (resetSelection) setMatrixExcludedEventIds((data.events || []).map((e: any) => e.id));
      return data;
    } catch (e) {
      console.error('[Matrix] load error:', e);
      kwToast('出席データの取得に失敗しました', 'error');
      return null;
    } finally {
      setMatrixDataLoading(false);
    }
  };

  // カスタマイズモーダルを開いたらイベント一覧を取得（列にするイベントの選択用・既定は全未選択）
  useEffect(() => {
    if (showMatrixCustomize) loadMatrixData(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showMatrixCustomize, matrixYear]);
  // 年度を切り替えたら、前の年度の出席データを使い回さない
  useEffect(() => { setMatrixData(null); }, [matrixYear]);

  const handleExportMatrix = async () => {
    if (matrixExporting) return;
    setMatrixExporting(true);
    try {
      const r = matrixData || await loadMatrixData();
      if (!r) return; // 取得失敗時は loadMatrixData 内でアラート済み
      const yearLabel = r.fiscalYear !== null ? `${r.fiscalYear}年度` : '';

      type Ev = { id: string; title: string; eventDate: string; startTime: string; endTime: string; ended: boolean; participantCount: number };
      type Mem = { id: string; name: string; email: string; role: string; position: string; grade: string; faculty: string; academicDepartment: string; course: string; livingSituation: string; departments: string[]; cells: Record<string, string> };
      const allEvents: Ev[] = r.events || [];
      const allMembers: Mem[] = r.members || [];
      const deptList: string[] = r.departments || [];

      // 対象イベントの絞り込み（開催済みのみ / 参加者がいない回を除外 / 個別選択で除外）
      let evs = allEvents.filter(e => (matrixEventScope === 'ended' ? e.ended : true));
      if (matrixOnlyWithParticipants) {
        evs = evs.filter(e => (e.participantCount || 0) > 0);
      }
      evs = evs.filter(e => !matrixExcludedEventIds.includes(e.id));
      if (evs.length === 0) { kwToast('列にするイベントを1つ以上選んでください', 'error'); return; }
      const evIds = evs.map(e => e.id);

      // メンバーごとの集計（対象/出席/率）
      const stat = (m: Mem) => {
        let target = 0, attended = 0;
        for (const id of evIds) {
          const c = m.cells[id];
          if (c === undefined) continue;
          target++;
          if (c === 'attended') attended++;
        }
        return { target, attended, rate: target > 0 ? attended / target : null };
      };
      const statById = new Map(allMembers.map(m => [m.id, stat(m)]));

      // 並び替え
      // 学年は数値昇順（1年→）、未設定は末尾。学科は日本語ロケール、未設定は末尾。
      const gradeNum = (g: string) => { const m = String(g || '').match(/\d+/); return m ? parseInt(m[0]) : 999; };
      const kanaById = new Map(members.map(m => [m.id, m.nameKana || '']));
      const kanaOf = (id: string) => kanaById.get(id) || '';
      const sortedMembers = [...allMembers].sort((a, b) => {
        const gradeAsc = gradeNum(a.grade) - gradeNum(b.grade);
        const academicAsc = compareAcademic(a.academicDepartment, b.academicDepartment);
        const nameAsc = compareMemberName({ name: a.name, nameKana: kanaOf(a.id) }, { name: b.name, nameKana: kanaOf(b.id) });
        if (matrixSort === 'grade') return gradeAsc || academicAsc || nameAsc;
        if (matrixSort === 'academic') return academicAsc || gradeAsc || nameAsc;
        if (matrixSort === 'name') return nameAsc;
        const ra = statById.get(a.id)!.rate; const rb = statById.get(b.id)!.rate;
        const va = ra === null ? -1 : ra; const vb = rb === null ? -1 : rb;
        return matrixSort === 'rateDesc' ? vb - va : va - vb;
      });

      // 列定義（情報列 + イベント列 + サマリー列）
      type Col = { kind: 'info' | 'event' | 'summary'; key: string; label: string; width: number; ev?: Ev };
      const infoCols: Col[] = [
        { kind: 'info', key: 'no', label: 'No', width: 5 },
        { kind: 'info', key: 'name', label: '名前', width: 22 },
      ];
      if (matrixCols.position) infoCols.push({ kind: 'info', key: 'position', label: '役職', width: 14 });
      if (matrixCols.email) infoCols.push({ kind: 'info', key: 'email', label: 'メール', width: 24 });
      if (matrixCols.grade) infoCols.push({ kind: 'info', key: 'grade', label: '学年', width: 7 });
      if (matrixCols.faculty) infoCols.push({ kind: 'info', key: 'faculty', label: '学部', width: 16 });
      if (matrixCols.academic) infoCols.push({ kind: 'info', key: 'academic', label: '学科', width: 16 });
      if (matrixCols.course) infoCols.push({ kind: 'info', key: 'course', label: 'コース', width: 12 });
      if (matrixCols.living) infoCols.push({ kind: 'info', key: 'living', label: '生活状況', width: 12 });
      if (matrixCols.dept) infoCols.push({ kind: 'info', key: 'dept', label: '部門', width: 22 });
      const eventCols: Col[] = evs.map(e => ({ kind: 'event', key: e.id, label: '', width: 5, ev: e }));
      const summaryCols: Col[] = [
        { kind: 'summary', key: 'attended', label: '出席', width: 7 },
        { kind: 'summary', key: 'target', label: '対象', width: 7 },
        { kind: 'summary', key: 'rate', label: '出席率', width: 9 },
      ];
      const cols: Col[] = [...infoCols, ...eventCols, ...summaryCols];
      const total = cols.length;

      const infoValue = (m: Mem, key: string, idx: number): string => {
        switch (key) {
          case 'no': return String(idx + 1);
          case 'name': return m.name;
          case 'position': return m.position || '';
          case 'email': return m.email || '';
          case 'grade': return m.grade ? `${m.grade}年` : '';
          case 'faculty': return m.faculty || '';
          case 'academic': return m.academicDepartment || '';
          case 'course': return m.course || '';
          case 'living': return m.livingSituation || '';
          case 'dept': return (m.departments || []).join(' / ');
          default: return '';
        }
      };

      const ExcelJSModule: any = await import('exceljs');
      const ExcelJS: any = ExcelJSModule.default || ExcelJSModule;
      const wb = new ExcelJS.Workbook();
      const usedSheetNames = new Set<string>();

      const buildSheet = (rawName: string, groupSuffix: string, subtitle: string, list: Mem[]) => {
        let sheetName = (rawName || 'シート').replace(/[:\\/?*\[\]]/g, '_').substring(0, 31) || 'シート';
        let sfx = 1;
        while (usedSheetNames.has(sheetName)) sheetName = `${sheetName.substring(0, 28)}_${sfx++}`;
        usedSheetNames.add(sheetName);
        const sh = wb.addWorksheet(sheetName);
        sh.columns = cols.map(c => ({ width: c.width }));
        const lastColL = colLetter(total);

        // バナー(1-4行)
        sh.getCell('A1').value = `${organizationName} 出席マトリクス${yearLabel ? `（${yearLabel}）` : ''}${groupSuffix ? ' - ' + groupSuffix : ''}`;
        sh.mergeCells(`A1:${lastColL}1`);
        sh.getCell('A1').font = { size: 14, bold: true };
        sh.getCell('A1').alignment = { vertical: 'middle', horizontal: 'center' };
        sh.getRow(1).height = 26;
        sh.getCell('A2').value = `対象イベント: ${yearLabel ? `${yearLabel}の` : ''}${evs.length}回（${matrixEventScope === 'ended' ? '開催済み' : '全イベント'}）`;
        sh.mergeCells(`A2:${lastColL}2`);
        sh.getCell('A3').value = subtitle;
        sh.mergeCells(`A3:${lastColL}3`);
        sh.getCell('A3').font = { size: 11, bold: true, color: { argb: 'FF6D28D9' } };
        sh.getCell('A4').value = matrixShowHopeful
          ? '凡例: ⚫=出席 / ×=欠席(担当だが不参加) / △=参加希望(担当外) / 空欄=対象外'
          : '凡例: ⚫=出席 / ×=欠席(担当だが不参加) / 空欄=対象外';
        sh.mergeCells(`A4:${lastColL}4`);
        sh.getCell('A4').font = { size: 10, color: { argb: 'FF555555' } };

        // ヘッダー(6行目)。イベント列は日付ではなくイベント名を縦書き(90°回転)で表示
        const header = sh.getRow(6);
        const maxTitleLen = evs.reduce((mx, e) => Math.max(mx, (e.title || '').length), 0);
        cols.forEach((c, i) => {
          const cell = header.getCell(i + 1);
          cell.value = c.kind === 'event' && c.ev
            ? c.ev.title
            : c.label;
          cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: c.kind === 'event' ? 9 : 11 };
          cell.alignment = c.kind === 'event'
            ? { vertical: 'bottom', horizontal: 'center', textRotation: 90, wrapText: true }
            : { vertical: 'middle', horizontal: 'center', wrapText: true };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4F46E5' } };
          if (c.kind === 'event' && c.ev) cell.note = `${c.ev.eventDate} ${c.ev.title}`;
        });
        // 縦書きイベント名が収まるよう行高を動的に調整
        header.height = eventCols.length > 0
          ? Math.min(200, Math.max(40, maxTitleLen * 8 + 12))
          : 26;

        // データ(7行目〜)
        list.forEach((m, idx) => {
          const row = sh.getRow(7 + idx);
          const s = statById.get(m.id)!;
          cols.forEach((c, i) => {
            const cell = row.getCell(i + 1);
            if (c.kind === 'info') {
              cell.value = infoValue(m, c.key, idx);
              cell.alignment = { vertical: 'middle', horizontal: c.key === 'name' || c.key === 'email' || c.key === 'dept' ? 'left' : 'center' };
            } else if (c.kind === 'event') {
              const st = m.cells[c.key];
              if (st === 'attended') {
                cell.value = '⚫';
                cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD1FAE5' } };
                cell.font = { color: { argb: 'FF065F46' }, bold: true };
              } else if (st === 'absent') {
                cell.value = '×';
                cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEE2E2' } };
                cell.font = { color: { argb: 'FFEF4444' }, bold: true };
              } else if (st === 'hopeful' && matrixShowHopeful) {
                cell.value = '△';
                cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF3C7' } };
                cell.font = { color: { argb: 'FFB45309' }, bold: true };
              } else {
                cell.value = '';
              }
              cell.alignment = { vertical: 'middle', horizontal: 'center' };
            } else {
              // summary
              cell.value = c.key === 'attended' ? s.attended
                : c.key === 'target' ? s.target
                : (s.rate === null ? '-' : `${Math.round(s.rate * 100)}%`);
              cell.alignment = { vertical: 'middle', horizontal: 'center' };
              cell.font = { bold: true };
            }
            cell.border = {
              top: { style: 'thin', color: { argb: 'FFEEEEEE' } },
              bottom: { style: 'thin', color: { argb: 'FFEEEEEE' } },
              left: { style: 'thin', color: { argb: 'FFEEEEEE' } },
              right: { style: 'thin', color: { argb: 'FFEEEEEE' } },
            };
          });
          row.commit();
        });

        // 情報列＋ヘッダー行を固定
        sh.views = [{ state: 'frozen', xSplit: infoCols.length, ySplit: 6 }];
      };

      // 全体シート（常に）＋グループ分け
      buildSheet('全体', '', '全体', sortedMembers);
      if (matrixGroupBy === 'department' && deptList.length > 0) {
        for (const dept of deptList) {
          const list = sortedMembers.filter(m => (m.departments || []).includes(dept));
          if (list.length > 0) buildSheet(dept, dept, `部門: ${dept}`, list);
        }
      } else if (matrixGroupBy === 'grade') {
        const keys = Array.from(new Set(sortedMembers.map(m => m.grade || ''))).sort();
        for (const g of keys) {
          const label = g ? `${g}年` : '学年未設定';
          buildSheet(label, label, `学年: ${label}`, sortedMembers.filter(m => (m.grade || '') === g));
        }
      } else if (matrixGroupBy === 'academic') {
        const keys = Array.from(new Set(sortedMembers.map(m => m.academicDepartment || '')))
          .sort((a, b) => academicRank(a) - academicRank(b));
        for (const k of keys) {
          const label = k || '学科未設定';
          buildSheet(label, label, `学科: ${label}`, sortedMembers.filter(m => (m.academicDepartment || '') === k));
        }
      }

      const buffer = await wb.xlsx.writeBuffer();
      const r2 = await saveXlsx(buffer, `出席マトリクス_${yearLabel ? `${yearLabel}_` : ''}${fileStamp(organizationName)}.xlsx`, `${organizationName} 出席マトリクス${yearLabel ? `（${yearLabel}）` : ''}`);
      if (r2 === 'cancelled') return;
      setShowMatrixCustomize(false);
      kwToast('出席マトリクスを書き出しました');
    } catch (e: any) {
      console.error('[Matrix] export error:', e);
      kwToast('出力に失敗しました', 'error');
    } finally {
      setMatrixExporting(false);
    }
  };

  // ===== まとめて操作 =====
  const endSelectMode = () => { setSelectMode(false); setCheckedIds(new Set()); };
  const toggleChecked = (id: string) => setCheckedIds(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}`;

  /** 選んだ人に1人ずつ同じ操作をする。終わったら成功・失敗の数を返す */
  const runBulk = async (ids: string[], one: (id: string, token: string) => Promise<Response>) => {
    const supabase = createClient();
    const { data: { session } } = await supabase.auth.getSession();
    if (!session?.access_token) { kwToast('ログインセッションが切れています', 'error'); return null; }
    let ok = 0; const failed: { id: string; error: string }[] = [];
    setBulkBusy({ done: 0, total: ids.length });
    for (let i = 0; i < ids.length; i++) {
      try {
        const res = await one(ids[i], session.access_token);
        if (res.ok) ok++;
        else { const r = await res.json().catch(() => ({})); failed.push({ id: ids[i], error: r.error || '' }); }
      } catch { failed.push({ id: ids[i], error: '' }); }
      setBulkBusy({ done: i + 1, total: ids.length });
    }
    setBulkBusy(null);
    return { ok, failed };
  };
  const reportBulk = (done: (n: number) => string, r: { ok: number; failed: { id: string; error: string }[] }) => {
    if (r.failed.length === 0) { kwToast(done(r.ok)); return; }
    const first = r.failed[0];
    const who = members.find(m => m.id === first.id)?.name || '';
    kwToast(`${done(r.ok)}。${r.failed.length}人は失敗しました${who ? `(${who}さん${first.error ? ': ' + first.error : ''})` : ''}`, 'error');
  };

  const bulkApplyDepts = async () => {
    const ids = Array.from(checkedIds);
    if (ids.length === 0 || bulkDepts.length === 0) return;
    const next = new Map<string, string[]>();
    for (const id of ids) {
      const cur = departmentMap.get(id) || [];
      const n = bulkDeptMode === 'add' ? Array.from(new Set([...cur, ...bulkDepts])) : cur.filter(d => !bulkDepts.includes(d));
      if (n.length !== cur.length || n.some(d => !cur.includes(d))) next.set(id, n);
    }
    if (next.size === 0) { kwToast('変わる人がいませんでした'); setBulkSheet(null); return; }
    const r = await runBulk(Array.from(next.keys()), (id, token) => fetch(`${apiBase}/users/${id}/departments`, {
      method: 'PUT', headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ departments: next.get(id) }),
    }));
    if (!r) return;
    const failedIds = new Set(r.failed.map(f => f.id));
    setDepartmentMap(prev => { const m = new Map(prev); next.forEach((v, k) => { if (!failedIds.has(k)) m.set(k, v); }); return m; });
    try { window.dispatchEvent(new CustomEvent('memberDepartmentsUpdated')); } catch {}
    reportBulk(n => `${n}人の部門を変更しました`, r);
    setBulkSheet(null);
    if (r.failed.length === 0) endSelectMode();
  };

  const bulkApplyRole = async () => {
    const ids = Array.from(checkedIds).filter(id => id !== currentUserId && members.find(m => m.id === id)?.role !== bulkRole);
    setBulkConfirm(null);
    if (ids.length === 0) { kwToast('変わる人がいませんでした'); setBulkSheet(null); return; }
    const r = await runBulk(ids, (id, token) => fetch(`${apiBase}/members/${id}`, {
      method: 'PUT', headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: bulkRole }),
    }));
    if (!r) return;
    const failedIds = new Set(r.failed.map(f => f.id));
    setMembers(prev => prev.map(m => ids.includes(m.id) && !failedIds.has(m.id) ? { ...m, role: bulkRole } : m));
    reportBulk(n => `${n}人の権限を「${ROLE_INFO[bulkRole].l}」に変更しました`, r);
    setBulkSheet(null);
    if (r.failed.length === 0) endSelectMode();
  };

  const bulkDelete = async () => {
    const ids = Array.from(checkedIds).filter(id => id !== currentUserId);
    setBulkConfirm(null);
    if (ids.length === 0) return;
    const r = await runBulk(ids, (id, token) => fetch(`${apiBase}/members/${id}`, {
      method: 'DELETE', headers: { 'Authorization': `Bearer ${token}` },
    }));
    if (!r) return;
    const failedIds = new Set(r.failed.map(f => f.id));
    setMembers(prev => prev.filter(m => !ids.includes(m.id) || failedIds.has(m.id)));
    if (selectedMember && ids.includes(selectedMember.id) && !failedIds.has(selectedMember.id)) closeMemberDetail();
    reportBulk(n => `${n}人を削除しました`, r);
    setCheckedIds(new Set(failedIds));
    if (r.failed.length === 0) endSelectMode();
  };

  // ===== 名簿の Excel 書き出し =====
  // 学年・学部などは出席マトリクスと同じ API から取る (管理者・出席管理だけが読める)
  const handleExportRoster = async (targetIds: string[] | null) => {
    if (rosterExporting) return;
    setRosterExporting(true);
    try {
      const r = await loadMatrixData();
      if (!r) return;
      const byId = new Map<string, any>((r.members || []).map((m: any) => [m.id, m]));
      const base = targetIds ? members.filter(m => targetIds.includes(m.id)) : members;
      type Row = { name: string; kana: string; sid: string; role: string; position: string; depts: string[]; grade: string; faculty: string; academic: string; course: string; email: string; joined: string; roleKey: Role };
      const gradeNum = (g: string) => { const mm = String(g || '').match(/\d+/); return mm ? parseInt(mm[0]) : 999; };
      const rows: Row[] = base.map(m => {
        const x = byId.get(m.id) || {};
        const email = m.email || x.email || '';
        return {
          name: m.name, kana: m.nameKana || '', sid: email.includes('@') ? email.split('@')[0] : '', role: ROLE_INFO[m.role]?.l || '一般', roleKey: m.role,
          position: m.position || '', depts: departmentMap.get(m.id) || x.departments || [], grade: x.grade || '',
          faculty: x.faculty || '', academic: x.academicDepartment || '', course: x.course || '', email,
          joined: m.joinedDate ? new Date(m.joinedDate).toLocaleDateString('ja-JP') : '',
        };
      }).sort((a, b) => (gradeNum(a.grade) - gradeNum(b.grade)) || compareAcademic(a.academic, b.academic) || compareMemberName({ name: a.name, nameKana: a.kana }, { name: b.name, nameKana: b.kana }));
      if (rows.length === 0) { kwToast('書き出すメンバーがいません', 'error'); return; }

      const cols: { label: string; width: number; get: (r: Row, i: number) => string }[] = [
        { label: 'No', width: 5, get: (_r, i) => String(i + 1) },
        { label: '氏名', width: 18, get: r => r.name },
        { label: 'ふりがな', width: 18, get: r => r.kana },
        { label: '学籍番号', width: 12, get: r => r.sid },
        { label: '学年', width: 6, get: r => r.grade ? `${r.grade}年` : '' },
        { label: '学部', width: 16, get: r => r.faculty },
        { label: '学科', width: 16, get: r => r.academic },
        { label: 'コース', width: 12, get: r => r.course },
        { label: '権限', width: 9, get: r => r.role },
        { label: '役職', width: 12, get: r => r.position },
        ...(hasDepartments ? [{ label: '部門', width: 20, get: (r: Row) => r.depts.join(' / ') }] : []),
        { label: 'メール', width: 26, get: r => r.email },
        { label: '参加日', width: 11, get: r => r.joined },
      ];

      const ExcelJSModule: any = await import('exceljs');
      const ExcelJS: any = ExcelJSModule.default || ExcelJSModule;
      const wb = new ExcelJS.Workbook();
      const used = new Set<string>();
      const addSheet = (rawName: string, title: string, list: Row[]) => {
        let name = (rawName || 'シート').replace(/[:\\/?*\[\]]/g, '_').substring(0, 31) || 'シート';
        let n = 1;
        while (used.has(name)) name = `${name.substring(0, 28)}_${n++}`;
        used.add(name);
        const sh = wb.addWorksheet(name);
        sh.columns = cols.map(c => ({ width: c.width }));
        sh.getCell('A1').value = `${organizationName} 名簿${title ? ' - ' + title : ''}`;
        sh.getCell('A1').font = { size: 14, bold: true };
        sh.getCell('A2').value = `${list.length}人 ・ ${new Date().toLocaleDateString('ja-JP')} 時点`;
        sh.getCell('A2').font = { size: 10, color: { argb: 'FF555555' } };
        const head = sh.getRow(4);
        cols.forEach((c, i) => {
          const cell = head.getCell(i + 1);
          cell.value = c.label;
          cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4F46E5' } };
          cell.alignment = { vertical: 'middle', horizontal: 'center' };
        });
        list.forEach((row, idx) => {
          const xr = sh.getRow(5 + idx);
          cols.forEach((c, i) => {
            const cell = xr.getCell(i + 1);
            cell.value = c.get(row, idx);
            cell.border = { bottom: { style: 'thin', color: { argb: 'FFEEEEEE' } } };
          });
          xr.commit();
        });
        sh.views = [{ state: 'frozen', xSplit: 2, ySplit: 4 }];
        sh.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: cols.length } };
      };

      addSheet('全員', '', rows);
      if (rosterGroupBy === 'department' && hasDepartments) {
        for (const d of departments) { const l = rows.filter(x => x.depts.includes(d)); if (l.length) addSheet(d, d, l); }
        const none = rows.filter(x => x.depts.length === 0); if (none.length) addSheet('部門未所属', '部門未所属', none);
      } else if (rosterGroupBy === 'grade') {
        const keys = Array.from(new Set(rows.map(x => x.grade || ''))).sort((a, b) => gradeNum(a) - gradeNum(b));
        for (const g of keys) { const l = g ? `${g}年` : '学年未設定'; addSheet(l, l, rows.filter(x => (x.grade || '') === g)); }
      } else if (rosterGroupBy === 'role') {
        for (const rk of ROLE_ORDER) { const l = rows.filter(x => x.roleKey === rk); if (l.length) addSheet(ROLE_INFO[rk].l, ROLE_INFO[rk].l, l); }
      }

      const buffer = await wb.xlsx.writeBuffer();
      const res = await saveXlsx(buffer, `名簿_${fileStamp(organizationName)}.xlsx`, `${organizationName} 名簿`);
      if (res === 'cancelled') return;
      setShowRoster(false);
      kwToast(`名簿を書き出しました(${rows.length}人)`);
    } catch (e) {
      console.error('[Roster] export error:', e);
      kwToast('名簿の書き出しに失敗しました', 'error');
    } finally {
      setRosterExporting(false);
    }
  };

  const roleCounts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const m of members) c[m.role] = (c[m.role] || 0) + 1;
    return c;
  }, [members]);

  // 部門ごとの人数 (タブに出す)
  const deptCounts = useMemo(() => {
    const c = new Map<string, number>();
    let none = 0;
    for (const m of members) {
      const ds = departmentMap.get(m.id) || [];
      if (ds.length === 0) none++;
      for (const d of ds) c.set(d, (c.get(d) || 0) + 1);
    }
    return { c, none };
  }, [members, departmentMap]);

  // 絞り込み後のメンバー (名前検索・権限・部門)
  const studentIds = useMemberStudentIds(organizationId);
  // 並びは ふりがな (無い人は表示名) の順。ふりがな未入力の人は後ろにまとまる
  const filteredMembers = useMemo(() => {
    return members.filter(m => {
      if (!memberMatchesQuery(m, filterName, studentIds)) return false;
      if (filterRole && m.role !== filterRole) return false;
      if (hasDepartments && filterDepartment) {
        const userDepts = departmentMap.get(m.id) || [];
        if (filterDepartment === '__none__') {
          if (userDepts.length > 0) return false;
        } else if (!userDepts.includes(filterDepartment)) return false;
      }
      return true;
    }).sort(compareMemberName);
  }, [members, departmentMap, filterDepartment, filterRole, filterName, hasDepartments, studentIds]);

  const isFiltering = !!filterName || !!filterRole || (hasDepartments && !!filterDepartment);

  const isPc = usePcLayout();
  const rootStyle: React.CSSProperties = { overflow: 'visible', minHeight: '100%', maxWidth: 672, margin: '0 auto', background: 'transparent' };
  const backBtn = (
    <button className="kw-icon-btn" aria-label="戻る" onClick={onBack}><ChevronLeft /></button>
  );

  if (loading) {
    return (
      <div className="kw" style={rootStyle}>
        <header className="kw-top is-sub">
          {backBtn}
          <h1>メンバー管理</h1>
          <span className="kw-top-space" />
        </header>
        <main className="kw-body" style={{ alignItems: 'center', justifyContent: 'center', minHeight: 320 }}>
          <Loader2 className="animate-spin" style={{ color: 'var(--kw-sub)' }} />
          <p className="kw-sub">メンバー情報を読み込み中...</p>
        </main>
      </div>
    );
  }

  if (error) {
    return (
      <div className="kw" style={rootStyle}>
        <header className="kw-top is-sub">
          {backBtn}
          <h1>メンバー管理</h1>
          <span className="kw-top-space" />
        </header>
        <main className="kw-body">
          <div className="kw-note" style={{ background: 'var(--kw-ng-soft)', color: 'var(--kw-ng)' }}>{error}</div>
        </main>
      </div>
    );
  }

  // 部門管理画面表示時
  if (showDepartmentManagement) {
    return (
      <DepartmentManagement
        organizationId={organizationId}
        organizationName={organizationName}
        currentUserRole={currentUserRole}
        onBack={() => { setListAnim('kw-back'); setShowDepartmentManagement(false); }}
      />
    );
  }

  const roleLabel = (r: Role) => ROLE_INFO[r]?.l || '一般';
  const rolePillClass = (r: Role) => ROLE_INFO[r]?.pill || '';

  const actionTarget = members.find(m => m.id === lastActionId.current);
  const roleTarget = members.find(m => m.id === lastRoleId.current);
  const positionTarget = members.find(m => m.id === lastPositionId.current);
  const deptTarget = members.find(m => m.id === lastDeptEditId.current);
  const clearFilters = () => { setFilterDepartment(''); setFilterRole(''); setFilterName(''); };

  // メンバーに対してできる操作 (一覧の「…」・詳細のメニューで共通)
  type MemberAction = { key: string; label: string; icon: React.ReactNode; danger?: boolean; run: () => void };
  const memberActions = (m: Member): MemberAction[] => {
    const isSelf = m.id === currentUserId;
    const isAdmin = currentUserRole === 'admin';
    const list: MemberAction[] = [];
    if (isAdmin && !isSelf) list.push({ key: 'role', label: '権限を変更', icon: <Shield />, run: () => { setRoleDraft(m.role); setRoleSheetId(m.id); } });
    if (isAdmin) list.push({ key: 'position', label: '役職を編集', icon: <Briefcase />, run: () => startEditingPosition(m) });
    if (isAdmin && hasDepartments) list.push({ key: 'dept', label: '部門を変更', icon: <Building2 />, run: () => { setDeptDraft(departmentMap.get(m.id) || []); setDeptEditId(m.id); } });
    if (isAdmin && !isSelf) list.push({ key: 'delete', label: 'メンバーを削除', icon: <Trash2 />, danger: true, run: () => handleDeleteMember(m.id, m.name) });
    if (isSelf) list.push({ key: 'leave', label: 'この団体から退出する', icon: <LogOut />, danger: true, run: () => handleDeleteMember(m.id, m.name) });
    return list;
  };

  const roleTabs: { v: string; l: string; n: number }[] = [
    { v: '', l: 'すべて', n: members.length },
    ...ROLE_ORDER.filter(r => (roleCounts[r] || 0) > 0).map(r => ({ v: r, l: ROLE_INFO[r].l, n: roleCounts[r] || 0 })),
  ];
  const deptTabs: { v: string; l: string; n: number }[] = hasDepartments ? [
    { v: '', l: 'すべての部門', n: members.length },
    ...departments.map(d => ({ v: d, l: d, n: deptCounts.c.get(d) || 0 })),
    ...(deptCounts.none > 0 ? [{ v: '__none__', l: '部門未所属', n: deptCounts.none }] : []),
  ] : [];

  const selectedFull = selectedMember ? members.find(m => m.id === selectedMember.id) : undefined;

  // 詳細の「この団体で」の欄。管理者は各行を押して変更できる
  const renderOrgSection = (m: Member) => {
    const isAdmin = currentUserRole === 'admin';
    const isSelf = m.id === currentUserId;
    const depts = departmentMap.get(m.id) || [];
    const row = (label: string, value: React.ReactNode, onEdit?: () => void) => onEdit ? (
      <button type="button" className="kw-row" style={{ minHeight: 56 }} onClick={onEdit}>
        <span className="kw-sub" style={{ width: 72, flex: 'none' }}>{label}</span>
        <span style={{ flex: 1, minWidth: 0, display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontWeight: 600 }}>{value}</span>
        <ChevronRight className="kw-chev" />
      </button>
    ) : (
      <div className="kw-row" style={{ minHeight: 56 }}>
        <span className="kw-sub" style={{ width: 72, flex: 'none' }}>{label}</span>
        <span style={{ flex: 1, minWidth: 0, display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontWeight: 600 }}>{value}</span>
      </div>
    );
    return (
      <section className="kw-sec">
        <div className="kw-sec-h"><h2>{organizationName}での情報</h2></div>
        <div className="kw-group">
          {row('権限', <span className={`kw-pill ${rolePillClass(m.role)}`}>{roleLabel(m.role)}</span>, isAdmin && !isSelf ? () => { setRoleDraft(m.role); setRoleSheetId(m.id); } : undefined)}
          {row('役職', m.position || <span className="kw-sub" style={{ fontWeight: 400 }}>未設定</span>, isAdmin ? () => startEditingPosition(m) : undefined)}
          {hasDepartments && row('部門', depts.length > 0 ? depts.map(d => <span key={d} className="kw-pill">{d}</span>) : <span className="kw-sub" style={{ fontWeight: 400 }}>未所属</span>, isAdmin ? () => { setDeptDraft(depts); setDeptEditId(m.id); } : undefined)}
          {row('参加日', new Date(m.joinedDate).toLocaleDateString('ja-JP'))}
        </div>
      </section>
    );
  };

  // スマホ: 詳細は全面の画面
  if (selectedMember && !isPc) {
    const acts = selectedFull ? memberActions(selectedFull) : [];
    return (
      <>
        <UserProfile
          key={selectedMember.id}
          userId={selectedMember.id}
          userName={selectedMember.name}
          departments={departmentMap.get(selectedMember.id) || []}
          imageUrl={selectedMember.profileImageUrl}
          onBack={closeMemberDetail}
          headerRight={acts.length > 0 ? (
            <button className="kw-icon-btn" aria-label="メニュー" onClick={() => setActionId(selectedMember.id)}><MoreHorizontal /></button>
          ) : undefined}
          orgSection={selectedFull ? renderOrgSection(selectedFull) : undefined}
        />
        {renderSheets()}
      </>
    );
  }

  // PC: 右側の詳細
  const renderPcPane = () => {
    if (!selectedMember) return createPortal(<div className="kw pc-pane is-empty">メンバーを選ぶと、ここに詳しい情報が出ます</div>, document.body);
    const acts = selectedFull ? memberActions(selectedFull) : [];
    return createPortal(
      <div className="kw pc-pane" key={selectedMember.id} style={{ display: 'flex', flexDirection: 'column' }}>
        <div className="pc-pane-head">
          <button type="button" className="pc-acc-back" style={{ margin: 0 }} onClick={closeMemberDetail}><X />閉じる</button>
          <span style={{ flex: 1 }} />
          {acts.length > 0 && (
            <PcMenuButton label="メニュー" className="kw-btn is-secondary is-sm" style={{ background: 'var(--kw-surface)' }}
              items={acts.map(a => ({ label: a.label, icon: a.icon, danger: a.danger, onSelect: a.run }))} />
          )}
        </div>
        <div style={{ overflowY: 'auto', overscrollBehavior: 'contain', minHeight: 0, flex: 1 }}>
          <UserProfile
            embedded
            userId={selectedMember.id}
            userName={selectedMember.name}
            departments={departmentMap.get(selectedMember.id) || []}
            imageUrl={selectedMember.profileImageUrl}
            onBack={closeMemberDetail}
            orgSection={selectedFull ? renderOrgSection(selectedFull) : undefined}
          />
        </div>
      </div>,
      document.body,
    );
  };

  // 下から出る窓・確認窓 (一覧と詳細で共通)
  function renderSheets() {
    return (
      <>
      {/* メンバーの操作 (スマホ) */}
      <KwSheet modal={actionSheet} title={actionTarget?.name || 'メニュー'}>
        {actionTarget && (
          <div className="kw-group">
            {memberActions(actionTarget).map(a => (
              <button key={a.key} className="kw-row" style={a.danger ? { color: 'var(--kw-ng)' } : undefined} onClick={() => { setActionId(null); a.run(); }}>
                <span className={`kw-ic${a.danger ? ' is-ng' : ''}`}>{a.icon}</span>
                <span className="kw-row-main"><b>{a.label}</b></span>
              </button>
            ))}
          </div>
        )}
      </KwSheet>

      {/* 権限を変更 */}
      <KwSheet modal={roleSheet} title={roleTarget ? `${roleTarget.name}さんの権限` : '権限を変更'} footer={
        <button
          className="kw-btn is-primary is-block"
          disabled={!roleTarget || roleDraft === roleTarget.role}
          onClick={() => {
            if (!roleTarget) return;
            handleChangeRole(roleTarget.id, roleDraft);
            setRoleSheetId(null);
          }}
        >
          変更
        </button>
      }>
        <div className="kw-group">
          {ROLE_ORDER.map(r => (
            <button key={r} className="kw-row" style={{ alignItems: 'center' }} onClick={() => setRoleDraft(r)} aria-pressed={roleDraft === r}>
              <span className="kw-row-main"><b>{ROLE_INFO[r].l}</b><span>{ROLE_INFO[r].desc}</span></span>
              <span className={`kw-radio${roleDraft === r ? ' is-on' : ''}`} />
            </button>
          ))}
        </div>
      </KwSheet>

      {/* 役職を編集 */}
      <KwSheet modal={positionSheet} title={positionTarget ? `${positionTarget.name}さんの役職` : '役職を編集'} footer={
        <button
          className="kw-btn is-primary is-block"
          disabled={isSavingPosition || !positionTarget}
          onClick={() => positionTarget && savePosition(positionTarget.id)}
        >
          {isSavingPosition && <Loader2 className="animate-spin" />}
          保存
        </button>
      }>
        <input
          type="text"
          className="kw-input"
          value={editingPositionValue}
          onChange={(e) => setEditingPositionValue(e.target.value)}
          placeholder="例: 代表、副代表(空欄なら役職なし)"
          maxLength={30}
          autoFocus
        />
      </KwSheet>

      {/* 部門を変更 */}
      <KwSheet modal={deptSheet} title={deptTarget ? `${deptTarget.name}さんの部門` : '部門を変更'} locked={isSavingDepts} footer={
        <button className="kw-btn is-primary is-block" disabled={isSavingDepts || !deptTarget} onClick={saveMemberDepartments}>
          {isSavingDepts && <Loader2 className="animate-spin" />}
          保存
        </button>
      }>
        <div className="kw-group">
          {departments.map(d => {
            const on = deptDraft.includes(d);
            return (
              <button key={d} className="kw-row" aria-pressed={on} onClick={() => setDeptDraft(prev => on ? prev.filter(x => x !== d) : [...prev, d])}>
                <span className="kw-row-main"><b>{d}</b></span>
                <span className={`kw-check${on ? ' is-on' : ''}`}>{on && <Check />}</span>
              </button>
            );
          })}
        </div>
        <p className="kw-sub" style={{ padding: '0 4px' }}>複数の部門を選べます。何も選ばなければ部門未所属になります。</p>
      </KwSheet>

      {/* まとめて: 部門 */}
      <KwSheet modal={bulkDeptModal} title={`${checkedIds.size}人の部門を変更`} locked={!!bulkBusy} footer={
        <button className="kw-btn is-primary is-block" disabled={!!bulkBusy || bulkDepts.length === 0} onClick={bulkApplyDepts}>
          {bulkBusy ? <><Loader2 className="animate-spin" />処理中 {bulkBusy.done} / {bulkBusy.total}</> : bulkDeptMode === 'add' ? '選んだ部門に入れる' : '選んだ部門から外す'}
        </button>
      }>
        <div className="kw-chips" role="tablist">
          {([['add', '部門に入れる'], ['remove', '部門から外す']] as const).map(([k, l]) => (
            <button key={k} type="button" className={`kw-chip${bulkDeptMode === k ? ' is-on' : ''}`} aria-pressed={bulkDeptMode === k} onClick={() => setBulkDeptMode(k)}>{l}</button>
          ))}
        </div>
        <div className="kw-group">
          {departments.map(d => {
            const on = bulkDepts.includes(d);
            return (
              <button key={d} className="kw-row" aria-pressed={on} onClick={() => setBulkDepts(prev => on ? prev.filter(x => x !== d) : [...prev, d])}>
                <span className="kw-row-main"><b>{d}</b></span>
                <span className={`kw-check${on ? ' is-on' : ''}`}>{on && <Check />}</span>
              </button>
            );
          })}
        </div>
        <p className="kw-sub" style={{ padding: '0 4px' }}>{bulkDeptMode === 'add' ? 'いまの所属はそのままで、選んだ部門が足されます。' : '選んだ部門からだけ外れます。ほかの所属はそのままです。'}</p>
      </KwSheet>

      {/* まとめて: 権限 */}
      <KwSheet modal={bulkRoleModal} title={`${checkedIds.size}人の権限を変更`} locked={!!bulkBusy} footer={
        <button className="kw-btn is-primary is-block" disabled={!!bulkBusy} onClick={() => setBulkConfirm('role')}>
          {bulkBusy ? <><Loader2 className="animate-spin" />処理中 {bulkBusy.done} / {bulkBusy.total}</> : '変更'}
        </button>
      }>
        <div className="kw-group">
          {ROLE_ORDER.map(r => (
            <button key={r} className="kw-row" onClick={() => setBulkRole(r)} aria-pressed={bulkRole === r}>
              <span className="kw-row-main"><b>{ROLE_INFO[r].l}</b><span>{ROLE_INFO[r].desc}</span></span>
              <span className={`kw-radio${bulkRole === r ? ' is-on' : ''}`} />
            </button>
          ))}
        </div>
        {checkedIds.has(currentUserId) && <p className="kw-sub" style={{ padding: '0 4px' }}>自分の権限は変わりません。</p>}
      </KwSheet>

      <ConfirmDialog
        isOpen={bulkConfirm === 'role'}
        title="権限をまとめて変更しますか"
        message={`選んだ${Array.from(checkedIds).filter(id => id !== currentUserId).length}人の権限を「${ROLE_INFO[bulkRole].l}」にします。\n${ROLE_INFO[bulkRole].desc}`}
        confirmText="変更する"
        onConfirm={bulkApplyRole}
        onCancel={() => setBulkConfirm(null)}
      />
      <ConfirmDialog
        isOpen={bulkConfirm === 'delete'}
        title="まとめて削除しますか"
        message={(() => {
          const ids = Array.from(checkedIds).filter(id => id !== currentUserId);
          const names = ids.map(id => members.find(m => m.id === id)?.name).filter(Boolean) as string[];
          const list = names.slice(0, 5).join('、') + (names.length > 5 ? ` ほか${names.length - 5}人` : '');
          return `${list}(${ids.length}人)を${organizationName}から削除します。もう一度参加するには招待が必要です。${checkedIds.has(currentUserId) ? '\n自分は削除されません。' : ''}`;
        })()}
        confirmText="削除する"
        danger
        onConfirm={bulkDelete}
        onCancel={() => setBulkConfirm(null)}
      />

      {/* 権限変更確認ダイアログ */}
      <ConfirmDialog
        isOpen={showRoleConfirm}
        title="権限を変更しますか"
        message={roleChangeTarget ? `${roleChangeTarget.name}さんの権限を「${ROLE_INFO[roleChangeTarget.newRole].l}」に変更します。\n${ROLE_INFO[roleChangeTarget.newRole].desc}` : ''}
        confirmText={isChangingRole ? '変更中...' : '変更する'}
        cancelText="キャンセル"
        onConfirm={executeRoleChange}
        onCancel={cancelRoleChange}
      />

      {/* 参加を見送る確認 */}
      <ConfirmDialog
        isOpen={!!rejectTarget}
        title="参加を見送りますか"
        message={rejectTarget ? `${rejectTarget.name}さんの参加の申請を見送ります。本人の画面からは承認待ちが消えます。もう一度参加するには、改めて招待が必要です。` : ''}
        confirmText={joinBusyId ? '処理中...' : '見送る'}
        cancelText="キャンセル"
        onConfirm={() => { if (rejectTarget) handleDecideJoin(rejectTarget, 'reject'); }}
        onCancel={() => { if (!joinBusyId) setRejectTarget(null); }}
      />

      {/* 削除・退出の確認 */}
      <ConfirmDialog
        isOpen={!!deleteTarget}
        title={deleteTarget?.id === currentUserId ? 'この団体から退出しますか' : 'メンバーを削除しますか'}
        message={deleteTarget
          ? deleteTarget.id === currentUserId
            ? `${organizationName}から退出します。もう一度参加するには招待が必要です。`
            : `${deleteTarget.name}さんを${organizationName}から削除します。もう一度参加するには招待が必要です。`
          : ''}
        confirmText={isDeleting ? '処理中...' : deleteTarget?.id === currentUserId ? '退出する' : '削除する'}
        danger
        cancelText="キャンセル"
        onConfirm={executeDeleteMember}
        onCancel={() => { if (!isDeleting) setDeleteTarget(null); }}
      />
      </>
    );
  }

  const pcSplit = isPc;

  return (
    <div className={`kw ${listAnim}${pcSplit ? ' pc-split' : ''}`} style={isPc ? { ...pcWide(rootStyle), margin: 0 } : rootStyle} ref={listRootRef}>
      {pcSplit && isActive && renderPcPane()}
      {isPc ? (
        <PcPageHead title="メンバー管理">
          {(currentUserRole === 'admin' || canExportMatrix) && (
            <PcMenuButton label="メニュー" className="kw-btn is-secondary" style={{ background: 'var(--kw-surface)' }}
              items={[
                ...(currentUserRole === 'admin' ? [{ label: 'まとめて選ぶ', icon: <Check />, onSelect: () => setSelectMode(true) }] : []),
                ...(currentUserRole === 'admin' ? [{ label: '部門管理', icon: <Building2 />, onSelect: () => setShowDepartmentManagement(true) }] : []),
                ...(canExportMatrix ? [{ label: '名簿を書き出す', icon: <FileSpreadsheet />, onSelect: () => setShowRoster(true) }] : []),
                ...(canExportMatrix ? [{ label: '出席マトリクスを書き出す', icon: <Download />, onSelect: () => setShowMatrixCustomize(true) }] : []),
              ]} />
          )}
        </PcPageHead>
      ) : (
      <header className="kw-top is-sub">
        {backBtn}
        <h1>メンバー管理</h1>
        {currentUserRole === 'admin' ? (
          <button type="button" className="kw-btn is-text" style={{ minWidth: 44, padding: '0 6px', fontWeight: 700 }} onClick={() => selectMode ? endSelectMode() : setSelectMode(true)}>
            {selectMode ? '完了' : '選択'}
          </button>
        ) : <span className="kw-top-space" />}
      </header>
      )}

      <main className="kw-body" style={{ gap: 14 }}>
        {!isPc && <p className="kw-sub" style={{ padding: '0 4px' }}>{organizationName}</p>}

        {joinRequests.length > 0 && !selectMode && (
          <section className="kw-sec" aria-label="参加の承認待ち">
            <div className="kw-sec-h"><h2>承認待ち <span className="kw-num" style={{ color: 'var(--kw-p)' }}>{joinRequests.length}</span>人</h2></div>
            <div className="kw-group">
              {joinRequests.map(r => {
                const busy = joinBusyId === r.userId;
                const profile = [r.grade, r.department || r.faculty].filter(Boolean).join(' ');
                const when = formatRequestedAt(r.requestedAt);
                return (
                  <div key={r.userId} className="kw-row" style={{ minHeight: 64 }}>
                    <span className="kw-avatar" aria-hidden="true">{Array.from((r.name || '').trim())[0] ?? ''}</span>
                    <span className="kw-row-main">
                      <b className="kw-ellip">{r.name}</b>
                      {profile && <span className="kw-ellip">{profile}</span>}
                      {when && <span className="kw-ellip">{when}に申請</span>}
                    </span>
                    <span style={{ display: 'flex', gap: 4, flex: 'none', alignItems: 'center' }}>
                      <button type="button" className="kw-btn is-text is-sub is-sm" style={{ padding: '0 8px' }} disabled={busy} onClick={() => setRejectTarget(r)}>見送る</button>
                      <button type="button" className="kw-btn is-primary is-sm" style={{ padding: '0 14px' }} disabled={busy} onClick={() => handleDecideJoin(r, 'approve')}>
                        {busy ? <Loader2 className="animate-spin" /> : null}承認
                      </button>
                    </span>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        <MemberSearchInput value={filterName} onChange={setFilterName} placeholder="名前・学籍番号で検索" />

        {/* 絞り込み: 権限と部門 */}
        <div className={`kw-chips is-white${isPc ? '' : ' is-scroll'}`} style={isPc ? { flexWrap: 'wrap' } : { margin: '0 -16px', padding: '0 16px' }} aria-label="権限で絞り込み">
          {roleTabs.map(o => (
            <button key={o.v || 'all'} type="button" className={`kw-chip${filterRole === o.v ? ' is-on' : ''}`} aria-pressed={filterRole === o.v} onClick={() => setFilterRole(o.v)}>
              {o.l}<span className="kw-num" style={{ opacity: 0.7, marginLeft: 4 }}>{o.n}</span>
            </button>
          ))}
        </div>
        {hasDepartments && (
          <div className={`kw-chips is-white${isPc ? '' : ' is-scroll'}`} style={isPc ? { flexWrap: 'wrap', marginTop: -4 } : { margin: '-4px -16px 0', padding: '0 16px' }} aria-label="部門で絞り込み">
            {deptTabs.map(o => (
              <button key={o.v || 'all'} type="button" className={`kw-chip${filterDepartment === o.v ? ' is-on' : ''}`} aria-pressed={filterDepartment === o.v} onClick={() => setFilterDepartment(o.v)}>
                {o.l}<span className="kw-num" style={{ opacity: 0.7, marginLeft: 4 }}>{o.n}</span>
              </button>
            ))}
          </div>
        )}

        <div className="kw-sub" style={{ fontSize: 13, padding: '0 4px', marginTop: -2, display: 'flex', alignItems: 'center', gap: 8, minHeight: 28 }}>
          <span>
            <b className="kw-num" style={{ fontSize: 15, color: 'var(--kw-text)' }}>{filteredMembers.length}</b>人
            {isFiltering && <span>（全{members.length}人）</span>}
          </span>
          {selectMode && (() => {
            const visible = filteredMembers.map(m => m.id);
            const allOn = visible.length > 0 && visible.every(id => checkedIds.has(id));
            return (
              <>
                <span style={{ flex: 1 }} />
                <b style={{ color: 'var(--kw-p)' }}>{checkedIds.size}人を選択中</b>
                <button type="button" className="kw-btn is-text is-sm" onClick={() => setCheckedIds(prev => { const n = new Set(prev); visible.forEach(id => allOn ? n.delete(id) : n.add(id)); return n; })}>
                  {allOn ? 'すべて外す' : 'すべて選ぶ'}
                </button>
                {isPc && <button type="button" className="kw-btn is-text is-sm" onClick={endSelectMode}>やめる</button>}
              </>
            );
          })()}
        </div>

        {members.length === 0 ? (
          <div className="kw-card" style={{ alignItems: 'center' }}>
            <p className="kw-sub">メンバーがいません</p>
          </div>
        ) : filteredMembers.length === 0 ? (
          <div className="kw-card" style={{ alignItems: 'center' }}>
            <p className="kw-sub">条件に一致するメンバーが見つかりません</p>
            <button type="button" className="kw-btn is-tonal is-sm" onClick={clearFilters}>絞り込みをクリア</button>
          </div>
        ) : (
          <div className="kw-group kw-swap" key={`${filterName}|${filterDepartment}|${filterRole}`}>
            {filteredMembers.map((member) => {
              const isSelf = member.id === currentUserId;
              const acts = memberActions(member);
              const depts = hasDepartments ? (departmentMap.get(member.id) || []) : [];
              const isSel = isPc && !selectMode && selectedMember?.id === member.id;
              const sub = [member.position, depts.join('、')].filter(Boolean).join(' ・ ');
              const checked = checkedIds.has(member.id);
              const open = () => selectMode ? toggleChecked(member.id) : selectMember({ id: member.id, name: member.name, profileImageUrl: member.profileImageUrl });
              return (
                <div
                  key={member.id}
                  className="kw-row kw-press"
                  role="button"
                  tabIndex={0}
                  aria-current={isSel ? 'true' : undefined}
                  aria-pressed={selectMode ? checked : undefined}
                  style={{ cursor: 'pointer', ...(isSel || (selectMode && checked) ? { background: 'var(--kw-p-soft)' } : null), ...(isSel ? { boxShadow: 'inset 3px 0 0 var(--kw-p)' } : null) }}
                  onClick={open}
                  onKeyDown={(e) => { if (e.key === 'Enter') open(); }}
                >
                  {selectMode && <span className={`kw-check${checked ? ' is-on' : ''}`} style={{ flex: 'none' }}>{checked && <Check />}</span>}
                  {member.profileImageUrl ? (
                    <img src={member.profileImageUrl} alt="" style={{ width: 40, height: 40, borderRadius: '50%', objectFit: 'cover', flex: 'none' }} />
                  ) : (
                    <span className="kw-avatar">{(member.name || '?').charAt(0)}</span>
                  )}
                  <span className="kw-row-main">
                    <span style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', color: 'var(--kw-text)', fontSize: 15 }}>
                      <b>{member.name}</b>
                      {isSelf && <span className="kw-pill is-info">あなた</span>}
                      <span className={`kw-pill ${rolePillClass(member.role)}`}>{roleLabel(member.role)}</span>
                    </span>
                    {sub && <span className="kw-ellip">{sub}</span>}
                  </span>
                  {!isPc && !selectMode && acts.length > 0 && (
                    <button
                      className="kw-icon-btn is-bare"
                      aria-label={`${member.name}のメニュー`}
                      onClick={(e) => { e.stopPropagation(); setActionId(member.id); }}
                    >
                      <MoreHorizontal />
                    </button>
                  )}
                  {isPc && !selectMode && <ChevronRight className="kw-chev" />}
                </div>
              );
            })}
          </div>
        )}

        {selectMode && (
          <div className="kw-card" style={{ position: 'sticky', bottom: 'calc(12px + env(safe-area-inset-bottom, 0px))', zIndex: 5, flexDirection: 'row', flexWrap: 'wrap', gap: 8, padding: 10, boxShadow: '0 6px 24px rgba(0,0,0,.12)' }}>
            {hasDepartments && (
              <button type="button" className="kw-btn is-secondary is-sm" style={{ flex: 1 }} disabled={checkedIds.size === 0 || !!bulkBusy} onClick={() => { setBulkDeptMode('add'); setBulkDepts([]); setBulkSheet('dept'); }}><Building2 />部門を変更</button>
            )}
            <button type="button" className="kw-btn is-secondary is-sm" style={{ flex: 1 }} disabled={checkedIds.size === 0 || !!bulkBusy} onClick={() => { setBulkRole('member'); setBulkSheet('role'); }}><Shield />権限を変更</button>
            <button type="button" className="kw-btn is-secondary is-sm" style={{ flex: 1, color: 'var(--kw-ng)' }} disabled={checkedIds.size === 0 || !!bulkBusy || (checkedIds.size === 1 && checkedIds.has(currentUserId))} onClick={() => setBulkConfirm('delete')}><Trash2 />削除</button>
            {bulkBusy && <span className="kw-sub" style={{ width: '100%', textAlign: 'center' }}><Loader2 className="animate-spin" style={{ width: 14, height: 14, verticalAlign: -2 }} /> 処理中 {bulkBusy.done} / {bulkBusy.total}</span>}
          </div>
        )}

        {!selectMode && !isPc && (currentUserRole === 'admin' || canExportMatrix) && (
          <div className="kw-group">
            {currentUserRole === 'admin' && (
              <button className="kw-row" onClick={() => setShowDepartmentManagement(true)}>
                <span className="kw-ic"><Building2 /></span>
                <span className="kw-row-main"><b>部門管理</b></span>
                <ChevronRight className="kw-chev" />
              </button>
            )}
            {canExportMatrix && (
              <button className="kw-row" onClick={() => setShowRoster(true)}>
                <span className="kw-ic"><FileSpreadsheet /></span>
                <span className="kw-row-main"><b>名簿を書き出す</b></span>
                <ChevronRight className="kw-chev" />
              </button>
            )}
            {canExportMatrix && (
              <button className="kw-row" onClick={() => setShowMatrixCustomize(true)}>
                <span className="kw-ic"><Download /></span>
                <span className="kw-row-main"><b>出席マトリクス出力</b></span>
                <ChevronRight className="kw-chev" />
              </button>
            )}
          </div>
        )}

        {currentUserRole === 'admin' && onOpenInvite && (
          <div className="kw-group">
            <button type="button" className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={onOpenInvite}>
              <span className="kw-row-main"><b>メンバーを招待</b><span>招待リンク・招待コードを作る</span></span>
              <ChevronRight className="kw-chev" />
            </button>
          </div>
        )}
      </main>

      {renderSheets()}

      {/* 名簿の書き出し */}
      <KwSheet
        modal={rosterModal}
        title="名簿を書き出す"
        locked={rosterExporting}
        footer={
          <button className="kw-btn is-primary is-block" disabled={rosterExporting} onClick={() => handleExportRoster(rosterScope === 'filtered' && isFiltering ? filteredMembers.map(m => m.id) : null)}>
            {rosterExporting ? <Loader2 className="animate-spin" /> : <FileSpreadsheet />}
            {rosterExporting ? '作成中...' : 'Excelで書き出す'}
          </button>
        }
      >
        <div className="kw-field">
          <div className="kw-label">書き出す人</div>
          <div className="kw-group">
            {[{ k: 'all', l: `全員(${members.length}人)` }, { k: 'filtered', l: `今の絞り込み・検索の結果(${filteredMembers.length}人)` }].map(o => (
              <button key={o.k} className="kw-row" disabled={o.k === 'filtered' && !isFiltering} style={o.k === 'filtered' && !isFiltering ? { opacity: 0.45 } : undefined} onClick={() => setRosterScope(o.k as 'all' | 'filtered')}>
                <span className="kw-row-main"><b>{o.l}</b></span>
                <span className={`kw-radio${(rosterScope === o.k || (!isFiltering && o.k === 'all')) ? ' is-on' : ''}`} />
              </button>
            ))}
          </div>
        </div>
        <div className="kw-field">
          <div className="kw-label">シートの分け方</div>
          <div className="kw-group">
            {[{ k: 'none', l: '分けない(全員のみ)' }, ...(hasDepartments ? [{ k: 'department', l: '部門ごと' }] : []), { k: 'grade', l: '学年ごと' }, { k: 'role', l: '権限ごと' }].map(o => (
              <button key={o.k} className="kw-row" onClick={() => setRosterGroupBy(o.k as typeof rosterGroupBy)}>
                <span className="kw-row-main"><b>{o.l}</b></span>
                <span className={`kw-radio${rosterGroupBy === o.k ? ' is-on' : ''}`} />
              </button>
            ))}
          </div>
        </div>
        <p className="kw-sub" style={{ padding: '0 4px' }}>氏名・学籍番号・学年・学部・学科・コース・権限・役職{hasDepartments ? '・部門' : ''}・メール・参加日が入ります。学年や学部は本人のプロフィールの内容です。</p>
      </KwSheet>

      {/* 出席マトリクス出力 カスタマイズ */}
      <KwSheet
        modal={matrixCustomizeModal}
        title="出席マトリクスの出力"
        locked={matrixExporting}
        footer={
          <div style={{ display: 'flex', gap: 10 }}>
            <button className="kw-btn is-secondary is-block" disabled={matrixExporting} onClick={() => matrixCustomizeModal.requestClose()}>閉じる</button>
            <button
              className="kw-btn is-primary is-block"
              disabled={matrixExporting}
              onClick={() => { handleExportMatrix(); }}
            >
              {matrixExporting ? <Loader2 className="animate-spin" /> : <Download />}
              {matrixExporting ? '作成中...' : 'この設定で出力'}
            </button>
          </div>
        }
      >
        {/* 対象イベント (いま見ている年度の予定だけ) */}
        <div className="kw-field">
          <div className="kw-label">対象イベント{matrixYear !== null ? `（${matrixYear}年度）` : ''}</div>
          <div className="kw-group">
            {[{ k: 'ended', l: '開催済みのみ' }, { k: 'all', l: 'すべて' }].map(o => (
              <button key={o.k} className="kw-row" onClick={() => setMatrixEventScope(o.k as 'ended' | 'all')}>
                <span className="kw-row-main"><b>{o.l}</b></span>
                <span className={`kw-radio${matrixEventScope === o.k ? ' is-on' : ''}`} />
              </button>
            ))}
            <button className="kw-row" onClick={() => setMatrixOnlyWithParticipants(v => !v)}>
              <span className="kw-row-main"><b>参加者がいない回を除外する</b></span>
              <span className={`kw-check${matrixOnlyWithParticipants ? ' is-on' : ''}`}>{matrixOnlyWithParticipants && <Check />}</span>
            </button>
          </div>
        </div>

        {/* 列にするイベントの選択 */}
        <div className="kw-field">
          <div className="kw-label">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              列にするイベント
              {matrixDataLoading && <Loader2 className="animate-spin" style={{ width: 14, height: 14 }} />}
            </span>
          </div>
          {(() => {
            const events = matrixData?.events || [];
            const candidates = events
              .filter((e: any) => (matrixEventScope === 'ended' ? e.ended : true))
              .filter((e: any) => matrixOnlyWithParticipants ? (e.participantCount || 0) > 0 : true)
              .sort((a: any, b: any) => (a.eventDate || '').localeCompare(b.eventDate || ''));
            if (candidates.length === 0) {
              return <p className="kw-sub" style={{ padding: '0 4px' }}>{matrixDataLoading ? 'イベントを読み込み中...' : '対象となるイベントがありません'}</p>;
            }
            const candidateIds = candidates.map((e: any) => e.id);
            const selectedCount = candidateIds.filter((id: string) => !matrixExcludedEventIds.includes(id)).length;
            return (
              <>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 4px' }}>
                  <span className="kw-sub kw-num">{selectedCount}/{candidates.length} 件を選択中</span>
                  <div style={{ display: 'flex', gap: 4 }}>
                    <button type="button" className="kw-btn is-text" onClick={() => setMatrixExcludedEventIds([])}>全選択</button>
                    <button type="button" className="kw-btn is-text is-sub" onClick={() => setMatrixExcludedEventIds(candidateIds)}>全解除</button>
                  </div>
                </div>
                <div className="kw-group" style={{ maxHeight: 240, overflowY: 'auto' }}>
                  {candidates.map((e: any) => {
                    const checked = !matrixExcludedEventIds.includes(e.id);
                    const md = (e.eventDate || '').substring(5).replace('-', '/');
                    return (
                      <button
                        key={e.id}
                        className="kw-row"
                        style={{ minHeight: 52 }}
                        onClick={() => setMatrixExcludedEventIds(prev => checked ? [...prev, e.id] : prev.filter(id => id !== e.id))}
                      >
                        <span className={`kw-check${checked ? ' is-on' : ''}`}>{checked && <Check />}</span>
                        <span className="kw-sub kw-num" style={{ width: 44, flex: 'none' }}>{md}</span>
                        <span className="kw-row-main"><b className="kw-ellip" style={{ fontWeight: 500 }}>{e.title || '(無題)'}</b></span>
                      </button>
                    );
                  })}
                </div>
              </>
            );
          })()}
        </div>

        {/* 参加希望の表示 */}
        <div className="kw-field">
          <div className="kw-label">参加希望</div>
          <div className="kw-group">
            <button className="kw-row" onClick={() => setMatrixShowHopeful(v => !v)}>
              <span className="kw-row-main"><b>参加希望者を△で表示する</b></span>
              <span className={`kw-switch${matrixShowHopeful ? ' is-on' : ''}`} />
            </button>
          </div>
        </div>

        {/* 並び順 */}
        <div className="kw-field">
          <div className="kw-label">メンバーの並び順</div>
          <div className="kw-group">
            {[{ k: 'grade', l: '学年順' }, { k: 'academic', l: '学科順' }, { k: 'name', l: '名前順' }, { k: 'rateDesc', l: '出席率が高い順' }, { k: 'rateAsc', l: '出席率が低い順' }].map(o => (
              <button key={o.k} className="kw-row" onClick={() => setMatrixSort(o.k as typeof matrixSort)}>
                <span className="kw-row-main"><b>{o.l}</b></span>
                <span className={`kw-radio${matrixSort === o.k ? ' is-on' : ''}`} />
              </button>
            ))}
          </div>
        </div>

        {/* シートの分け方 */}
        <div className="kw-field">
          <div className="kw-label">シートの分け方</div>
          <div className="kw-group">
            {[{ k: 'none', l: '分けない（全体のみ）' }, { k: 'department', l: '部門ごと' }, { k: 'grade', l: '学年ごと' }, { k: 'academic', l: '学科ごと' }].map(o => (
              <button key={o.k} className="kw-row" onClick={() => setMatrixGroupBy(o.k as typeof matrixGroupBy)}>
                <span className="kw-row-main"><b>{o.l}</b></span>
                <span className={`kw-radio${matrixGroupBy === o.k ? ' is-on' : ''}`} />
              </button>
            ))}
          </div>
        </div>

        {/* 追加する列 */}
        <div className="kw-field">
          <div className="kw-label">追加する列</div>
          <div className="kw-chips">
            {[
              { k: 'position', l: '役職' }, { k: 'grade', l: '学年' }, { k: 'faculty', l: '学部' },
              { k: 'academic', l: '学科' }, { k: 'course', l: 'コース' }, { k: 'living', l: '生活状況' },
              { k: 'dept', l: '部門' }, { k: 'email', l: 'メール' },
            ].map(o => {
              const checked = (matrixCols as any)[o.k] as boolean;
              return (
                <button key={o.k} className={`kw-chip${checked ? ' is-on' : ''}`} aria-pressed={checked} onClick={() => setMatrixCols(prev => ({ ...prev, [o.k]: !checked }))}>
                  {o.l}
                </button>
              );
            })}
          </div>
        </div>
      </KwSheet>
    </div>
  );
}

/** 下から出る窓 (body へ portal)。中身は縦スクロール、下のボタンは固定 */
function KwSheet({ modal, title, footer, locked, children }: {
  modal: { render: boolean; closing: boolean; requestClose: () => void };
  title: string;
  footer?: React.ReactNode;
  locked?: boolean;
  children?: React.ReactNode;
}) {
  if (!modal.render) return null;
  const close = () => { if (!locked) modal.requestClose(); };
  return createPortal(
    <div className={`kw${modal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'transparent' }}>
      <button className="kw-scrim" aria-label="閉じる" onClick={close} />
      <div className="kw-sheet" style={{ gap: 16, maxHeight: '90%', paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
        <span className="kw-grab" />
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <h2 style={{ flex: 1, minWidth: 0 }} className="kw-ellip">{title}</h2>
          <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={close}><X /></button>
        </div>
        <div className="kw-scroll" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>{children}</div>
        {footer}
      </div>
    </div>,
    document.body
  );
}
