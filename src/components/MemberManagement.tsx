import React, { useState, useEffect, useMemo, useRef, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import { Users, Shield, Trash2, Activity, ArrowLeft, Loader2, User, Briefcase, Check, X, Building2, ChevronRight, Filter, Wallet, Search, Download, SlidersHorizontal } from 'lucide-react';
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
  const [selectedMember, setSelectedMember] = useState<{ id: string; name: string } | null>(null);

  // 部門管理画面表示用
  const [showDepartmentManagement, setShowDepartmentManagement] = useState(false);

  // 戻るボタンで部門管理画面 / メンバー詳細画面を閉じる
  useBackButtonClose(showDepartmentManagement, () => setShowDepartmentManagement(false));
  useBackButtonClose(!!selectedMember, () => setSelectedMember(null));
  // マトリクスのカスタマイズモーダル（開閉アニメーション＋戻るボタン対応）
  const matrixCustomizeModal = useAnimatedModal(showMatrixCustomize, () => setShowMatrixCustomize(false));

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
  const openMemberDetail = (m: { id: string; name: string }) => {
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
    <div className="space-y-6" ref={listRootRef}>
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

          {/* 管理者・出席管理担当: 全イベント出席マトリクスの Excel 出力 */}
          {canExportMatrix && (
            <button
              onClick={() => setShowMatrixCustomize(true)}
              className="group flex items-center gap-3 w-full sm:w-auto px-4 py-3 rounded-xl transition-all text-left text-white"
              style={{ backgroundColor: '#059669' }}
            >
              <div className="w-10 h-10 bg-white/20 rounded-lg flex items-center justify-center flex-shrink-0">
                <Download className="w-5 h-5 text-white" />
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-sm font-bold">出席マトリクス出力</p>
                <p className="text-xs text-white/80 mt-0.5">全イベントの出欠をExcelで</p>
              </div>
              <ChevronRight className="w-5 h-5 text-white/90 group-hover:translate-x-0.5 transition-transform flex-shrink-0" />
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
                  <option value="attendance_manager">一般メンバー(出席管理)</option>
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
                onClick={() => openMemberDetail({ id: member.id, name: member.name })}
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
                        style={member.role === 'attendance_manager' ? { backgroundColor: '#ffedd5', color: '#c2410c' } : undefined}
                      >
                        {member.role === 'admin' ? '管理者' : member.role === 'accountant' ? '会計' : member.role === 'secretary' ? '書記' : member.role === 'attendance_manager' ? '出席管理' : '一般'}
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
                        onChange={(e) => handleChangeRole(member.id, e.target.value as 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager')}
                        className="px-3 py-1 border-2 border-purple-500 text-purple-500 rounded-lg hover:bg-purple-50 transition-colors text-sm bg-white"
                      >
                        <option value="member">一般</option>
                        <option value="admin">管理者</option>
                        <option value="accountant">会計</option>
                        <option value="secretary">書記</option>
                        <option value="attendance_manager">一般(出席管理)</option>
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

      {/* 出席マトリクス出力 カスタマイズモーダル */}
      {matrixCustomizeModal.render && createPortal(
        <div
          className={`fixed inset-0 flex items-end sm:items-center justify-center p-4 bg-black/50 ${matrixCustomizeModal.closing ? 'animate-modal-fade-out' : 'animate-modal-fade-in'}`}
          style={{ zIndex: 1000, backdropFilter: 'blur(8px)', WebkitBackdropFilter: 'blur(8px)' }}
          onClick={() => !matrixExporting && matrixCustomizeModal.requestClose()}
        >
          <div
            className={`bg-white w-full max-w-md sm:rounded-2xl rounded-t-2xl flex flex-col overflow-hidden ${matrixCustomizeModal.closing ? 'animate-modal-slide-down' : 'animate-modal-slide-up'}`}
            style={{ maxHeight: '85vh' }}
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-center justify-between p-4 border-b flex-shrink-0">
              <h3 className="font-bold text-gray-900 flex items-center gap-2">
                <SlidersHorizontal className="w-4 h-4 text-gray-600" />
                出席マトリクスの出力
              </h3>
              <button onClick={() => !matrixExporting && matrixCustomizeModal.requestClose()} className="p-1 hover:bg-gray-100 rounded">
                <X className="w-5 h-5 text-gray-500" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-5">
              <p className="text-xs text-gray-400">名前・各回の出欠（⚫/×/△/空欄）・出席集計は常に出力されます。</p>

              {/* 対象イベント */}
              <div>
                <p className="text-sm font-bold text-gray-700 mb-2">対象イベント</p>
                <div className="space-y-1.5">
                  {[{ k: 'ended', l: '開催済みのみ' }, { k: 'all', l: 'すべて' }].map(o => {
                    const active = matrixEventScope === o.k;
                    return (
                      <label key={o.k} className={`flex items-center gap-2 px-3 py-2 rounded-lg border cursor-pointer ${active ? 'bg-indigo-50 border-indigo-300' : 'bg-gray-50 border-gray-200'}`}>
                        <input type="radio" name="matrixScope" checked={active} onChange={() => setMatrixEventScope(o.k as any)} />
                        <span className="text-sm text-gray-800">{o.l}</span>
                      </label>
                    );
                  })}
                </div>
                <label className="flex items-center gap-2 mt-2 px-1 cursor-pointer">
                  <input type="checkbox" checked={matrixOnlyWithParticipants} onChange={() => setMatrixOnlyWithParticipants(v => !v)} />
                  <span className="text-sm text-gray-700">参加者がいない回を除外する</span>
                </label>
              </div>

              {/* 列にするイベントの選択 */}
              <div>
                <div className="flex items-center gap-2 mb-2">
                  <p className="text-sm font-bold text-gray-700">列にするイベント</p>
                  {matrixDataLoading && <Loader2 className="w-3.5 h-3.5 animate-spin text-gray-400" />}
                </div>
                {(() => {
                  const events = matrixData?.events || [];
                  const candidates = events
                    .filter((e: any) => (matrixEventScope === 'ended' ? e.ended : true))
                    .filter((e: any) => matrixOnlyWithParticipants ? (e.participantCount || 0) > 0 : true)
                    .sort((a: any, b: any) => (a.eventDate || '').localeCompare(b.eventDate || ''));
                  if (candidates.length === 0) {
                    return <p className="text-xs text-gray-400 py-2">{matrixDataLoading ? 'イベントを読み込み中...' : '対象となるイベントがありません'}</p>;
                  }
                  const candidateIds = candidates.map((e: any) => e.id);
                  const selectedCount = candidateIds.filter((id: string) => !matrixExcludedEventIds.includes(id)).length;
                  return (
                    <>
                      <div className="flex items-center justify-between mb-1.5">
                        <span className="text-xs text-gray-500">{selectedCount}/{candidates.length} 件を選択中</span>
                        <div className="flex gap-3">
                          <button type="button" onClick={() => setMatrixExcludedEventIds([])} className="text-xs text-blue-600 hover:underline">全選択</button>
                          <button type="button" onClick={() => setMatrixExcludedEventIds(candidateIds)} className="text-xs text-gray-500 hover:underline">全解除</button>
                        </div>
                      </div>
                      <div className="max-h-48 overflow-y-auto border border-gray-200 rounded-lg divide-y divide-gray-100">
                        {candidates.map((e: any) => {
                          const checked = !matrixExcludedEventIds.includes(e.id);
                          const md = (e.eventDate || '').substring(5).replace('-', '/');
                          return (
                            <label key={e.id} className="flex items-center gap-2 px-3 py-2 cursor-pointer hover:bg-gray-50">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => setMatrixExcludedEventIds(prev => checked ? [...prev, e.id] : prev.filter(id => id !== e.id))}
                              />
                              <span className="text-xs text-gray-400 flex-shrink-0" style={{ width: '2.6rem' }}>{md}</span>
                              <span className="text-sm text-gray-800 truncate flex-1">{e.title || '(無題)'}</span>
                            </label>
                          );
                        })}
                      </div>
                      <p className="text-xs text-gray-400 mt-1.5">チェックしたイベントだけが列として出力されます。</p>
                    </>
                  );
                })()}
              </div>

              {/* 参加希望の表示 */}
              <div>
                <p className="text-sm font-bold text-gray-700 mb-2">参加希望</p>
                <label className="flex items-center gap-2 px-3 py-2 rounded-lg border cursor-pointer bg-gray-50 border-gray-200">
                  <input type="checkbox" checked={matrixShowHopeful} onChange={() => setMatrixShowHopeful(v => !v)} />
                  <span className="text-sm text-gray-800">参加希望者を△で表示する</span>
                </label>
                <p className="text-xs text-gray-400 mt-1.5">担当者ではないが参加希望に登録されたメンバーを各回の列に△で表示します。</p>
              </div>

              {/* 並び順 */}
              <div>
                <p className="text-sm font-bold text-gray-700 mb-2">メンバーの並び順</p>
                <div className="space-y-1.5">
                  {[{ k: 'grade', l: '学年順' }, { k: 'academic', l: '学科順' }, { k: 'name', l: '名前順' }, { k: 'rateDesc', l: '出席率が高い順' }, { k: 'rateAsc', l: '出席率が低い順' }].map(o => {
                    const active = matrixSort === o.k;
                    return (
                      <label key={o.k} className={`flex items-center gap-2 px-3 py-2 rounded-lg border cursor-pointer ${active ? 'bg-indigo-50 border-indigo-300' : 'bg-gray-50 border-gray-200'}`}>
                        <input type="radio" name="matrixSort" checked={active} onChange={() => setMatrixSort(o.k as any)} />
                        <span className="text-sm text-gray-800">{o.l}</span>
                      </label>
                    );
                  })}
                </div>
              </div>

              {/* シートの分け方 */}
              <div>
                <p className="text-sm font-bold text-gray-700 mb-2">シートの分け方</p>
                <div className="space-y-1.5">
                  {[{ k: 'none', l: '分けない（全体のみ）' }, { k: 'department', l: '部門ごと' }, { k: 'grade', l: '学年ごと' }, { k: 'academic', l: '学科ごと' }].map(o => {
                    const active = matrixGroupBy === o.k;
                    return (
                      <label key={o.k} className={`flex items-center gap-2 px-3 py-2 rounded-lg border cursor-pointer ${active ? 'bg-indigo-50 border-indigo-300' : 'bg-gray-50 border-gray-200'}`}>
                        <input type="radio" name="matrixGroup" checked={active} onChange={() => setMatrixGroupBy(o.k as any)} />
                        <span className="text-sm text-gray-800">{o.l}</span>
                      </label>
                    );
                  })}
                </div>
                <p className="text-xs text-gray-400 mt-1.5">「全体」シートは常に出力されます</p>
              </div>

              {/* 追加する列 */}
              <div>
                <p className="text-sm font-bold text-gray-700 mb-2">追加する列</p>
                <div className="grid grid-cols-2 gap-2">
                  {[
                    { k: 'position', l: '役職' }, { k: 'grade', l: '学年' }, { k: 'faculty', l: '学部' },
                    { k: 'academic', l: '学科' }, { k: 'course', l: 'コース' }, { k: 'living', l: '生活状況' },
                    { k: 'dept', l: '部門' }, { k: 'email', l: 'メール' },
                  ].map(o => {
                    const checked = (matrixCols as any)[o.k];
                    return (
                      <label key={o.k} className={`flex items-center gap-2 px-3 py-2 rounded-lg border cursor-pointer ${checked ? 'bg-indigo-50 border-indigo-300 text-indigo-700' : 'bg-gray-50 border-gray-200 text-gray-700'}`}>
                        <input type="checkbox" checked={checked} onChange={() => setMatrixCols(prev => ({ ...prev, [o.k]: !checked }))} />
                        <span className="text-sm">{o.l}</span>
                      </label>
                    );
                  })}
                </div>
              </div>
            </div>

            <div className="p-4 border-t flex-shrink-0 flex gap-2">
              <button
                onClick={() => matrixCustomizeModal.requestClose()}
                disabled={matrixExporting}
                className="flex-1 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 text-sm font-medium disabled:opacity-50"
              >
                閉じる
              </button>
              <button
                onClick={() => { matrixCustomizeModal.requestClose(); handleExportMatrix(); }}
                disabled={matrixExporting}
                className="flex-1 py-2 text-white rounded-lg disabled:opacity-50 text-sm font-bold flex items-center justify-center gap-1.5"
                style={{ backgroundColor: '#059669' }}
              >
                {matrixExporting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
                この設定で出力
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}
