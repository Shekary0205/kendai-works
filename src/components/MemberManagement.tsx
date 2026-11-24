import { usePcLayout } from '../hooks/usePcLayout';
import { PcPageHead, pcWide } from './PcPageHead';
import React, { useState, useEffect, useMemo, useRef, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import { Shield, Trash2, Loader2, Briefcase, Check, X, Building2, ChevronRight, ChevronLeft, Search, Download, MoreHorizontal, SlidersHorizontal } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { ConfirmDialog } from './ConfirmDialog';
import { useBackButtonClose } from '../hooks/useBackButtonClose';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { compareAcademic, academicRank } from '../utils/academicOrder';
import { UserProfile } from './UserProfile';
import { DepartmentManagement } from './DepartmentManagement';
import { getCached, endpoints } from '../utils/dataCache';

interface Member {
  id: string;
  name: string;
  email: string;
  role: 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager';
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
  currentUserRole: 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager';
  onBack: () => void;
  /** 自分が団体から退出した後に呼ぶ (団体一覧から外して団体選択へ戻る) */
  onLeftOrganization?: () => void;
  onModalOpenChange?: (open: boolean) => void;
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
  const [matrixData, setMatrixData] = useState<{ events: any[]; members: any[]; departments: string[] } | null>(null);
  const [matrixDataLoading, setMatrixDataLoading] = useState(false);
  // 列に含めないイベントID（空＝全イベントを列にする。既存の挙動を維持）
  const [matrixExcludedEventIds, setMatrixExcludedEventIds] = useState<string[]>([]);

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

  // 部門管理画面表示用
  const [showDepartmentManagement, setShowDepartmentManagement] = useState(false);

  // 戻るボタンで部門管理画面 / メンバー詳細画面を閉じる
  useBackButtonClose(showDepartmentManagement, () => setShowDepartmentManagement(false));
  useBackButtonClose(!!selectedMember, () => setSelectedMember(null));
  // マトリクスのカスタマイズモーダル（開閉アニメーション＋戻るボタン対応）
  const matrixCustomizeModal = useAnimatedModal(showMatrixCustomize, () => setShowMatrixCustomize(false));

  // 絞り込み / 操作 / 権限変更 / 役職編集の下から出る窓
  const [showFilterSheet, setShowFilterSheet] = useState(false);
  const [actionId, setActionId] = useState<string | null>(null);
  const [roleSheetId, setRoleSheetId] = useState<string | null>(null);
  const [roleDraft, setRoleDraft] = useState<Member['role']>('member');
  const filterSheet = useAnimatedModal(showFilterSheet, () => setShowFilterSheet(false));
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
  // 詳細→一覧に戻ったら、開く前のスクロール位置へ復元する。
  useLayoutEffect(() => {
    if (selectedMember) return;
    if (savedScrollRef.current <= 0) return;
    const sp = getScrollParent(listRootRef.current);
    if (sp) sp.scrollTop = savedScrollRef.current;
  }, [selectedMember]);

  // 部門管理画面/メンバー詳細表示中はタブバーを非表示にする (Dashboard 経由)
  useEffect(() => {
    onModalOpenChange?.(showDepartmentManagement || !!selectedMember || showMatrixCustomize);
  }, [showDepartmentManagement, selectedMember, showMatrixCustomize, onModalOpenChange]);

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
    return () => window.removeEventListener('appRefresh', onRefresh);
  }, []);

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
  }, [organizationId, showDepartmentManagement, memberRefreshTick]);

  // 権限変更の確認ダイアログを表示
  const handleChangeRole = (memberId: string, newRole: 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager') => {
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
        const roleLabelMap: Record<string, string> = { admin: '管理者', member: '一般メンバー', accountant: '会計', secretary: '書記', attendance_manager: '一般メンバー(出席管理)' };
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
          // 退出した団体のダッシュボードを開いたままにしない
          if (onLeftOrganization) onLeftOrganization();
          else onBack();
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

  // ===== 全イベント出席マトリクスの Excel 出力 =====
  // 列が26を超えても安全な列レター生成（AA, AB...）。罫線等のセルアクセスは
  // 基本的に数値インデックス getCell(i) を使い、レターは mergeCells のみで使う。
  const colLetter = (n: number): string => {
    let s = '';
    while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
    return s;
  };

  // マトリクス用データを取得（イベント一覧＋メンバー＋部門）。モーダル表示時と出力時に使用。
  const loadMatrixData = async (resetSelection = false): Promise<{ events: any[]; members: any[]; departments: string[] } | null> => {
    try {
      setMatrixDataLoading(true);
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) { alert('ログインセッションが切れています'); return null; }
      const res = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/attendance-matrix`,
        { headers: { Authorization: `Bearer ${session.access_token}` } },
      );
      const r = await res.json();
      if (!res.ok || !r.success) { alert(r.error || '出席データの取得に失敗しました'); return null; }
      const data = { events: r.events || [], members: r.members || [], departments: r.departments || [] };
      setMatrixData(data);
      // モーダルを開いた時は既定で全イベント未選択にする（全て除外＝全イベントのidを除外集合へ）
      if (resetSelection) setMatrixExcludedEventIds((data.events || []).map((e: any) => e.id));
      return data;
    } catch (e) {
      console.error('[Matrix] load error:', e);
      alert('出席データの取得に失敗しました');
      return null;
    } finally {
      setMatrixDataLoading(false);
    }
  };

  // カスタマイズモーダルを開いたらイベント一覧を取得（列にするイベントの選択用・既定は全未選択）
  useEffect(() => {
    if (showMatrixCustomize) loadMatrixData(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showMatrixCustomize]);

  const handleExportMatrix = async () => {
    if (matrixExporting) return;
    setMatrixExporting(true);
    try {
      const r = matrixData || await loadMatrixData();
      if (!r) return; // 取得失敗時は loadMatrixData 内でアラート済み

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
      if (evs.length === 0) { alert('列に表示するイベントが選択されていません'); return; }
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
      const sortedMembers = [...allMembers].sort((a, b) => {
        const gradeAsc = gradeNum(a.grade) - gradeNum(b.grade);
        const academicAsc = compareAcademic(a.academicDepartment, b.academicDepartment);
        if (matrixSort === 'grade') return gradeAsc || academicAsc || a.name.localeCompare(b.name, 'ja');
        if (matrixSort === 'academic') return academicAsc || gradeAsc || a.name.localeCompare(b.name, 'ja');
        if (matrixSort === 'name') return a.name.localeCompare(b.name, 'ja');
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
        sh.getCell('A1').value = `${organizationName} 出席マトリクス${groupSuffix ? ' - ' + groupSuffix : ''}`;
        sh.mergeCells(`A1:${lastColL}1`);
        sh.getCell('A1').font = { size: 14, bold: true };
        sh.getCell('A1').alignment = { vertical: 'middle', horizontal: 'center' };
        sh.getRow(1).height = 26;
        sh.getCell('A2').value = `対象イベント: ${evs.length}回（${matrixEventScope === 'ended' ? '開催済み' : '全イベント'}）`;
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
      const now = new Date();
      const yyyy = now.getFullYear();
      const mm = String(now.getMonth() + 1).padStart(2, '0');
      const dd = String(now.getDate()).padStart(2, '0');
      const safeOrg = (organizationName || '団体').replace(/[\\/:*?"<>|]/g, '_');
      const filename = `出席マトリクス_${safeOrg}_${yyyy}${mm}${dd}.xlsx`;
      const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });

      const w = window as any;
      const isNative = !!(w.Capacitor && (
        (typeof w.Capacitor.isNativePlatform === 'function' && w.Capacitor.isNativePlatform()) ||
        w.Capacitor.platform === 'android' || w.Capacitor.platform === 'ios'
      ));
      if (isNative) {
        try {
          const [{ Filesystem, Directory }, { Share }] = await Promise.all([
            import('@capacitor/filesystem'), import('@capacitor/share'),
          ]);
          const base64 = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => { const res2 = reader.result as string; const idx = res2.indexOf(','); resolve(idx >= 0 ? res2.substring(idx + 1) : res2); };
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(blob);
          });
          const writeResult = await Filesystem.writeFile({ path: filename, data: base64, directory: Directory.Cache });
          await Share.share({ title: filename, text: `${organizationName} 出席マトリクス`, url: writeResult.uri, dialogTitle: 'Excelファイルを共有/保存' });
          return;
        } catch (nativeErr: any) {
          if (nativeErr?.message && nativeErr.message.toLowerCase().includes('cancel')) return;
          alert(`保存に失敗しました\n${nativeErr?.message || ''}`);
          return;
        }
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = filename; a.rel = 'noopener';
      document.body.appendChild(a); a.click();
      setTimeout(() => { try { document.body.removeChild(a); URL.revokeObjectURL(url); } catch {} }, 1000);
    } catch (e: any) {
      console.error('[Matrix] export error:', e);
      alert(`出力に失敗しました\n${e?.message || ''}`);
    } finally {
      setMatrixExporting(false);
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

  // プロフィール画面を表示
  if (selectedMember) {
    return (
      <UserProfile
        userId={selectedMember.id}
        userName={selectedMember.name}
        departments={departmentMap.get(selectedMember.id) || []}
        imageUrl={selectedMember.profileImageUrl}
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

  const roleOptions: { v: Member['role']; l: string }[] = [
    { v: 'member', l: '一般' },
    { v: 'admin', l: '管理者' },
    { v: 'accountant', l: '会計' },
    { v: 'secretary', l: '書記' },
    { v: 'attendance_manager', l: '一般(出席管理)' },
  ];
  const roleLabel = (r: Member['role']) => r === 'admin' ? '管理者' : r === 'accountant' ? '会計' : r === 'secretary' ? '書記' : r === 'attendance_manager' ? '出席管理' : '一般';
  const rolePillClass = (r: Member['role']) => r === 'admin' ? 'is-info' : r === 'accountant' ? 'is-ok' : r === 'secretary' ? 'is-wait' : '';

  const actionTarget = members.find(m => m.id === lastActionId.current);
  const roleTarget = members.find(m => m.id === lastRoleId.current);
  const positionTarget = members.find(m => m.id === lastPositionId.current);
  const clearFilters = () => { setFilterDepartment(''); setFilterRole(''); setFilterName(''); };

  const statItems = [
    { l: '総メンバー', n: members.length },
    { l: '管理者', n: adminCount },
    { l: '会計', n: accountantCount },
    { l: '一般', n: memberCount },
  ];

  return (
    <div className="kw kw-enter" style={isPc ? pcWide(rootStyle) : rootStyle} ref={listRootRef}>
      {isPc ? (
        <PcPageHead title="メンバー管理">
          {hasDepartments && (
            <button type="button" className="kw-btn is-secondary" style={{ background: (filterDepartment || filterRole) ? 'var(--kw-p-soft)' : 'var(--kw-surface)', color: (filterDepartment || filterRole) ? 'var(--kw-p)' : undefined }} onClick={() => setShowFilterSheet(true)}><SlidersHorizontal />絞り込み</button>
          )}
          {currentUserRole === 'admin' && (
            <button type="button" className="kw-btn is-secondary" style={{ background: 'var(--kw-surface)' }} onClick={() => setShowDepartmentManagement(true)}><Building2 />部門管理</button>
          )}
          {canExportMatrix && (
            <button type="button" className="kw-btn is-secondary" style={{ background: 'var(--kw-surface)' }} onClick={() => setShowMatrixCustomize(true)}><Download />出席マトリクス出力</button>
          )}
        </PcPageHead>
      ) : (
      <header className="kw-top is-sub">
        {backBtn}
        <h1>メンバー管理</h1>
        {hasDepartments ? (
          <button className="kw-icon-btn" aria-label="絞り込み" onClick={() => setShowFilterSheet(true)}>
            <SlidersHorizontal />
            {(!!filterDepartment || !!filterRole) && <span className="kw-dot" />}
          </button>
        ) : (
          <span className="kw-top-space" />
        )}
      </header>
      )}

      <main className="kw-body" style={{ gap: 14 }}>
        {!isPc && <p className="kw-sub" style={{ padding: '0 4px' }}>{organizationName}</p>}

        <div className="kw-stats" style={{ gridTemplateColumns: 'repeat(4, 1fr)', gap: 8 }}>
          {statItems.map(s => (
            <div key={s.l} className="kw-stat" style={{ padding: '12px 6px', alignItems: 'center' }}>
              <span>{s.l}</span>
              <b className="kw-num" style={{ fontSize: 18 }}>{s.n}</b>
            </div>
          ))}
        </div>

        <div className="kw-search">
          <Search />
          <input
            type="text"
            value={filterName}
            onChange={(e) => setFilterName(e.target.value)}
            placeholder="名前で検索"
          />
          {filterName && (
            <button type="button" onClick={() => setFilterName('')} aria-label="検索をクリア" style={{ display: 'grid', placeItems: 'center' }}>
              <X style={{ width: 18, height: 18 }} />
            </button>
          )}
        </div>

        <section className="kw-sec">
          <div className="kw-sec-h">
            <h2>メンバー一覧</h2>
            {isFiltering && <span className="kw-sub kw-num">{filteredMembers.length} / {members.length}件</span>}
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
          ) : isPc ? (
            <div className="kw-group">
              <table className="pc-tbl">
                <thead>
                  <tr><th>名前</th><th>権限</th><th>役職</th>{hasDepartments && <th>部門</th>}<th>参加日</th><th className="is-wide">忙しさ</th><th style={{ width: 120 }}><span className="sr-only">操作</span></th></tr>
                </thead>
                <tbody>
                  {filteredMembers.map((member) => {
                    const isSelf = member.id === currentUserId;
                    const canRole = currentUserRole === 'admin' && !isSelf;
                    const canPos = currentUserRole === 'admin';
                    const canDel = currentUserRole === 'admin' || isSelf;
                    const actionCount = (canRole ? 1 : 0) + (canPos ? 1 : 0) + (canDel ? 1 : 0);
                    const depts = hasDepartments ? (departmentMap.get(member.id) || []) : [];
                    const open = () => openMemberDetail({ id: member.id, name: member.name, profileImageUrl: member.profileImageUrl });
                    return (
                      <tr key={member.id} role="button" tabIndex={0} onClick={open} onKeyDown={(e) => { if (e.key === 'Enter') open(); }}>
                        <td className="is-grow">
                          <span style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
                            {member.profileImageUrl ? (
                              <img src={member.profileImageUrl} alt="" style={{ width: 40, height: 40, borderRadius: '50%', objectFit: 'cover', flex: 'none' }} />
                            ) : (
                              <span className="kw-avatar">{(member.name || '?').charAt(0)}</span>
                            )}
                            <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
                              <span style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}><b className="kw-ellip">{member.name}</b>{isSelf && <span className="kw-pill is-info">あなた</span>}</span>
                              <span className="kw-sub kw-ellip">{member.email}</span>
                            </span>
                          </span>
                        </td>
                        <td className="is-nowrap"><span className={`kw-pill ${rolePillClass(member.role)}`}>{roleLabel(member.role)}</span></td>
                        <td className="is-nowrap">{member.position || '一般メンバー'}</td>
                        {hasDepartments && <td className="is-nowrap"><span className="kw-ellip pc-tbl-dept" title={depts.join('、')}>{depts.join('、')}</span></td>}
                        <td style={{ whiteSpace: 'nowrap' }}>{new Date(member.joinedDate).toLocaleDateString('ja-JP')}</td>
                        <td className="is-nowrap is-wide">{getBusynessLabel(member.busynessLevel)}</td>
                        <td className="is-nowrap" style={{ textAlign: 'right' }}>
                          {actionCount > 1 && (
                            <button type="button" className="kw-btn is-secondary is-sm" aria-label={`${member.name}の操作`} onClick={(e) => { e.stopPropagation(); setActionId(member.id); }}>操作</button>
                          )}
                          {actionCount === 1 && canDel && (
                            <button type="button" className="kw-btn is-secondary is-sm" style={{ color: 'var(--kw-ng)' }} onClick={(e) => { e.stopPropagation(); handleDeleteMember(member.id, member.name); }}>{isSelf ? '退出する' : '削除'}</button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="kw-group kw-swap" key={`${filterName}|${filterDepartment}|${filterRole}`}>
              {filteredMembers.map((member) => {
                const isSelf = member.id === currentUserId;
                const canRole = currentUserRole === 'admin' && !isSelf;
                const canPos = currentUserRole === 'admin';
                const canDel = currentUserRole === 'admin' || isSelf;
                const actionCount = (canRole ? 1 : 0) + (canPos ? 1 : 0) + (canDel ? 1 : 0);
                const depts = hasDepartments ? (departmentMap.get(member.id) || []) : [];
                return (
                  <div
                    key={member.id}
                    className="kw-row kw-press"
                    role="button"
                    tabIndex={0}
                    style={{ cursor: 'pointer', alignItems: 'flex-start' }}
                    onClick={() => openMemberDetail({ id: member.id, name: member.name, profileImageUrl: member.profileImageUrl })}
                    onKeyDown={(e) => { if (e.key === 'Enter') openMemberDetail({ id: member.id, name: member.name, profileImageUrl: member.profileImageUrl }); }}
                  >
                    {member.profileImageUrl ? (
                      <img src={member.profileImageUrl} alt={member.name} style={{ width: 40, height: 40, borderRadius: '50%', objectFit: 'cover', flex: 'none', marginTop: 2 }} />
                    ) : (
                      <span className="kw-avatar" style={{ marginTop: 2 }}>{(member.name || '?').charAt(0)}</span>
                    )}
                    <span className="kw-row-main">
                      <span style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', color: 'var(--kw-text)', fontSize: 15 }}>
                        <b>{member.name}</b>
                        {isSelf && <span className="kw-pill is-info">あなた</span>}
                        <span className={`kw-pill ${rolePillClass(member.role)}`}>{roleLabel(member.role)}</span>
                      </span>
                      <span className="kw-ellip">
                        {member.position || '一般メンバー'}
                        {depts.length > 0 ? ` ・ ${depts.join('、')}` : ''}
                      </span>
                      <span className="kw-ellip">{member.email}</span>
                      <span className="kw-ellip">参加日 {new Date(member.joinedDate).toLocaleDateString('ja-JP')} ・ 忙しさ {getBusynessLabel(member.busynessLevel)}</span>
                    </span>
                    {actionCount > 1 && (
                      <button
                        className="kw-icon-btn is-bare"
                        aria-label={`${member.name}の操作`}
                        onClick={(e) => { e.stopPropagation(); setActionId(member.id); }}
                      >
                        <MoreHorizontal />
                      </button>
                    )}
                    {actionCount === 1 && canDel && (
                      <button
                        className="kw-icon-btn is-bare"
                        style={{ color: 'var(--kw-ng)' }}
                        aria-label={isSelf ? '退出する' : 'メンバーを削除'}
                        onClick={(e) => { e.stopPropagation(); handleDeleteMember(member.id, member.name); }}
                      >
                        <Trash2 />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {!isPc && (currentUserRole === 'admin' || canExportMatrix) && (
          <div className="kw-group">
            {currentUserRole === 'admin' && (
              <button className="kw-row" onClick={() => setShowDepartmentManagement(true)}>
                <span className="kw-ic"><Building2 /></span>
                <span className="kw-row-main"><b>部門管理</b></span>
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

        <p className="kw-sub" style={{ padding: '0 4px' }}>招待コード・招待リンクは設定画面から生成できます</p>
      </main>

      {/* 絞り込み */}
      <KwSheet modal={filterSheet} title="絞り込み" footer={
        <div style={{ display: 'flex', gap: 10 }}>
          <button className="kw-btn is-secondary is-block" onClick={() => { setFilterDepartment(''); setFilterRole(''); }}>クリア</button>
          <button className="kw-btn is-primary is-block" onClick={filterSheet.requestClose}>この条件で表示</button>
        </div>
      }>
        <div className="kw-field">
          <div className="kw-label">部門</div>
          <div className="kw-chips">
            {[{ v: '', l: 'すべて' }, ...availableDepartments.map(d => ({ v: d, l: d })), { v: '__none__', l: '部門未所属' }].map(o => (
              <button key={o.v || 'all'} className={`kw-chip${filterDepartment === o.v ? ' is-on' : ''}`} aria-pressed={filterDepartment === o.v} onClick={() => setFilterDepartment(o.v)}>{o.l}</button>
            ))}
          </div>
        </div>
        <div className="kw-field">
          <div className="kw-label">権限</div>
          <div className="kw-chips">
            {[{ v: '', l: 'すべて' }, { v: 'admin', l: '管理者' }, { v: 'accountant', l: '会計' }, { v: 'secretary', l: '書記' }, { v: 'attendance_manager', l: '一般メンバー(出席管理)' }, { v: 'member', l: '一般メンバー' }].map(o => (
              <button key={o.v || 'all'} className={`kw-chip${filterRole === o.v ? ' is-on' : ''}`} aria-pressed={filterRole === o.v} onClick={() => setFilterRole(o.v)}>{o.l}</button>
            ))}
          </div>
        </div>
      </KwSheet>

      {/* メンバーの操作 */}
      <KwSheet modal={actionSheet} title={actionTarget?.name || '操作'}>
        {actionTarget && (
          <div className="kw-group">
            {currentUserRole === 'admin' && actionTarget.id !== currentUserId && (
              <button className="kw-row" onClick={() => {
                setRoleDraft(actionTarget.role);
                setRoleSheetId(actionTarget.id);
                setActionId(null);
              }}>
                <span className="kw-ic"><Shield /></span>
                <span className="kw-row-main"><b>権限を変更</b></span>
              </button>
            )}
            {currentUserRole === 'admin' && (
              <button className="kw-row" onClick={() => {
                startEditingPosition(actionTarget);
                setActionId(null);
              }}>
                <span className="kw-ic"><Briefcase /></span>
                <span className="kw-row-main"><b>役職を編集</b></span>
              </button>
            )}
            {(currentUserRole === 'admin' || actionTarget.id === currentUserId) && (
              <button className="kw-row" style={{ color: 'var(--kw-ng)' }} onClick={() => {
                const t = actionTarget;
                setActionId(null);
                handleDeleteMember(t.id, t.name);
              }}>
                <span className="kw-ic is-ng"><Trash2 /></span>
                <span className="kw-row-main"><b>{actionTarget.id === currentUserId ? '退出する' : 'メンバーを削除'}</b></span>
              </button>
            )}
          </div>
        )}
      </KwSheet>

      {/* 権限を変更 */}
      <KwSheet modal={roleSheet} title="権限を変更" footer={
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
          {roleOptions.map(o => (
            <button key={o.v} className="kw-row" onClick={() => setRoleDraft(o.v)}>
              <span className="kw-row-main"><b>{o.l}</b></span>
              <span className={`kw-radio${roleDraft === o.v ? ' is-on' : ''}`} />
            </button>
          ))}
        </div>
      </KwSheet>

      {/* 役職を編集 */}
      <KwSheet modal={positionSheet} title="役職を編集" footer={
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
          placeholder="役職名を入力"
          autoFocus
        />
      </KwSheet>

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
              : roleChangeTarget.newRole === 'attendance_manager'
              ? `${roleChangeTarget.name}さんを「一般メンバー(出席管理)」に変更してよろしいですか？\n出席の訂正・出席マトリクスの出力・日程調整やカレンダーの管理など、出席・スケジュール管理に関する管理者権限が利用できるようになります。`
              : `${roleChangeTarget.name}さんを一般メンバーに変更してよろしいですか？\n現在の権限が削除されます。`
            : ''
        }
        confirmText={isChangingRole ? '変更中...' : '変更する'}
        cancelText="キャンセル"
        onConfirm={executeRoleChange}
        onCancel={cancelRoleChange}
      />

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
              onClick={() => { matrixCustomizeModal.requestClose(); handleExportMatrix(); }}
            >
              {matrixExporting ? <Loader2 className="animate-spin" /> : <Download />}
              この設定で出力
            </button>
          </div>
        }
      >
        {/* 対象イベント */}
        <div className="kw-field">
          <div className="kw-label">対象イベント</div>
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
