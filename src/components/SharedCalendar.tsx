import React, { useState, useEffect, useCallback, useMemo, useRef, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import { useMemberFilter } from './MemberFilterBar';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { useBackButtonClose } from '../hooks/useBackButtonClose';
import { ChevronLeft, ChevronRight, Plus, X, Users as UsersIcon, UserPlus, Building2, Send, Pencil, Trash2, Loader2, User, Clock, Calendar as CalendarIcon, MapPin, FileText, CheckSquare, Square, Bell, BellOff, Download, ExternalLink, Link2, Search, SlidersHorizontal } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { prefetch, endpoints, getCached, writeCache } from '../utils/dataCache';
import { compareAcademic, academicRank } from '../utils/academicOrder';

// 日付文字列（YYYY-MM-DD または ISO形式）をローカルタイムゾーンのDateオブジェクトに変換
const parseDateString = (dateString: string): Date => {
  // ISO形式（例: 2026-02-07T00:00:00+00:00）の場合は最初の10文字だけ使う
  const dateOnly = dateString.substring(0, 10);
  const [year, month, day] = dateOnly.split('-').map(Number);
  return new Date(year, month - 1, day);
};

// DateオブジェクトをYYYY-MM-DD形式の文字列に変換（ローカルタイムゾーン）
const formatDateToString = (date: Date): string => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

interface Participant {
  id: string;
  name: string;
}

interface Event {
  id: string;
  title: string;
  date: Date;
  startTime: string;
  endTime: string;
  location?: string;
  description: string;
  participants: Participant[];
  color: string;
  sharedWith?: string[];
  participatingOrganizations?: string;
  participants_only?: boolean; // 限定公開（参加者にのみ表示）
  createdBy?: string;
  createdByName?: string;
  isShared?: boolean;
  sharedFrom?: string;
  // 他団体イベント用
  fromOrganizationId?: string;
  fromOrganizationName?: string;
}

interface UserOrganization {
  id: string;
  name: string;
}

interface Task {
  id: string;
  title: string;
  dueDate: Date;
  completed: boolean;
  projectName?: string;
  projectId?: string;
  description?: string;
  assignees?: { id: string; name: string }[];
  // 他団体タスク用
  fromOrganizationId?: string;
  fromOrganizationName?: string;
}

interface Member {
  id: string;
  name: string;
  role?: string;
  position?: string;
}

interface SharedCalendarProps {
  organizationName: string;
  organizationId: string;
  organizationMembers: Member[];
  currentUserId: string;
  userRole?: 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager';
  onNavigateToTask?: (taskId: string, projectId?: string) => void;
  initialShowTasks?: boolean;
  onShowTasksChange?: (show: boolean) => void;
  onModalOpenChange?: (open: boolean) => void;
}

// 団体リスト（共有先選択用）
const ORGANIZATIONS = [
  { id: 'org-001', name: '学友会執行部' },
  { id: 'org-002', name: '藤龍祭実行委員会' },
  { id: 'org-003', name: '体育祭実行委員会' },
  { id: 'org-004', name: 'KPAL' },
  { id: 'org-005', name: '部長会' },
];

export function SharedCalendar({ organizationName, organizationId, organizationMembers, currentUserId, userRole = 'member', onNavigateToTask, initialShowTasks = false, onShowTasksChange, onModalOpenChange }: SharedCalendarProps) {
  const [currentDate, setCurrentDate] = useState(new Date());

  // 現在月のキャッシュから初期events/sharedEventsを同期取得
  const buildInitialFromCache = (date: Date) => {
    const cache = getCached<any>(endpoints.events(organizationId, date.getFullYear(), date.getMonth() + 1));
    if (!cache?.data?.success) return { events: [], sharedEvents: [], hasCache: false };
    const result = cache.data;
    const evs = (result.events || []).map((e: any) => ({
      id: e.id, title: e.title, date: parseDateString(e.event_date),
      startTime: e.start_time?.substring(0, 5) || '', endTime: e.end_time?.substring(0, 5) || '',
      location: e.location || '', description: e.description, color: e.color,
      createdBy: e.created_by, createdByName: e.createdByName,
      participants: e.participants || [], sharedWith: e.sharedWith || [],
      participatingOrganizations: e.participating_organizations || '',
      participants_only: e.participants_only || false,
    }));
    const shared = (result.sharedEvents || []).map((e: any) => ({
      id: e.id, title: e.title, date: parseDateString(e.event_date),
      startTime: e.start_time?.substring(0, 5) || '', endTime: e.end_time?.substring(0, 5) || '',
      location: e.location || '', description: e.description, color: e.color,
      createdBy: e.created_by, createdByName: e.createdByName,
      participants: e.participants || [], isShared: true, sharedFrom: e.sharedFrom,
      participatingOrganizations: e.participating_organizations || '',
      participants_only: e.participants_only || false,
    }));
    return { events: evs, sharedEvents: shared, hasCache: true };
  };
  const initial = buildInitialFromCache(new Date());

  const [events, setEvents] = useState<Event[]>(initial.events);
  const [sharedEvents, setSharedEvents] = useState<Event[]>(initial.sharedEvents);
  const [otherOrgEvents, setOtherOrgEvents] = useState<Event[]>([]);
  const [loading, setLoading] = useState(!initial.hasCache);
  // 月の読み込み失敗表示用。fetchGenRef は古い月の遅延応答が現在の月を上書きしないための世代番号
  const [loadError, setLoadError] = useState(false);
  const fetchGenRef = useRef(0);
  const [showEventModal, setShowEventModal] = useState(false);
  const [showEventDetail, setShowEventDetail] = useState(false);
  // 日付タップで開く「その日のイベント一覧」モーダル
  const [showDayEvents, setShowDayEvents] = useState(false);
  // タイムラインの1列の最小幅(px)。列数×この幅が収まらないときはイベント領域を横スクロールする
  const DAY_MINCOL = 120;
  // タイムラインのイベント領域(横スクロール)の状態。端のフェード表示と◀▶ボタンに使う。
  // left: 左にスクロール済みの分がある / right: まだ右に隠れている列がある
  const dayHScrollRef = useRef<HTMLDivElement>(null);
  const [dayHScroll, setDayHScroll] = useState<{ left: boolean; right: boolean }>({ left: false, right: false });
  const updateDayHScroll = useCallback(() => {
    const el = dayHScrollRef.current;
    if (!el) { setDayHScroll(prev => (prev.left || prev.right) ? { left: false, right: false } : prev); return; }
    const left = el.scrollLeft > 2;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setDayHScroll(prev => (prev.left === left && prev.right === right) ? prev : { left, right });
  }, []);

  // スケジュール詳細・編集モーダルが開いている間は親 (Dashboard) の
  // タブバーを非表示にしてもらうため、状態変化を通知
  useEffect(() => {
    onModalOpenChange?.(showEventModal || showEventDetail || showDayEvents);
  }, [showEventModal, showEventDetail, showDayEvents, onModalOpenChange]);

  // アンマウント時もOFFを通知（クリーンアップ）
  useEffect(() => {
    return () => onModalOpenChange?.(false);
  }, [onModalOpenChange]);
  const [selectedDate, setSelectedDate] = useState<Date | null>(null);
  const [selectedEvent, setSelectedEvent] = useState<Event | null>(null);
  // タイムラインのモーダルを開いた/日付が変わった直後に、横のはみ出しの有無を実測する
  // （描画前に判定してちらつかせない）。
  // ※ 依存配列で selectedDate を参照するため、必ず selectedDate の宣言より後に置くこと。
  //    宣言より前に置くと const の TDZ で ReferenceError となり、Dashboard 全体が
  //    描画時にクラッシュ（団体選択直後にホワイトアウト）する。
  useLayoutEffect(() => {
    if (!showDayEvents) return;
    updateDayHScroll();
  }, [showDayEvents, selectedDate, updateDayHScroll]);
  // 他団体表示用
  const [userOrganizations, setUserOrganizations] = useState<UserOrganization[]>([]);
  const [selectedOtherOrgs, setSelectedOtherOrgs] = useState<Set<string>>(new Set());
  const [loadingOtherOrgs, setLoadingOtherOrgs] = useState(false);
  // タスク表示用
  const [showTasks, setShowTasksState] = useState(initialShowTasks);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [otherOrgTasks, setOtherOrgTasks] = useState<Task[]>([]);
  const [loadingTasks, setLoadingTasks] = useState(false);
  // 他団体タスク簡易モーダル用
  const [selectedOtherOrgTask, setSelectedOtherOrgTask] = useState<Task | null>(null);
  const supabase = createClient();

  // showTasksの変更をラップ
  const setShowTasks = (show: boolean) => {
    setShowTasksState(show);
    onShowTasksChange?.(show);
  };

  // ユーザーが所属する他の団体を取得
  const fetchUserOrganizations = async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/users/organizations`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        // 現在の団体以外をフィルタリング
        const otherOrgs = (result.organizations || []).filter(
          (org: UserOrganization) => org.id !== organizationId
        );
        setUserOrganizations(otherOrgs);
      }
    } catch (error) {
      console.error('Failed to fetch user organizations:', error);
    }
  };

  // タスク（Todoとプロジェクト管理）を取得
  const fetchTasks = async () => {
    try {
      setLoadingTasks(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const allTasks: Task[] = [];

      // プロジェクト管理からタスクを取得（プロジェクト一覧にタスクが含まれている）
      const projectResponse = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/projects/${organizationId}`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const projectResult = await projectResponse.json();
      if (projectResponse.ok && projectResult.success) {
        for (const project of projectResult.projects || []) {
          const projectTasks = (project.tasks || [])
            .filter((t: { id: string; title: string; due_date?: string }) => !!t.due_date)
            .map((t: { id: string; title: string; due_date: string; completed: boolean }) => ({
              id: t.id,
              title: t.title,
              dueDate: parseDateString(t.due_date),
              completed: t.completed,
              projectName: project.name,
              projectId: project.id,
            }));
          allTasks.push(...projectTasks);
        }
      }

      setTasks(allTasks);
    } catch (error) {
      console.error('Failed to fetch tasks:', error);
    } finally {
      setLoadingTasks(false);
    }
  };

  // 他団体のタスクを取得
  const fetchOtherOrgTasks = async (orgIds: string[]) => {
    if (orgIds.length === 0) {
      setOtherOrgTasks([]);
      return;
    }

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const headers = { 'Authorization': `Bearer ${session.access_token}` };

      // 各団体の締切タスクを軽量エンドポイントから並列取得
      const perOrgTasks = await Promise.all(
        orgIds.map(async (orgId) => {
          const org = userOrganizations.find(o => o.id === orgId);
          const orgName = org?.name || '他団体';

          const response = await fetch(
            `https://${projectId}.supabase.co/functions/v1/make-server-04680042/task-deadlines/${orgId}`,
            { headers }
          );

          const result = await response.json();
          if (response.ok && result.success) {
            return (result.tasks || []).map((t: { id: string; title: string; due_date: string; completed: boolean; description?: string; projectId?: string; projectName?: string; assignees?: { id: string; name: string }[] }) => ({
              id: t.id,
              title: t.title,
              dueDate: parseDateString(t.due_date),
              completed: t.completed,
              projectName: t.projectName,
              projectId: t.projectId,
              description: t.description,
              assignees: t.assignees,
              fromOrganizationId: orgId,
              fromOrganizationName: orgName,
            })) as Task[];
          }
          return [] as Task[];
        })
      );

      setOtherOrgTasks(perOrgTasks.flat());
    } catch (error) {
      console.error('Failed to fetch other org tasks:', error);
    }
  };

  // タスク表示がオンになったらタスクを取得
  useEffect(() => {
    if (showTasks) {
      fetchTasks();
    }
  }, [showTasks, currentDate, organizationId]);

  // 他団体のタスク取得（タスク表示がオンで他団体が選択されている場合）
  useEffect(() => {
    if (showTasks && selectedOtherOrgs.size > 0) {
      fetchOtherOrgTasks(Array.from(selectedOtherOrgs));
    } else {
      setOtherOrgTasks([]);
    }
  }, [showTasks, selectedOtherOrgs, currentDate]);

  // 他団体のイベントを取得
  const fetchOtherOrgEvents = async (orgIds: string[]) => {
    if (orgIds.length === 0) {
      setOtherOrgEvents([]);
      return;
    }

    try {
      setLoadingOtherOrgs(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const year = currentDate.getFullYear();
      const month = currentDate.getMonth() + 1;
      const headers = { 'Authorization': `Bearer ${session.access_token}` };

      // 各団体のイベントを並列取得
      const perOrgEvents = await Promise.all(
        orgIds.map(async (orgId) => {
          const org = userOrganizations.find(o => o.id === orgId);
          const orgName = org?.name || '他団体';

          const response = await fetch(
            `https://${projectId}.supabase.co/functions/v1/make-server-04680042/events/${orgId}?year=${year}&month=${month}`,
            { headers }
          );

          const result = await response.json();
          if (response.ok && result.success) {
            return (result.events || []).map((e: {
              id: string;
              title: string;
              event_date: string;
              start_time: string;
              end_time: string;
              location?: string;
              description: string;
              color: string;
              created_by: string;
              createdByName: string;
              participants: Participant[];
              sharedWith: string[];
              participating_organizations?: string;
            }) => ({
              id: e.id,
              title: e.title,
              date: parseDateString(e.event_date),
              startTime: e.start_time?.substring(0, 5) || '',
              endTime: e.end_time?.substring(0, 5) || '',
              location: e.location || '',
              description: e.description,
              color: e.color,
              createdBy: e.created_by,
              createdByName: e.createdByName,
              participants: e.participants || [],
              sharedWith: e.sharedWith || [],
              participatingOrganizations: e.participating_organizations || '',
              fromOrganizationId: orgId,
              fromOrganizationName: orgName,
            })) as Event[];
          }
          return [] as Event[];
        })
      );

      setOtherOrgEvents(perOrgEvents.flat());
    } catch (error) {
      console.error('Failed to fetch other org events:', error);
    } finally {
      setLoadingOtherOrgs(false);
    }
  };

  // 初期化時にユーザーの団体リストを取得
  useEffect(() => {
    fetchUserOrganizations();
  }, [organizationId]);

  // 選択された団体のイベントを取得
  useEffect(() => {
    fetchOtherOrgEvents(Array.from(selectedOtherOrgs));
  }, [selectedOtherOrgs, currentDate]);

  // 他団体の選択をトグル
  const toggleOtherOrg = (orgId: string) => {
    setSelectedOtherOrgs(prev => {
      const newSet = new Set(prev);
      if (newSet.has(orgId)) {
        newSet.delete(orgId);
      } else {
        newSet.add(orgId);
      }
      return newSet;
    });
  };

  // 月変更時にキャッシュから即座に反映（同期）
  useEffect(() => {
    const cached = buildInitialFromCache(currentDate);
    if (cached.hasCache) {
      setEvents(cached.events);
      setSharedEvents(cached.sharedEvents);
    }
    // キャッシュがない場合は古い月のeventsを即クリアして混乱を防ぐ
    // → fetchEventsが新しい月のデータを取得するまでは空表示
  }, [currentDate, organizationId]);

  // 指定月のイベントを Direct Supabase access で取得し、
  // dataCache に書き込むまでをまとめた関数。
  //
  // Edge Function 旧実装は events × participants × users で 300+ 個の auth.admin
  // クエリを発行していたため、Disk I/O を浪費していた。
  // 新実装は IN(...) で一括取得する 5〜8 クエリ程度に集約する。
  //
  // 返り値は { eventsRaw, sharedEventsRaw } で、buildInitialFromCache が
  // 期待する DB フィールド名のままの形式。state には fetchEvents が変換して入れる。
  const loadMonthDataRaw = useCallback(async (targetDate: Date) => {
    const year = targetDate.getFullYear();
    const month = targetDate.getMonth() + 1;
    const startDate = `${year}-${String(month).padStart(2, '0')}-01`;
    const lastDay = new Date(year, month, 0).getDate();
    const endDate = `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;

    // 1. 自団体のイベント
    const { data: ownEvents } = await supabase
      .from('events')
      .select('*')
      .eq('organization_id', organizationId)
      .gte('event_date', startDate)
      .lte('event_date', endDate)
      .order('event_date', { ascending: true });

    // 2. 自団体に共有されたイベントの id を取得
    const { data: sharedRel } = await supabase
      .from('event_shared_organizations')
      .select('event_id')
      .eq('shared_organization_id', organizationId);
    const sharedIds = (sharedRel || []).map((s: any) => s.event_id);

    // 3. 共有イベント本体 (該当月のみ)
    let sharedEventsData: any[] = [];
    if (sharedIds.length > 0) {
      const { data } = await supabase
        .from('events')
        .select('*')
        .in('id', sharedIds)
        .gte('event_date', startDate)
        .lte('event_date', endDate)
        .order('event_date', { ascending: true });
      sharedEventsData = data || [];
    }

    const allEvents = [...(ownEvents || []), ...sharedEventsData];
    const allEventIds = allEvents.map(e => e.id);

    // 4. 全イベントの participants を一括取得
    // PostgREST は 1 回の応答を 1000 行で黙って打ち切る (HTTP 206)。全員参加のイベントが重なる月
    // (2026-10 の藤龍祭で 1122 行) は後ろのイベントの参加者が 0 人に見え、その状態で編集・保存すると
    // 参加者が消えていたため、range でページングして全件取る。
    // 取得に失敗したら例外にする (参加者の欠けた一覧を表示・キャッシュしない)。
    const participantsByEvent: Record<string, string[]> = {};
    const allUserIds = new Set<string>();
    if (allEventIds.length > 0) {
      const pageSize = 1000;
      for (let from = 0; ; from += pageSize) {
        const { data: parts, error: partsError } = await supabase
          .from('event_participants')
          .select('event_id, user_id')
          .in('event_id', allEventIds)
          .order('event_id', { ascending: true })
          .order('user_id', { ascending: true })
          .range(from, from + pageSize - 1);
        if (partsError) throw partsError;
        for (const p of parts || []) {
          if (!participantsByEvent[p.event_id]) participantsByEvent[p.event_id] = [];
          participantsByEvent[p.event_id].push(p.user_id);
          allUserIds.add(p.user_id);
        }
        if (!parts || parts.length < pageSize) break;
      }
    }
    // 作成者の名前用にも追加
    for (const e of allEvents) if (e.created_by) allUserIds.add(e.created_by);

    // 5. 関係する全ユーザーのプロフィールを一括取得
    const userMap = new Map<string, string>();
    if (allUserIds.size > 0) {
      const { data: profiles } = await supabase
        .from('public_user_profiles')
        .select('id, name')
        .in('id', Array.from(allUserIds));
      for (const p of profiles || []) userMap.set(p.id, p.name || '');
    }

    // 6. 共有先一覧 (自団体イベントのみ)
    const sharedWithByEvent: Record<string, string[]> = {};
    if (ownEvents && ownEvents.length > 0) {
      const ownIds = ownEvents.map(e => e.id);
      const { data: sharedOrgs } = await supabase
        .from('event_shared_organizations')
        .select('event_id, shared_organization_id')
        .in('event_id', ownIds);
      for (const s of sharedOrgs || []) {
        if (!sharedWithByEvent[s.event_id]) sharedWithByEvent[s.event_id] = [];
        sharedWithByEvent[s.event_id].push(s.shared_organization_id);
      }
    }

    // 7. 共有元の組織名を取得 (sharedEventsData の organization_id 一覧)
    const sharedFromOrgIds = Array.from(new Set(sharedEventsData.map(e => e.organization_id)));
    const orgNameMap = new Map<string, string>();
    if (sharedFromOrgIds.length > 0) {
      const { data: orgRows } = await supabase
        .from('organization_members')
        .select('organization_id, organization_name')
        .in('organization_id', sharedFromOrgIds)
        .limit(sharedFromOrgIds.length * 2);
      for (const o of orgRows || []) orgNameMap.set(o.organization_id, o.organization_name);
    }

    // dataCache (buildInitialFromCache) が期待する形に整形
    // → DB フィールド名はそのまま残し、結合済みの createdByName / participants /
    //   sharedWith / sharedFrom だけ付け足す
    const eventsRaw = (ownEvents || []).map(e => ({
      id: e.id,
      title: e.title,
      event_date: e.event_date,
      start_time: e.start_time,
      end_time: e.end_time,
      location: e.location,
      description: e.description,
      color: e.color,
      created_by: e.created_by,
      createdByName: userMap.get(e.created_by) || 'Unknown',
      participants: (participantsByEvent[e.id] || []).map(uid => ({
        id: uid,
        name: userMap.get(uid) || 'Unknown',
      })),
      sharedWith: sharedWithByEvent[e.id] || [],
      participating_organizations: e.participating_organizations || '',
      participants_only: e.participants_only || false,
    }));
    const sharedEventsRaw = sharedEventsData.map(e => ({
      id: e.id,
      title: e.title,
      event_date: e.event_date,
      start_time: e.start_time,
      end_time: e.end_time,
      location: e.location,
      description: e.description,
      color: e.color,
      created_by: e.created_by,
      createdByName: userMap.get(e.created_by) || 'Unknown',
      participants: (participantsByEvent[e.id] || []).map(uid => ({
        id: uid,
        name: userMap.get(uid) || 'Unknown',
      })),
      sharedFrom: orgNameMap.get(e.organization_id) || e.organization_id,
      participating_organizations: e.participating_organizations || '',
      participants_only: e.participants_only || false,
    }));

    // 限定公開（参加者にのみ表示）のイベントは、参加者または作成者のみに表示する
    const canSee = (ev: any) =>
      !ev.participants_only
      || ev.created_by === currentUserId
      || (ev.participants || []).some((p: { id: string }) => p.id === currentUserId);
    const eventsRawVisible = eventsRaw.filter(canSee);
    const sharedEventsRawVisible = sharedEventsRaw.filter(canSee);

    // 月切替時のホワイトアウトをなくすため、毎回 dataCache にも書き込む。
    // 次回同じ月に戻ってきた時 (および buildInitialFromCache が読む時) に
    // 同期で events / sharedEvents 状態を復元できる。
    try {
      writeCache(endpoints.events(organizationId, year, month), {
        success: true,
        events: eventsRawVisible,
        sharedEvents: sharedEventsRawVisible,
      });
    } catch {}

    return { eventsRaw: eventsRawVisible, sharedEventsRaw: sharedEventsRawVisible };
  }, [organizationId, supabase, currentUserId]);

  // 当該月のイベント取得（state 更新）
  const fetchEvents = useCallback(async () => {
    // このリクエストの世代。後から別の取得が始まったら、この結果は捨てる
    const gen = ++fetchGenRef.current;
    try {
      // 当月に加えて前月・翌月も読み込む。カレンダーの6週グリッドに薄く表示される
      // 隣接月の日付(例: 9月表示中の10月1日)にも、その日のイベントを薄く表示するため。
      // 隣接月の読込失敗は当月表示に影響させない(空として扱う)。
      const prevDate = new Date(currentDate.getFullYear(), currentDate.getMonth() - 1, 1);
      const nextDate = new Date(currentDate.getFullYear(), currentDate.getMonth() + 1, 1);
      const empty = { eventsRaw: [] as any[], sharedEventsRaw: [] as any[] };
      const [cur, prevM, nextM] = await Promise.all([
        loadMonthDataRaw(currentDate),
        loadMonthDataRaw(prevDate).catch(() => empty),
        loadMonthDataRaw(nextDate).catch(() => empty),
      ]);
      // id で重複排除しつつ3か月分を結合
      const dedupe = (rows: any[]) => {
        const seen = new Set<string>();
        return rows.filter(r => { if (!r?.id || seen.has(r.id)) return false; seen.add(r.id); return true; });
      };
      const eventsRaw = dedupe([...cur.eventsRaw, ...prevM.eventsRaw, ...nextM.eventsRaw]);
      const sharedEventsRaw = dedupe([...cur.sharedEventsRaw, ...prevM.sharedEventsRaw, ...nextM.sharedEventsRaw]);

      const buildEvent = (e: any, isShared: boolean): Event => ({
        id: e.id,
        title: e.title,
        date: parseDateString(e.event_date),
        startTime: e.start_time?.substring(0, 5) || '',
        endTime: e.end_time?.substring(0, 5) || '',
        location: e.location || '',
        description: e.description,
        color: e.color,
        createdBy: e.created_by,
        createdByName: e.createdByName,
        participants: e.participants || [],
        ...(isShared
          ? { isShared: true, sharedFrom: e.sharedFrom }
          : { sharedWith: e.sharedWith || [] }),
        participatingOrganizations: e.participating_organizations || '',
        participants_only: e.participants_only || false,
      });

      if (gen !== fetchGenRef.current) return;
      setEvents(eventsRaw.map(e => buildEvent(e, false)));
      setSharedEvents(sharedEventsRaw.map(e => buildEvent(e, true)));
      setLoadError(false);
      setLoading(false);
    } catch (error) {
      console.error('Failed to fetch events:', error);
      if (gen !== fetchGenRef.current) return;
      setLoadError(true);
      setLoading(false);
    }
  }, [currentDate, loadMonthDataRaw]);

  useEffect(() => {
    fetchEvents();
  }, [fetchEvents]);

  // 隣接月 (前月・翌月) を背景プリフェッチして dataCache に詰めておく。
  // ユーザが月を移動した瞬間、buildInitialFromCache がキャッシュヒットして
  // 同期で events を復元できるため、ホワイトアウト時間がゼロになる。
  // 既にキャッシュがある月はスキップして無駄なクエリを避ける。
  useEffect(() => {
    const prev = new Date(currentDate.getFullYear(), currentDate.getMonth() - 1, 1);
    const next = new Date(currentDate.getFullYear(), currentDate.getMonth() + 1, 1);

    const prefetchIfMissing = (date: Date) => {
      const url = endpoints.events(organizationId, date.getFullYear(), date.getMonth() + 1);
      if (getCached<any>(url)) return; // 既にキャッシュ済み
      // 失敗してもユーザ操作には影響しないので catch で握りつぶす
      loadMonthDataRaw(date).catch(() => {});
    };

    // 現在月の描画を優先するため、ひと呼吸おいてから走らせる
    const timer = window.setTimeout(() => {
      prefetchIfMissing(prev);
      prefetchIfMissing(next);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [currentDate, organizationId, loadMonthDataRaw]);

  // ヘッダー更新ボタンの appRefresh イベントでイベント・タスク再取得
  useEffect(() => {
    const onRefresh = () => {
      fetchEvents();
      fetchTasks();
    };
    window.addEventListener('appRefresh', onRefresh);
    return () => window.removeEventListener('appRefresh', onRefresh);
  }, [fetchEvents]);

  // イベント作成
  const createEvent = async (eventData: {
    title: string;
    date: string;
    startTime: string;
    endTime: string;
    location: string;
    description: string;
    color: string;
    participantIds: string[];
    sharedOrganizationIds: string[];
    participatingOrganizations?: string;
    participantsOnly?: boolean;
    sendNotification?: boolean;
  }) => {
    // 楽観的更新: 仮 ID で即座にローカル state に追加 → モーダル閉じる
    const tempId = `temp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const participants = eventData.participantIds.map(id => {
      const m = organizationMembers.find(om => om.id === id);
      return { id, name: m?.name || '' };
    });
    const optimistic: Event = {
      id: tempId,
      title: eventData.title,
      date: parseDateString(eventData.date),
      startTime: eventData.startTime,
      endTime: eventData.endTime,
      location: eventData.location,
      description: eventData.description,
      color: eventData.color,
      participants,
      sharedWith: [],
      createdBy: currentUserId,
      participants_only: !!eventData.participantsOnly,
    };
    setEvents(prev => [...prev, optimistic]);

    // バックグラウンドで POST 送信
    (async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) {
          setEvents(prev => prev.filter(e => e.id !== tempId));
          return;
        }
        const response = await fetch(
          `https://${projectId}.supabase.co/functions/v1/make-server-04680042/events/${organizationId}`,
          {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(eventData),
          },
        );
        const result = await response.json().catch(() => ({}));
        if (response.ok && result.success) {
          // サーバーから返った正本データに置き換え
          // (id が確定し、createdByName 等のサーバー生成フィールドが入る)
          const serverEvent = result.event;
          if (serverEvent) {
            const real: Event = {
              id: serverEvent.id,
              title: serverEvent.title,
              date: parseDateString(serverEvent.event_date),
              startTime: serverEvent.start_time?.substring(0, 5) || eventData.startTime,
              endTime: serverEvent.end_time?.substring(0, 5) || eventData.endTime,
              location: serverEvent.location || eventData.location,
              description: serverEvent.description ?? eventData.description,
              color: serverEvent.color || eventData.color,
              createdBy: serverEvent.created_by || currentUserId,
              createdByName: serverEvent.createdByName,
              participants: serverEvent.participants || participants,
              sharedWith: serverEvent.sharedWith || [],
              participatingOrganizations: serverEvent.participating_organizations || '',
              participants_only: !!serverEvent.participants_only,
            };
            setEvents(prev => prev.map(e => (e.id === tempId ? real : e)));
          } else {
            // event 構造が無い場合は再フェッチで補正 (await しない)
            fetchEvents();
          }
        } else {
          // ロールバック
          setEvents(prev => prev.filter(e => e.id !== tempId));
          alert(result.error || 'イベントの作成に失敗しました');
        }
      } catch (error) {
        console.error('Failed to create event:', error);
        setEvents(prev => prev.filter(e => e.id !== tempId));
        alert('イベントの作成に失敗しました');
      }
    })();

    return true;
  };

  // イベント更新 (楽観的更新)
  const updateEvent = async (eventId: string, eventData: {
    title: string;
    date: string;
    startTime: string;
    endTime: string;
    location: string;
    description: string;
    color: string;
    participantIds: string[];
    sharedOrganizationIds: string[];
    participatingOrganizations?: string;
    participantsOnly?: boolean;
  }) => {
    // ローカルに即時反映
    let previous: Event | undefined;
    setEvents(prev => {
      previous = prev.find(e => e.id === eventId);
      if (!previous) return prev;
      const participants = eventData.participantIds.map(id => {
        const m = organizationMembers.find(om => om.id === id);
        return { id, name: m?.name || '' };
      });
      return prev.map(e => e.id === eventId ? {
        ...e,
        title: eventData.title,
        date: parseDateString(eventData.date),
        startTime: eventData.startTime,
        endTime: eventData.endTime,
        location: eventData.location,
        description: eventData.description,
        color: eventData.color,
        participants,
        participants_only: !!eventData.participantsOnly,
      } : e);
    });

    // バックグラウンドで PUT 送信
    (async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) {
          if (previous) setEvents(prev => prev.map(e => e.id === eventId ? previous! : e));
          return;
        }
        const response = await fetch(
          `https://${projectId}.supabase.co/functions/v1/make-server-04680042/events/${organizationId}/${eventId}`,
          {
            method: 'PUT',
            headers: { 'Authorization': `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(eventData),
          },
        );
        const result = await response.json().catch(() => ({}));
        if (!response.ok || !result.success) {
          if (previous) setEvents(prev => prev.map(e => e.id === eventId ? previous! : e));
          alert(result.error || 'イベントの更新に失敗しました');
        }
      } catch (error) {
        console.error('Failed to update event:', error);
        if (previous) setEvents(prev => prev.map(e => e.id === eventId ? previous! : e));
        alert('イベントの更新に失敗しました');
      }
    })();

    return true;
  };

  // イベント削除 (楽観的更新)
  // - ローカル state から即時に取り除く → モーダルもすぐ閉じる
  // - DELETE 自体はバックグラウンドで送信
  // - 失敗時はイベントを復元してエラー表示
  // (旧実装: DELETE 完了 + fetchEvents() 完了まで await していたため、
  //  Edge Function 過負荷時に削除完了が見えるまで数十秒かかった)
  const deleteEvent = async (eventId: string) => {
    // ローカルから即時削除 (楽観的更新)
    let removedEvent: Event | undefined;
    setEvents(prev => {
      removedEvent = prev.find(e => e.id === eventId);
      return prev.filter(e => e.id !== eventId);
    });

    // バックグラウンドで DELETE 送信。await しないが、失敗時は state を巻き戻す。
    (async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) {
          // セッション喪失 → ロールバック
          if (removedEvent) setEvents(prev => prev.some(e => e.id === eventId) ? prev : [...prev, removedEvent!]);
          return;
        }
        const response = await fetch(
          `https://${projectId}.supabase.co/functions/v1/make-server-04680042/events/${organizationId}/${eventId}`,
          { method: 'DELETE', headers: { 'Authorization': `Bearer ${session.access_token}` } },
        );
        const result = await response.json().catch(() => ({}));
        if (!response.ok || !result.success) {
          // ロールバック + エラー表示
          if (removedEvent) {
            setEvents(prev => prev.some(e => e.id === eventId) ? prev : [...prev, removedEvent!]);
          }
          alert(result.error || 'イベントの削除に失敗しました');
        }
      } catch (error) {
        console.error('Failed to delete event:', error);
        if (removedEvent) {
          setEvents(prev => prev.some(e => e.id === eventId) ? prev : [...prev, removedEvent!]);
        }
        alert('イベントの削除に失敗しました');
      }
    })();

    return true;
  };

  // カレンダーの日付配列を生成
  const generateCalendarDays = () => {
    const year = currentDate.getFullYear();
    const month = currentDate.getMonth();
    const firstDay = new Date(year, month, 1);
    const startDate = new Date(firstDay);
    startDate.setDate(startDate.getDate() - firstDay.getDay());

    const days = [];
    const current = new Date(startDate);

    for (let i = 0; i < 42; i++) {
      days.push(new Date(current));
      current.setDate(current.getDate() + 1);
    }

    return days;
  };

  const calendarDays = generateCalendarDays();

  const previousMonth = () => {
    setCurrentDate(new Date(currentDate.getFullYear(), currentDate.getMonth() - 1, 1));
  };

  const nextMonth = () => {
    setCurrentDate(new Date(currentDate.getFullYear(), currentDate.getMonth() + 1, 1));
  };

  const getEventsForDate = (date: Date) => {
    const allEvents = [...events, ...sharedEvents, ...otherOrgEvents];
    return allEvents
      .filter(event =>
        event.date.getFullYear() === date.getFullYear() &&
        event.date.getMonth() === date.getMonth() &&
        event.date.getDate() === date.getDate()
      )
      // 時間帯順にソート (startTime は "HH:mm" 形式のため文字列比較で OK)
      // 開始時刻が同じ場合は終了時刻、それも同じ場合はタイトルで安定ソート
      .sort((a, b) => {
        const sa = a.startTime || '';
        const sb = b.startTime || '';
        if (sa !== sb) return sa.localeCompare(sb);
        const ea = a.endTime || '';
        const eb = b.endTime || '';
        if (ea !== eb) return ea.localeCompare(eb);
        return (a.title || '').localeCompare(b.title || '', 'ja');
      });
  };

  const getTasksForDate = (date: Date) => {
    if (!showTasks) return [];
    const allTasks = [...tasks, ...otherOrgTasks];
    return allTasks.filter(task =>
      task.dueDate.getFullYear() === date.getFullYear() &&
      task.dueDate.getMonth() === date.getMonth() &&
      task.dueDate.getDate() === date.getDate()
    );
  };

  const isToday = (date: Date) => {
    const today = new Date();
    return date.getFullYear() === today.getFullYear() &&
           date.getMonth() === today.getMonth() &&
           date.getDate() === today.getDate();
  };

  const isCurrentMonth = (date: Date) => {
    return date.getMonth() === currentDate.getMonth();
  };

  // 日付タップ: その日にイベントがあれば一覧(タイムライン)モーダルを開く。
  // イベントが1件も無い日は一覧を出さず、そのままイベント追加モーダルを開く。
  const handleDateClick = (date: Date) => {
    if (getEventsForDate(date).length === 0) {
      handleOpenCreate(date);
      return;
    }
    setSelectedDate(date);
    setSelectedEvent(null);
    setShowEventDetail(false);
    setShowEventModal(false);
    setShowDayEvents(true);
  };

  // イベント新規作成モーダルを開く（ヘッダーの「イベント追加」/一覧下部の追加ボタン用）
  const handleOpenCreate = (date: Date) => {
    setSelectedDate(date);
    setSelectedEvent(null);
    setShowDayEvents(false);
    setShowEventModal(true);
  };

  // 一覧からイベントを選択 → 詳細モーダルへ
  const handleSelectFromDayList = (event: Event) => {
    setShowDayEvents(false);
    setSelectedEvent(event);
    setSelectedDate(event.date);
    setShowEventDetail(true);
  };

  // "HH:MM" → その日の分。未設定/不正は 0。
  const parseHM = (hm?: string): number => {
    if (!hm || typeof hm !== 'string') return 0;
    const parts = hm.split(':');
    const h = Number(parts[0]); const m = Number(parts[1]);
    return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
  };

  // Googleカレンダー風の重なりレイアウト。時間が重なるイベントを列に振り分け、
  // 各イベントに { 開始分, 終了分, 列番号 col, その塊の総列数 cols } を付与する。
  // - 推移的に重なるイベントを1つの塊(クラスタ)にまとめる
  // - 各クラスタ内では「時間が長いイベントほど左(小さい列番号)」になるよう、
  //   継続時間の長い順に列を割り当てる
  const layoutDayColumns = (evs: Event[]) => {
    type Item = { ev: Event; startMin: number; endMin: number };
    const items: Item[] = evs.map(ev => {
      const s = parseHM(ev.startTime);
      let e = parseHM(ev.endTime);
      // 終了 < 開始（日またぎ。例 22:00〜01:00）はその日の終わりまで、終了 = 開始（未設定含む）は30分とみなす
      if (e <= s) e = ev.endTime && e < s ? 24 * 60 : s + 30;
      return { ev, startMin: s, endMin: e };
    }).sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin);

    // 1) 開始時刻順に走査し、推移的に重なる塊(クラスタ)へ分割
    const clusters: Item[][] = [];
    let cur: Item[] = [];
    let curMaxEnd = -1;
    for (const it of items) {
      if (cur.length > 0 && it.startMin >= curMaxEnd) { clusters.push(cur); cur = []; curMaxEnd = -1; }
      cur.push(it);
      curMaxEnd = Math.max(curMaxEnd, it.endMin);
    }
    if (cur.length > 0) clusters.push(cur);

    // 2) 各クラスタ内は継続時間の長い順に、重ならない最初の列へ配置（長いほど左）
    const out: { ev: Event; startMin: number; endMin: number; col: number; cols: number }[] = [];
    for (const cl of clusters) {
      const byDur = [...cl].sort((a, b) => (b.endMin - b.startMin) - (a.endMin - a.startMin) || a.startMin - b.startMin);
      const columns: Item[][] = [];
      const placed: { it: Item; col: number }[] = [];
      for (const it of byDur) {
        let col = columns.findIndex(colItems => colItems.every(p => p.endMin <= it.startMin || p.startMin >= it.endMin));
        if (col === -1) { col = columns.length; columns.push([]); }
        columns[col].push(it);
        placed.push({ it, col });
      }
      const cols = columns.length;
      for (const { it, col } of placed) out.push({ ev: it.ev, startMin: it.startMin, endMin: it.endMin, col, cols });
    }
    return out;
  };


  const handleEventClick = (event: Event, e: React.MouseEvent) => {
    e.stopPropagation();
    setSelectedEvent(event);
    setSelectedDate(event.date);
    setShowEventDetail(true);
  };

  const handleEditEvent = () => {
    setShowEventDetail(false);
    setShowEventModal(true);
  };

  const weekDays = ['日', '月', '火', '水', '木', '金', '土'];
  const monthNames = ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'];

  return (
    <div className="h-full flex flex-col">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4 sm:mb-6">
        <h2 className="text-gray-900 text-base sm:text-xl font-bold">{organizationName} 共有カレンダー</h2>
        <div className="flex items-center gap-2">
          <button
            onClick={() => handleOpenCreate(new Date())}
            className="flex items-center justify-center gap-2 px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all shadow-md hover:shadow-lg text-sm sm:text-base"
          >
            <Plus className="w-4 h-4" />
            イベント追加
          </button>
        </div>
      </div>

      {/* タスク表示ボタン */}
      <div className="mb-4">
        <button
          onClick={() => setShowTasks(!showTasks)}
          className="flex items-center gap-2 px-4 py-2 text-sm rounded-lg border transition-all"
          style={{
            backgroundColor: showTasks ? '#10b981' : 'white',
            color: showTasks ? 'white' : '#374151',
            borderColor: showTasks ? '#10b981' : '#d1d5db'
          }}
        >
          <CheckSquare className="w-4 h-4" />
          タスク締切を表示
          {loadingTasks && <Loader2 className="w-4 h-4 animate-spin" />}
        </button>
      </div>

      {/* 他団体表示ボタン */}
      {userOrganizations.length > 0 && (
        <div className="mb-4">
          <div className="flex items-center gap-2 mb-2">
            <Building2 className="w-4 h-4 text-gray-500" />
            <span className="text-sm text-gray-600">他の所属団体のイベントを表示:</span>
            {loadingOtherOrgs && <Loader2 className="w-4 h-4 animate-spin text-blue-500" />}
          </div>
          <div className="flex flex-wrap gap-2">
            {userOrganizations.map((org) => (
              <button
                key={org.id}
                onClick={() => toggleOtherOrg(org.id)}
                className={`px-3 py-1.5 text-sm rounded-full border transition-all ${
                  selectedOtherOrgs.has(org.id)
                    ? 'bg-blue-500 text-white border-blue-500'
                    : 'bg-white text-gray-700 border-gray-300 hover:border-blue-400'
                }`}
              >
                {org.name}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* カレンダーヘッダー */}
      <div className="flex items-center justify-between mb-4 sm:mb-6">
        <button
          onClick={previousMonth}
          className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
        >
          <ChevronLeft className="w-5 h-5 text-gray-600" />
        </button>
        <h3 className="text-gray-900 text-sm sm:text-lg font-medium">
          {currentDate.getFullYear()}年 {monthNames[currentDate.getMonth()]}
        </h3>
        <button
          onClick={nextMonth}
          className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
        >
          <ChevronRight className="w-5 h-5 text-gray-600" />
        </button>
      </div>

      {/* ローディング表示 */}
      {loading && (
        <div className="flex justify-center items-center py-8">
          <Loader2 className="w-8 h-8 animate-spin text-blue-500" />
        </div>
      )}

      {/* 読み込み失敗表示（表示中の予定が最新でない可能性があるため、再試行を促す） */}
      {!loading && loadError && (
        <div className="mb-3 p-3 bg-red-50 border border-red-200 rounded-lg flex items-center justify-between gap-3">
          <p className="text-sm text-red-700">予定の読み込みに失敗しました。表示中の予定は最新でない可能性があります。</p>
          <button
            type="button"
            onClick={() => { setLoading(true); fetchEvents(); }}
            className="flex-shrink-0 px-3 py-1.5 text-sm bg-red-600 text-white rounded-lg hover:bg-red-700 transition-colors"
          >
            再試行
          </button>
        </div>
      )}

      {!loading && (
        <>
          {/* 曜日ヘッダー */}
          <div className="grid grid-cols-7 gap-1 sm:gap-2 mb-1 sm:mb-2">
            {weekDays.map((day, index) => (
              <div
                key={day}
                className={`text-center py-1 sm:py-2 text-xs sm:text-sm font-medium ${
                  index === 0 ? 'text-red-600' : index === 6 ? 'text-blue-600' : 'text-gray-700'
                }`}
              >
                {day}
              </div>
            ))}
          </div>

          {/* カレンダーグリッド */}
          <div className="grid grid-cols-7 grid-rows-6 gap-1 sm:gap-2 flex-1">
            {calendarDays.map((date, index) => {
              const dayEvents = getEventsForDate(date);
              const dayTasks = getTasksForDate(date);
              const isCurrentMonthDay = isCurrentMonth(date);
              const isTodayDate = isToday(date);

              return (
                <div
                  key={index}
                  onClick={() => handleDateClick(date)}
                  className={`min-h-24 sm:min-h-36 max-h-32 sm:max-h-40 p-1 sm:p-2 border rounded-lg cursor-pointer transition-all flex flex-col overflow-hidden ${
                    isCurrentMonthDay ? 'bg-white hover:bg-gray-50' : 'bg-gray-50 text-gray-400'
                  } ${isTodayDate ? 'ring-2 ring-blue-500' : 'border-gray-200'}`}
                >
                  <div className={`text-right text-xs sm:text-sm mb-0.5 sm:mb-1 flex-shrink-0 ${
                    index % 7 === 0 && isCurrentMonthDay ? 'text-red-600' :
                    index % 7 === 6 && isCurrentMonthDay ? 'text-blue-600' : ''
                  }`}>
                    {date.getDate()}
                  </div>
                  {/* イベント・タスクのリスト
                      4件以上ある日でもセル内スクロールで全件閲覧できるよう
                      flex-1 + overflow-y-auto + 自前の細スクロールバーで対応。
                      onClick はクリック判定のため、スクロール操作 (タッチ移動)
                      では発火しないので日付タップでの新規作成と共存する。 */}
                  <div
                    className="space-y-1 flex-1 min-h-0 overflow-y-auto pr-0.5 calendar-day-scroll"
                    style={{
                      WebkitOverflowScrolling: 'touch',
                      overscrollBehavior: 'contain',
                    }}
                  >
                    {/* イベント表示 (全件) */}
                    {dayEvents.map((event) => {
                      const isParticipant = event.participants.some(p => p.id === currentUserId);
                      return (
                        <div
                          key={event.id}
                          onClick={(e) => handleEventClick(event, e)}
                          className={`${event.color} text-white px-1 py-0.5 rounded leading-tight hover:opacity-80 transition-opacity flex items-center gap-0.5 ${
                            event.isShared ? 'border border-dashed border-white/50' : ''
                          } ${event.fromOrganizationId ? 'border-2 border-white/70' : ''}`}
                          // 当月外(前後の月)の日付セルでは、日付と同様にイベントも薄く表示する
                          style={{ fontSize: '8px', opacity: isCurrentMonthDay ? 1 : 0.45 }}
                          title={
                            event.fromOrganizationName
                              ? `${event.title} (${event.fromOrganizationName})`
                              : event.isShared
                                ? `${event.title} (${event.sharedFrom}から共有)`
                                : event.title
                          }
                        >
                          {isParticipant && (
                            <User className="flex-shrink-0" style={{ width: '8px', height: '8px' }} />
                          )}
                          <span className="truncate min-w-0" style={{ fontSize: '8px' }}>{event.title}</span>
                        </div>
                      );
                    })}
                    {/* タスク表示 (全件) */}
                    {dayTasks.map((task) => (
                      <div
                        key={`task-${task.id}-${task.fromOrganizationId || 'own'}`}
                        className={`text-white px-1 py-0.5 rounded leading-tight flex items-center gap-0.5 cursor-pointer hover:opacity-80 transition-opacity ${
                          task.fromOrganizationId ? 'border border-white/70' : ''
                        }`}
                        style={{
                          fontSize: '8px',
                          backgroundColor: task.completed
                            ? (task.fromOrganizationId ? '#d1d5db' : '#6b7280') // 完了: 他団体=薄いグレー / 自分の団体=濃いグレー
                            : (task.fromOrganizationId ? '#6ee7b7' : '#10b981'), // 未完了: 他団体=薄い緑 / 自分の団体=濃い緑
                          color: task.fromOrganizationId ? '#374151' : 'white', // 他団体タスクは濃い文字（薄い背景に対応）
                          // 完了済みの他団体タスクは薄いグレー背景なので枠線を濃いグレーにして視認性を確保
                          borderColor: task.completed && task.fromOrganizationId ? '#9ca3af' : undefined,
                          textDecoration: task.completed ? 'line-through' : 'none',
                          // 完了の薄さに加え、当月外の日付セルではさらに薄く表示する
                          opacity: (task.completed ? 0.85 : 1) * (isCurrentMonthDay ? 1 : 0.45)
                        }}
                        title={
                          task.fromOrganizationName
                            ? `${task.title} (${task.fromOrganizationName})`
                            : task.projectName
                              ? `${task.title} (${task.projectName})`
                              : task.title
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          if (task.fromOrganizationId) {
                            // 他団体のタスクは簡易モーダルを表示
                            setSelectedOtherOrgTask(task);
                          } else if (onNavigateToTask) {
                            // 自分の団体のタスクはプロジェクトのタスク詳細に遷移
                            onNavigateToTask(task.id, task.projectId);
                          }
                        }}
                      >
                        {task.completed ? (
                          <CheckSquare className="flex-shrink-0" style={{ width: '8px', height: '8px' }} />
                        ) : (
                          <Square className="flex-shrink-0" style={{ width: '8px', height: '8px' }} />
                        )}
                        <span className="truncate min-w-0" style={{ fontSize: '8px' }}>{task.title}</span>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

      {/* イベント詳細モーダル（createPortalでoverflow:hidden親のクリップを回避） */}
      {showEventDetail && selectedEvent && createPortal(
        <EventDetailModal
          event={selectedEvent}
          organizationId={organizationId}
          organizationName={organizationName}
          organizationMembers={organizationMembers}
          currentUserId={currentUserId}
          userRole={userRole}
          onClose={() => {
            setShowEventDetail(false);
            setSelectedEvent(null);
            setSelectedDate(null);
          }}
          onEdit={handleEditEvent}
          onDelete={async (eventId) => {
            await deleteEvent(eventId);
            setShowEventDetail(false);
            setSelectedEvent(null);
            setSelectedDate(null);
          }}
        />,
        document.body
      )}

      {/* イベント作成・編集モーダル（createPortalでoverflow:hidden親のクリップを回避） */}
      {showEventModal && createPortal(
        <EventModal
          date={selectedDate}
          event={selectedEvent}
          organizationId={organizationId}
          organizationName={organizationName}
          organizationMembers={organizationMembers}
          currentUserId={currentUserId}
          onClose={() => {
            setShowEventModal(false);
            setSelectedEvent(null);
            setSelectedDate(null);
          }}
          onSave={async (eventData) => {
            if (selectedEvent) {
              await updateEvent(selectedEvent.id, eventData);
            } else {
              await createEvent(eventData);
            }
            setShowEventModal(false);
            setSelectedEvent(null);
            setSelectedDate(null);
          }}
          onDelete={async (eventId) => {
            await deleteEvent(eventId);
            setShowEventModal(false);
            setSelectedEvent(null);
            setSelectedDate(null);
          }}
        />,
        document.body
      )}

      {/* その日のイベント一覧モーダル（日付タップで表示。文字が小さく1件ずつタップしにくい
          カレンダー本体を変えずに、大きなリストから選べるようにする） */}
      {showDayEvents && selectedDate && createPortal(
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 p-0 sm:p-4"
          onClick={() => { setShowDayEvents(false); setSelectedDate(null); }}
        >
          <div
            className="bg-white w-full sm:max-w-md sm:rounded-2xl rounded-t-2xl flex flex-col overflow-hidden shadow-xl"
            style={{ maxHeight: '85vh' }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* ヘッダー: 日付 */}
            <div className="flex items-center justify-between px-4 py-3 border-b border-gray-200 flex-shrink-0">
              <h3 className="font-bold text-gray-900 flex items-center gap-2">
                <CalendarIcon className="w-4 h-4 text-blue-600" />
                {selectedDate.getFullYear()}年{selectedDate.getMonth() + 1}月{selectedDate.getDate()}日（{weekDays[selectedDate.getDay()]}）
              </h3>
              <button
                onClick={() => { setShowDayEvents(false); setSelectedDate(null); }}
                className="p-1 hover:bg-gray-100 rounded-lg"
                aria-label="閉じる"
              >
                <X className="w-5 h-5 text-gray-500" />
              </button>
            </div>

            {/* イベント: 時間軸のタイムライン表示（Googleカレンダー風）。
                時間が重なるイベントは横に並べて、重なりが視覚的に分かるようにする。 */}
            <div className="flex-1 overflow-y-auto px-3 py-2" style={{ overscrollBehavior: 'contain' }}>
              {(() => {
                const evs = getEventsForDate(selectedDate);
                const layout = layoutDayColumns(evs);
                const maxCols = layout.reduce((m, l) => Math.max(m, l.cols), 1);
                const PXH = 60;              // 1時間の高さ(px)
                const GUTTER = 46;           // 左の時刻ラベル幅(px)
                const MINCOL = DAY_MINCOL;   // 1列の最小幅(px)。列が多いときは横スクロールして読めるようにする
                // 表示範囲: 最初のイベント開始の2時間前 〜 最後のイベント終了の2時間後
                // （0時〜24時にクランプ）。イベントが無い場合は 8時〜20時 を仮の範囲にする。
                let startHour = 8;
                let endHour = 20;
                if (layout.length > 0) {
                  const minStart = Math.min(...layout.map(l => l.startMin));
                  const maxEnd = Math.max(...layout.map(l => l.endMin));
                  startHour = Math.max(0, Math.floor(minStart / 60) - 2);
                  endHour = Math.min(24, Math.ceil(maxEnd / 60) + 2);
                  if (endHour <= startHour) endHour = Math.min(24, startHour + 1);
                }
                const rangeStartMin = startHour * 60;
                const H = ((endHour * 60 - rangeStartMin) / 60) * PXH;
                const hours: number[] = [];
                for (let h = startHour; h <= endHour; h++) hours.push(h);
                const hourTop = (h: number) => ((h * 60 - rangeStartMin) / 60) * PXH;
                return (
                  <div style={{ margin: '2px 0 6px' }}>
                    <div style={{ display: 'flex', height: `${H + 8}px` }}>
                      {/* 左: 時刻ラベル（イベント領域を横スクロールしても固定） */}
                      <div style={{ position: 'relative', width: `${GUTTER}px`, flexShrink: 0 }}>
                        {hours.map(h => (
                          <div key={`lab-${h}`} style={{ position: 'absolute', top: `${hourTop(h) - 6}px`, left: 0, width: `${GUTTER - 6}px`, textAlign: 'right', fontSize: '10px', color: '#9ca3af', lineHeight: 1 }}>
                            {String(h).padStart(2, '0')}:00
                          </div>
                        ))}
                      </div>
                      {/* 右: イベント領域。列数×最小幅が収まらない場合は横スクロール。
                          端のフェード＋矢印で「まだ右/左に予定がある」ことを示す */}
                      <div style={{ flex: 1, minWidth: 0, position: 'relative' }}>
                      <div ref={dayHScrollRef} onScroll={updateDayHScroll} className="calendar-day-hscroll" style={{ overflowX: 'auto', overflowY: 'hidden', height: '100%', WebkitOverflowScrolling: 'touch', overscrollBehaviorX: 'contain' } as React.CSSProperties}>
                        <div style={{ position: 'relative', height: `${H}px`, width: '100%', minWidth: `${maxCols * MINCOL}px` }}>
                          {/* 時刻の目盛り線 */}
                          {hours.map(h => (
                            <div key={`ln-${h}`} style={{ position: 'absolute', top: `${hourTop(h)}px`, left: 0, right: 0, borderTop: '1px solid #f1f5f9' }} />
                          ))}
                          {/* イベントブロック（重なりは列で分割して横並び・長いイベントほど左） */}
                          {layout.map(({ ev, startMin, endMin, col, cols }) => {
                            const top = ((startMin - rangeStartMin) / 60) * PXH;
                            const height = Math.max(((endMin - startMin) / 60) * PXH - 2, 20);
                            const isParticipant = ev.participants.some(p => p.id === currentUserId);
                            const tall = height >= 40;
                            return (
                              <button
                                key={ev.id}
                                onClick={() => handleSelectFromDayList(ev)}
                                className={`${ev.color} text-white text-left rounded-md`}
                                style={{
                                  position: 'absolute',
                                  top: `${top}px`,
                                  height: `${height}px`,
                                  left: `calc(${(col / cols) * 100}% + 1px)`,
                                  width: `calc(${(1 / cols) * 100}% - 3px)`,
                                  padding: '3px 6px',
                                  overflow: 'hidden',
                                  boxShadow: '0 1px 2px rgba(0,0,0,0.18)',
                                  border: ev.fromOrganizationId ? '1.5px solid rgba(255,255,255,0.85)' : (ev.isShared ? '1px dashed rgba(255,255,255,0.75)' : 'none'),
                                  display: 'flex', flexDirection: 'column', gap: '2px',
                                }}
                                title={`${ev.startTime}〜${ev.endTime} ${ev.title}`}
                              >
                                <span style={{ fontSize: '12px', fontWeight: 600, lineHeight: 1.2, display: 'flex', alignItems: 'center', gap: '3px', overflow: 'hidden', minWidth: 0 }}>
                                  {isParticipant && <User style={{ width: '11px', height: '11px', flexShrink: 0 }} />}
                                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: tall ? 'normal' : 'nowrap', minWidth: 0 }}>{ev.title}</span>
                                </span>
                                {tall && (
                                  <span style={{ fontSize: '10px', opacity: 0.92, lineHeight: 1.15, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                    {ev.startTime}〜{ev.endTime}{ev.location ? ` ・ ${ev.location}` : ''}
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                      {/* 右端フェード＋矢印: まだ右に隠れている列があるとき */}
                      {dayHScroll.right && (
                        <div style={{ position: 'absolute', top: 0, bottom: 0, right: 0, width: '36px', pointerEvents: 'none', background: 'linear-gradient(to left, rgba(255,255,255,0.97), rgba(255,255,255,0))', display: 'flex', alignItems: 'center', justifyContent: 'flex-end', paddingRight: '2px' }}>
                          <ChevronRight style={{ width: '20px', height: '20px', color: 'var(--color-blue-600)' }} />
                        </div>
                      )}
                      {/* 左端フェード＋矢印: 左にスクロール済みの分があるとき */}
                      {dayHScroll.left && (
                        <div style={{ position: 'absolute', top: 0, bottom: 0, left: 0, width: '36px', pointerEvents: 'none', background: 'linear-gradient(to right, rgba(255,255,255,0.97), rgba(255,255,255,0))', display: 'flex', alignItems: 'center', justifyContent: 'flex-start', paddingLeft: '2px' }}>
                          <ChevronLeft style={{ width: '20px', height: '20px', color: 'var(--color-blue-600)' }} />
                        </div>
                      )}
                      </div>
                    </div>
                  </div>
                );
              })()}
            </div>

            {/* フッター: イベント追加ボタン（一番下） */}
            <div className="p-3 border-t border-gray-200 flex-shrink-0" style={{ paddingBottom: 'calc(0.75rem + env(safe-area-inset-bottom, 0px))' }}>
              <button
                onClick={() => selectedDate && handleOpenCreate(selectedDate)}
                className="w-full flex items-center justify-center gap-2 py-3 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all font-medium"
              >
                <Plus className="w-4 h-4" />
                イベントを追加
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* 他団体タスク簡易モーダル */}
      {selectedOtherOrgTask && (
        <OtherOrgTaskModal
          task={selectedOtherOrgTask}
          onClose={() => setSelectedOtherOrgTask(null)}
        />
      )}
    </div>
  );
}

// 他団体タスク簡易モーダル
interface OtherOrgTaskModalProps {
  task: Task;
  onClose: () => void;
}

function OtherOrgTaskModal({ task, onClose }: OtherOrgTaskModalProps) {
  useBackButtonClose(true, onClose);
  const formatDate = (date: Date) => {
    const weekDays = ['日', '月', '火', '水', '木', '金', '土'];
    return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日（${weekDays[date.getDay()]}）`;
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black opacity-50 animate-modal-fade-in" onClick={onClose}></div>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md relative z-10 animate-modal-slide-up">
        {/* ヘッダー */}
        <div className="bg-emerald-500 px-4 sm:px-6 py-4 rounded-t-2xl">
          <div className="flex items-start justify-between">
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 mb-1">
                {task.completed ? (
                  <CheckSquare className="w-5 h-5 text-white" />
                ) : (
                  <Square className="w-5 h-5 text-white" />
                )}
                <span className={`text-white text-lg font-bold ${task.completed ? 'line-through opacity-70' : ''}`}>
                  {task.title}
                </span>
              </div>
              <p className="text-white/80 text-sm">{task.fromOrganizationName}のタスク</p>
            </div>
            <button onClick={onClose} className="text-white/80 hover:text-white p-1">
              <X className="w-6 h-6" />
            </button>
          </div>
        </div>

        <div className="p-4 sm:p-6 space-y-4">
          {/* タスク種別 */}
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 bg-emerald-100 rounded-lg flex items-center justify-center flex-shrink-0">
              <CheckSquare className="w-5 h-5 text-emerald-600" />
            </div>
            <div>
              <p className="text-gray-500 text-sm">種別</p>
              <p className="text-gray-900">
                プロジェクト管理
                {task.projectName && ` (${task.projectName})`}
              </p>
            </div>
          </div>

          {/* 締切日 */}
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 bg-blue-100 rounded-lg flex items-center justify-center flex-shrink-0">
              <CalendarIcon className="w-5 h-5 text-blue-600" />
            </div>
            <div>
              <p className="text-gray-500 text-sm">締切日</p>
              <p className="text-gray-900">{formatDate(task.dueDate)}</p>
            </div>
          </div>

          {/* ステータス */}
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 bg-gray-100 rounded-lg flex items-center justify-center flex-shrink-0">
              <Clock className="w-5 h-5 text-gray-600" />
            </div>
            <div>
              <p className="text-gray-500 text-sm">ステータス</p>
              <p className={`font-medium ${task.completed ? 'text-gray-500' : 'text-emerald-600'}`}>
                {task.completed ? '完了' : '未完了'}
              </p>
            </div>
          </div>

          {/* 説明 */}
          {task.description && (
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 bg-gray-100 rounded-lg flex items-center justify-center flex-shrink-0">
                <FileText className="w-5 h-5 text-gray-600" />
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-gray-500 text-sm">説明</p>
                <p className="text-gray-900 whitespace-pre-wrap">{task.description}</p>
              </div>
            </div>
          )}

          {/* 担当者 */}
          {task.assignees && task.assignees.length > 0 && (
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 bg-purple-100 rounded-lg flex items-center justify-center flex-shrink-0">
                <UsersIcon className="w-5 h-5 text-purple-600" />
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-gray-500 text-sm">担当者（{task.assignees.length}名）</p>
                <div className="flex flex-wrap gap-2 mt-1">
                  {task.assignees.map((assignee) => (
                    <span
                      key={assignee.id}
                      className="px-3 py-1 rounded-full text-sm bg-gray-100 text-gray-700"
                    >
                      {assignee.name}
                    </span>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* 閉じるボタン */}
          <div className="pt-2">
            <button
              onClick={onClose}
              className="w-full px-4 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors"
            >
              閉じる
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// イベント詳細モーダル
interface EventDetailModalProps {
  event: Event;
  organizationId: string;
  organizationName: string;
  organizationMembers: Member[];
  currentUserId: string;
  userRole: 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager';
  onClose: () => void;
  onEdit: () => void;
  onDelete: (eventId: string) => Promise<void>;
}

// 出席者/欠席者（プロフィール情報付き。Excelカスタム出力で使用）
interface AttendeeProfile {
  id: string;
  name: string;
  attendedAt?: string;
  grade?: string;
  faculty?: string;
  academicDepartment?: string;
  course?: string;
  livingSituation?: string;
}

// イベント詳細内で出席状況を表示するセクション
// ボタンをタップすると出席者・欠席者一覧モーダルを開く（人数が多い場合に対応）
function AttendanceStatusSection({ eventId, organizationId, participants, eventTitle, eventDate, eventStartTime, eventEndTime, organizationName, organizationMembers, userRole = 'member' }: {
  eventId: string;
  organizationId: string;
  participants: { id: string; name: string }[];
  eventTitle: string;
  eventDate: Date | string;
  eventStartTime?: string;
  eventEndTime?: string;
  organizationName?: string;
  organizationMembers?: Member[];
  userRole?: 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager';
}) {
  // 出席の訂正・出席状況の管理は管理者に加え「一般メンバー(出席管理)」も可能
  const isAdmin = userRole === 'admin' || userRole === 'attendance_manager';
  const [attendees, setAttendees] = useState<AttendeeProfile[]>([]);
  const [absentees, setAbsentees] = useState<AttendeeProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [showModal, setShowModal] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [correctingId, setCorrectingId] = useState<string | null>(null);
  // Excel カスタム出力設定
  const [showCustomize, setShowCustomize] = useState(false);
  const [exportGroupBy, setExportGroupBy] = useState<'department' | 'grade' | 'academic' | 'none'>('department');
  // 行の並び順（学年順 / 学科順）。既定は学年順（1年→昇順、第2優先で学科順）
  const [exportSort, setExportSort] = useState<'grade' | 'academic'>('grade');
  const [exportCols, setExportCols] = useState<{ grade: boolean; faculty: boolean; academic: boolean; course: boolean; living: boolean }>({
    grade: false, faculty: false, academic: false, course: false, living: false,
  });
  // 参加希望者をExcelに含めるか（出席/欠席に加えて「参加希望」として出力）
  const [exportShowHopeful, setExportShowHopeful] = useState(false);
  // 参加希望者（担当者ではないが参加希望のメンバー）
  const [hopefuls, setHopefuls] = useState<AttendeeProfile[]>([]);
  const [showHopefulList, setShowHopefulList] = useState(false);
  const [showHopefulRegister, setShowHopefulRegister] = useState(false);
  const [hopefulSelIds, setHopefulSelIds] = useState<string[]>([]);
  const [hopefulSearch, setHopefulSearch] = useState('');
  const [hopefulDeptFilter, setHopefulDeptFilter] = useState<string>('all');
  const [savingHopefuls, setSavingHopefuls] = useState(false);
  const supabase = createClient();

  // 出席状況の修正（管理者のみ）: 欠席↔出席
  const handleCorrectAttendance = async (targetUserId: string, name: string, attended: boolean) => {
    if (!isAdmin || correctingId) return;
    setCorrectingId(targetUserId);
    // 楽観的更新（プロフィール情報を保持したままリスト間を移動）
    if (attended) {
      const base = absentees.find(a => a.id === targetUserId);
      setAttendees(prev => [...prev, { ...(base || { id: targetUserId, name }), attendedAt: new Date().toISOString() }]);
      setAbsentees(prev => prev.filter(a => a.id !== targetUserId));
    } else {
      const base = attendees.find(a => a.id === targetUserId);
      setAttendees(prev => prev.filter(a => a.id !== targetUserId));
      setAbsentees(prev => [...prev, { ...(base || { id: targetUserId, name }), attendedAt: undefined }]);
    }
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/events/${organizationId}/${eventId}/attendance/${targetUserId}`,
        {
          method: 'PUT',
          headers: { 'Authorization': `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ attended }),
        }
      );
      const r = await res.json();
      if (!(res.ok && r.success)) {
        alert(r.error || '出席の修正に失敗しました');
        reloadAttendance();
      }
    } catch (e) {
      console.error('[AttendanceStatus] correct error:', e);
      alert('出席の修正に失敗しました');
      reloadAttendance();
    } finally {
      setCorrectingId(null);
    }
  };

  const reloadAttendance = async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/events/${organizationId}/${eventId}/attendance`,
        { headers: { 'Authorization': `Bearer ${session.access_token}` } }
      );
      const r = await res.json();
      if (res.ok && r.success) {
        setAttendees(r.attendees || []);
        setAbsentees(r.absentees || []);
        setHopefuls(r.hopefuls || []);
      }
    } catch (e) {
      console.error('[AttendanceStatus] reload error:', e);
    }
  };

  // 参加希望者の登録モーダルを開く（現在の登録内容をプリフィル）
  const openHopefulRegister = () => {
    setHopefulSelIds(hopefuls.map(h => h.id));
    setHopefulSearch('');
    setHopefulDeptFilter('all');
    setShowHopefulRegister(true);
  };

  // 参加希望者を保存（全置換）
  const saveHopefuls = async () => {
    if (savingHopefuls) return;
    setSavingHopefuls(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) { alert('セッションが切れています'); return; }
      const res = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/events/${organizationId}/${eventId}/hopefuls`,
        { method: 'PUT', headers: { 'Authorization': `Bearer ${session.access_token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ userIds: hopefulSelIds }) },
      );
      const r = await res.json();
      if (res.ok && r.success) {
        setShowHopefulRegister(false);
        reloadAttendance();
      } else {
        alert(r.error || '参加希望者の登録に失敗しました');
      }
    } catch (e) {
      console.error('[AttendanceStatus] save hopefuls error:', e);
      alert('参加希望者の登録に失敗しました');
    } finally {
      setSavingHopefuls(false);
    }
  };

  // モーダル開閉アニメーション
  const attendanceModal = useAnimatedModal(showModal, () => setShowModal(false));
  const customizeModal = useAnimatedModal(showCustomize, () => setShowCustomize(false));

  // フィルタ用：参加者全員を FilterableMember として渡す
  const filterableParticipants = useMemo(() => {
    const memberMap = new Map((organizationMembers || []).map(m => [m.id, m]));
    return participants.map(p => {
      const m = memberMap.get(p.id);
      return { id: p.id, name: p.name, role: m?.role, position: m?.position };
    });
  }, [participants, organizationMembers]);

  const { filterMember, FilterBar, deptMap, departments } = useMemberFilter({
    organizationId,
    organizationName: organizationName || '',
    members: filterableParticipants,
  });

  // Excel出力（テンプレートベース）
  const handleExportExcel = async () => {
    if (exporting) return;
    setExporting(true);
    console.log('[Attendance] Excel export started');
    try {
      // 1) ExcelJS を動的import
      const ExcelJSModule: any = await import('exceljs');
      const ExcelJS: any = ExcelJSModule.default || ExcelJSModule;
      console.log('[Attendance] ExcelJS loaded');

      // 2) Workbook を新規作成（カスタム列に対応するためテンプレートは使わない）
      const wb = new ExcelJS.Workbook();

      // 3) 日付情報
      const dateObj = typeof eventDate === 'string' ? new Date(eventDate) : eventDate;
      const yyyy = dateObj.getFullYear();
      const mm = String(dateObj.getMonth() + 1).padStart(2, '0');
      const dd = String(dateObj.getDate()).padStart(2, '0');
      const dateStr = `${yyyy}年${dateObj.getMonth() + 1}月${dateObj.getDate()}日`;
      const eventTimeStr = eventStartTime && eventEndTime ? `${eventStartTime} 〜 ${eventEndTime}` : '';

      // 4) 出力する列を構築（基本列＋カスタム列）
      //    追加項目は名前の隣（出欠より左）に配置する
      type Col = { key: string; header: string; width: number };
      const cols: Col[] = [
        { key: 'no', header: 'No', width: 6 },
        { key: 'name', header: '名前', width: 24 },
      ];
      if (exportCols.grade) cols.push({ key: 'grade', header: '学年', width: 8 });
      if (exportCols.faculty) cols.push({ key: 'faculty', header: '学部', width: 18 });
      if (exportCols.academic) cols.push({ key: 'academic', header: '学科', width: 18 });
      if (exportCols.course) cols.push({ key: 'course', header: 'コース', width: 14 });
      if (exportCols.living) cols.push({ key: 'living', header: '生活状況', width: 12 });
      cols.push({ key: 'status', header: '出欠', width: 10 });
      cols.push({ key: 'time', header: '出席時刻', width: 14 });
      const colLetters = cols.map((_, i) => String.fromCharCode(65 + i));
      const lastCol = colLetters[colLetters.length - 1];
      const statusColIndex = cols.findIndex(c => c.key === 'status') + 1; // 1-based

      // 5) データ（プロフィール情報付き）
      const sorted = [
        ...attendees.map(a => ({ ...a, status: '出席' as const })),
        ...absentees.map(a => ({ ...a, status: '欠席' as const, attendedAt: '' })),
        ...(exportShowHopeful
          ? hopefuls
              .filter(h => !attendees.some(a => a.id === h.id) && !absentees.some(a => a.id === h.id))
              .map(h => ({ ...h, status: '参加希望' as const, attendedAt: '' }))
          : []),
      ];
      // 行の並び替え（学年順 / 学科順）。学年は数値昇順(1年→)・未設定は末尾、第2優先はもう一方。
      const gradeNum = (g?: string) => { const m = String(g || '').match(/\d+/); return m ? parseInt(m[0]) : 999; };
      sorted.sort((a, b) => {
        const gradeAsc = gradeNum(a.grade) - gradeNum(b.grade);
        const academicAsc = compareAcademic(a.academicDepartment, b.academicDepartment);
        return exportSort === 'academic'
          ? (academicAsc || gradeAsc || a.name.localeCompare(b.name, 'ja'))
          : (gradeAsc || academicAsc || a.name.localeCompare(b.name, 'ja'));
      });
      type Row = typeof sorted[number];

      const cellValue = (member: Row, key: string, idx: number): any => {
        switch (key) {
          case 'no': return idx + 1;
          case 'name': return member.name;
          case 'status': return member.status;
          case 'time': return member.attendedAt
            ? new Date(member.attendedAt).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
            : '';
          case 'grade': return member.grade ? `${member.grade}年` : '';
          case 'faculty': return member.faculty || '';
          case 'academic': return member.academicDepartment || '';
          case 'course': return member.course || '';
          case 'living': return member.livingSituation || '';
          default: return '';
        }
      };

      // 6) 1シートを構築するヘルパー
      const usedSheetNames = new Set<string>();
      const buildSheet = (rawName: string, titleSuffix: string, subtitle: string, list: Row[]) => {
        let sheetName = (rawName || 'シート').replace(/[:\\/?*\[\]]/g, '_').substring(0, 31) || 'シート';
        let suffix = 1;
        while (usedSheetNames.has(sheetName)) {
          sheetName = `${sheetName.substring(0, 28)}_${suffix++}`;
        }
        usedSheetNames.add(sheetName);

        const sh = wb.addWorksheet(sheetName);
        sh.columns = cols.map(c => ({ width: c.width }));

        const attended = list.filter(m => m.status === '出席').length;
        const hopefulCount = list.filter(m => m.status === '参加希望').length;
        const absentCount = list.length - attended - hopefulCount;
        sh.getCell('A1').value = `${eventTitle} 出席状況${titleSuffix ? ' - ' + titleSuffix : ''}`;
        sh.mergeCells(`A1:${lastCol}1`);
        sh.getCell('A1').font = { size: 14, bold: true };
        sh.getCell('A1').alignment = { vertical: 'middle', horizontal: 'center' };
        sh.getRow(1).height = 26;

        sh.getCell('A2').value = `日時: ${dateStr}${eventTimeStr ? '  ' + eventTimeStr : ''}`;
        sh.mergeCells(`A2:${lastCol}2`);
        sh.getCell('A2').font = { size: 11 };

        sh.getCell('A3').value = subtitle;
        sh.mergeCells(`A3:${lastCol}3`);
        sh.getCell('A3').font = { size: 11, bold: true, color: { argb: 'FF6D28D9' } };

        sh.getCell('A4').value = `出席 ${attended}名 / 欠席 ${absentCount}名${exportShowHopeful ? ` / 参加希望 ${hopefulCount}名` : ''} / 計 ${list.length}名`;
        sh.mergeCells(`A4:${lastCol}4`);
        sh.getCell('A4').font = { size: 11, color: { argb: 'FF555555' } };

        // 列ヘッダー(6行目)
        const header = sh.getRow(6);
        header.values = cols.map(c => c.header);
        header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        header.alignment = { vertical: 'middle', horizontal: 'center' };
        header.height = 22;
        colLetters.forEach((L) => {
          const c = sh.getCell(`${L}6`);
          c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4F46E5' } };
          c.border = {
            top: { style: 'thin', color: { argb: 'FFCCCCCC' } },
            bottom: { style: 'thin', color: { argb: 'FFCCCCCC' } },
            left: { style: 'thin', color: { argb: 'FFCCCCCC' } },
            right: { style: 'thin', color: { argb: 'FFCCCCCC' } },
          };
        });

        // データ行(7行目〜)
        list.forEach((member, idx) => {
          const row = sh.getRow(7 + idx);
          row.values = cols.map(c => cellValue(member, c.key, idx));
          row.alignment = { vertical: 'middle', horizontal: 'center' };
          row.getCell(2).alignment = { vertical: 'middle', horizontal: 'left' };
          const statusCell = row.getCell(statusColIndex);
          if (member.status === '出席') {
            statusCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD1FAE5' } };
            statusCell.font = { color: { argb: 'FF065F46' }, bold: true };
          } else if (member.status === '参加希望') {
            statusCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF3C7' } };
            statusCell.font = { color: { argb: 'FFB45309' }, bold: true };
          } else {
            statusCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F4F6' } };
            statusCell.font = { color: { argb: 'FF6B7280' } };
          }
          colLetters.forEach((L) => {
            row.getCell(L).border = {
              top: { style: 'thin', color: { argb: 'FFEEEEEE' } },
              bottom: { style: 'thin', color: { argb: 'FFEEEEEE' } },
              left: { style: 'thin', color: { argb: 'FFEEEEEE' } },
              right: { style: 'thin', color: { argb: 'FFEEEEEE' } },
            };
          });
          row.commit();
        });
      };

      // 7) 全体シートを先頭に作成
      buildSheet('全体', '', organizationName ? `団体: ${organizationName}` : '全体', sorted);

      // 8) グループ分けシート
      if (exportGroupBy === 'department' && departments.length > 0 && deptMap.size > 0) {
        for (const dept of departments) {
          const list = sorted.filter(m => (deptMap.get(m.id) || []).includes(dept));
          if (list.length === 0) continue;
          buildSheet(dept, dept, `部門: ${dept}`, list);
        }
      } else if (exportGroupBy === 'grade') {
        const keys = Array.from(new Set(sorted.map(m => m.grade || ''))).sort();
        for (const g of keys) {
          const list = sorted.filter(m => (m.grade || '') === g);
          const label = g ? `${g}年` : '学年未設定';
          buildSheet(label, label, `学年: ${label}`, list);
        }
      } else if (exportGroupBy === 'academic') {
        const keys = Array.from(new Set(sorted.map(m => m.academicDepartment || '')))
          .sort((a, b) => academicRank(a) - academicRank(b));
        for (const k of keys) {
          const list = sorted.filter(m => (m.academicDepartment || '') === k);
          const label = k || '学科未設定';
          buildSheet(label, label, `学科: ${label}`, list);
        }
      }

      // 7) バッファ生成
      console.log('[Attendance] Generating buffer...');
      const buffer = await wb.xlsx.writeBuffer();
      console.log('[Attendance] Buffer ready, size:', buffer.byteLength);

      // ファイル名（ファイル名に使えない文字を置換）
      const safeTitle = eventTitle.replace(/[\\/:*?"<>|]/g, '_');
      const filename = `出席状況_${safeTitle}_${yyyy}${mm}${dd}.xlsx`;

      const blob = new Blob([buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });

      // 8) ネイティブアプリ判定
      const w = window as any;
      const isNative = !!(w.Capacitor && (
        (typeof w.Capacitor.isNativePlatform === 'function' && w.Capacitor.isNativePlatform()) ||
        w.Capacitor.platform === 'android' ||
        w.Capacitor.platform === 'ios'
      ));

      if (isNative) {
        // ネイティブアプリ: Capacitor Filesystem + Share プラグインでファイル保存＋共有
        try {
          const [{ Filesystem, Directory }, { Share }] = await Promise.all([
            import('@capacitor/filesystem'),
            import('@capacitor/share'),
          ]);

          // ArrayBuffer を base64 に変換
          const base64 = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => {
              const result = reader.result as string;
              // "data:...;base64,XXXX" → "XXXX" だけ抽出
              const idx = result.indexOf(',');
              resolve(idx >= 0 ? result.substring(idx + 1) : result);
            };
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(blob);
          });

          // Cache に保存（一時ファイル領域）
          const writeResult = await Filesystem.writeFile({
            path: filename,
            data: base64,
            directory: Directory.Cache,
          });
          console.log('[Attendance] Saved to filesystem:', writeResult.uri);

          // 共有シートで開く
          await Share.share({
            title: filename,
            text: `${eventTitle} の出席状況`,
            url: writeResult.uri,
            dialogTitle: 'Excelファイルを共有/保存',
          });
          console.log('[Attendance] Shared via Capacitor Share');
          return;
        } catch (nativeErr: any) {
          // 共有がキャンセルされた場合はエラーにしない
          if (nativeErr?.message && nativeErr.message.toLowerCase().includes('cancel')) {
            console.log('[Attendance] Share cancelled by user');
            return;
          }
          console.error('[Attendance] Capacitor Filesystem/Share failed:', nativeErr);
          alert(`ネイティブ保存に失敗しました\n${nativeErr?.message || ''}`);
          return;
        }
      }

      // 9) Webブラウザ: <a download> でダウンロード
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        try {
          document.body.removeChild(a);
          URL.revokeObjectURL(url);
        } catch {}
      }, 1000);
      console.log('[Attendance] Download triggered (web)');
    } catch (error: any) {
      console.error('[Attendance] Excel export error:', error);
      alert(`Excel出力に失敗しました\n${error?.message || ''}`);
    } finally {
      setExporting(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    const fetchAttendance = async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) { setLoading(false); return; }
        const res = await fetch(
          `https://${projectId}.supabase.co/functions/v1/make-server-04680042/events/${organizationId}/${eventId}/attendance`,
          { headers: { 'Authorization': `Bearer ${session.access_token}` } }
        );
        const r = await res.json();
        if (cancelled) return;
        if (res.ok && r.success) {
          setAttendees(r.attendees || []);
          setAbsentees(r.absentees || []);
          setHopefuls(r.hopefuls || []);
        }
      } catch (e) {
        console.error('[AttendanceStatus] fetch error:', e);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    fetchAttendance();
    return () => { cancelled = true; };
  }, [eventId, organizationId]);

  if (loading) return null;
  // 参加者がいない場合は非表示
  if (attendees.length === 0 && absentees.length === 0) return null;

  return (
    <>
      <div className="flex items-start gap-3">
        <div className="w-10 h-10 bg-rose-100 rounded-lg flex items-center justify-center flex-shrink-0">
          <CheckSquare className="w-5 h-5 text-rose-600" />
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-gray-500 text-sm mb-2">出席状況</p>
          <button
            type="button"
            onClick={() => setShowModal(true)}
            className="w-full flex items-center justify-between px-3 py-2.5 bg-white border border-rose-200 hover:bg-rose-50 rounded-lg transition-colors"
          >
            <div className="flex items-center gap-3 text-sm">
              <span className="flex items-center gap-1 text-green-700 font-medium">
                <span className="w-2 h-2 bg-green-500 rounded-full"></span>
                出席 {attendees.length}名
              </span>
              <span className="flex items-center gap-1 text-gray-500 font-medium">
                <span className="w-2 h-2 bg-gray-400 rounded-full"></span>
                欠席 {absentees.length}名
              </span>
            </div>
            <span className="text-rose-600 text-xs font-medium">一覧を見る ›</span>
          </button>
        </div>
      </div>

      {/* 出席者・欠席者一覧モーダル（Portalで body にレンダー、親のスタッキングコンテキストを回避） */}
      {attendanceModal.render && createPortal(
        <div
          className={`fixed inset-0 z-[200] flex items-end sm:items-center justify-center sm:p-4 bg-black/50 ${attendanceModal.closing ? 'animate-modal-fade-out' : 'animate-modal-fade-in'}`}
          style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)', zIndex: 200, backdropFilter: 'blur(8px)', WebkitBackdropFilter: 'blur(8px)' }}
          onClick={attendanceModal.requestClose}
          onTouchMove={(e) => e.preventDefault()}
        >
          <div
            className={`bg-white w-full sm:w-96 sm:rounded-2xl rounded-t-2xl flex flex-col overflow-hidden h-[92vh] sm:h-auto sm:max-h-[90vh] ${attendanceModal.closing ? 'animate-modal-slide-down' : 'animate-modal-slide-up'}`}
            onClick={(e) => e.stopPropagation()}
            onTouchMove={(e) => e.stopPropagation()}
          >
            {/* ヘッダー（タイトル行＋操作ボタン行の2段。横に詰まって見切れるのを防ぐ） */}
            <div className="p-4 border-b flex-shrink-0">
              <div className="flex items-center justify-between mb-2.5">
                <h3 className="font-bold text-gray-900">出席状況</h3>
                <button onClick={attendanceModal.requestClose} className="p-1 hover:bg-gray-100 rounded">
                  <X className="w-5 h-5 text-gray-500" />
                </button>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => setShowCustomize(true)}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs font-bold rounded-lg transition-colors border border-gray-300"
                  title="出力内容をカスタマイズ"
                >
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  <span>カスタマイズ</span>
                </button>
                <button
                  onClick={handleExportExcel}
                  disabled={exporting}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-white disabled:opacity-50 text-xs font-bold rounded-lg transition-colors"
                  style={{ backgroundColor: '#059669' }}
                  title="Excelファイルで出力"
                >
                  {exporting ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Download className="w-3.5 h-3.5" />
                  )}
                  <span>Excel出力</span>
                </button>
              </div>
              {/* 参加希望者（担当者ではないが参加希望のメンバー）操作 */}
              <div className="flex items-center gap-2 mt-2">
                <button
                  onClick={() => setShowHopefulList(true)}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold rounded-lg transition-colors border"
                  style={{ backgroundColor: '#fffbeb', color: '#b45309', borderColor: '#fde68a' }}
                  title="参加希望者の一覧を表示"
                >
                  <UsersIcon className="w-3.5 h-3.5" />
                  <span>参加希望者一覧{hopefuls.length > 0 ? `（${hopefuls.length}）` : ''}</span>
                </button>
                {isAdmin && (
                  <button
                    onClick={openHopefulRegister}
                    className="flex items-center gap-1.5 px-3 py-1.5 text-white text-xs font-bold rounded-lg transition-colors"
                    style={{ backgroundColor: '#f59e0b' }}
                    title="参加希望者を登録"
                  >
                    <UserPlus className="w-3.5 h-3.5" />
                    <span>参加希望者登録</span>
                  </button>
                )}
              </div>
            </div>

            {/* タブ風のサマリー（フィルタ後の人数） */}
            {(() => {
              const filteredAttendees = attendees.filter(a => filterMember({ id: a.id, name: a.name }));
              const filteredAbsentees = absentees.filter(a => filterMember({ id: a.id, name: a.name }));
              return (
                <>
                  <div className="grid grid-cols-2 border-b flex-shrink-0">
                    <div className="px-4 py-3 text-center bg-green-50">
                      <div className="text-xs text-green-700 font-medium mb-0.5">出席</div>
                      <div className="text-2xl font-bold text-green-700">{filteredAttendees.length}</div>
                    </div>
                    <div className="px-4 py-3 text-center bg-gray-50">
                      <div className="text-xs text-gray-600 font-medium mb-0.5">欠席</div>
                      <div className="text-2xl font-bold text-gray-600">{filteredAbsentees.length}</div>
                    </div>
                  </div>

                  {/* 一覧 */}
                  <div className="flex-1 overflow-y-auto p-4">
                    {/* フィルタ */}
                    <FilterBar />

                    {/* 出席者 */}
                    <div className="mb-5">
                      <h4 className="text-sm font-bold text-green-700 mb-2 flex items-center gap-1.5">
                        <span className="w-2 h-2 bg-green-500 rounded-full"></span>
                        出席（{filteredAttendees.length}名）
                      </h4>
                      {filteredAttendees.length === 0 ? (
                        <p className="text-gray-400 text-xs px-1">{attendees.length === 0 ? 'まだ出席者はいません' : '該当する出席者はいません'}</p>
                      ) : (
                        <ul className="space-y-1">
                          {filteredAttendees.map(a => (
                            <li key={a.id} className="px-3 py-2 bg-green-50 border border-green-100 rounded-lg text-sm text-gray-800 flex items-center justify-between gap-2">
                              <span className="truncate">{a.name}</span>
                              <div className="flex items-center gap-2 flex-shrink-0">
                                <span className="text-xs text-green-600">
                                  {new Date(a.attendedAt).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })}
                                </span>
                                {isAdmin && (
                                  <button
                                    onClick={() => handleCorrectAttendance(a.id, a.name, false)}
                                    disabled={correctingId === a.id}
                                    className="px-2 py-1 text-xs rounded-md border border-gray-300 text-gray-600 hover:bg-gray-100 disabled:opacity-50"
                                  >
                                    {correctingId === a.id ? '...' : '欠席にする'}
                                  </button>
                                )}
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>

                    {/* 欠席者 */}
                    <div>
                      <h4 className="text-sm font-bold text-gray-500 mb-2 flex items-center gap-1.5">
                        <span className="w-2 h-2 bg-gray-400 rounded-full"></span>
                        欠席（{filteredAbsentees.length}名）
                      </h4>
                      {filteredAbsentees.length === 0 ? (
                        <p className="text-gray-400 text-xs px-1">{absentees.length === 0 ? '全員出席しています' : '該当する欠席者はいません'}</p>
                      ) : (
                        <ul className="space-y-1">
                          {filteredAbsentees.map(a => (
                            <li key={a.id} className="px-3 py-2 bg-gray-50 border border-gray-100 rounded-lg text-sm text-gray-600 flex items-center justify-between gap-2">
                              <span className="truncate">{a.name}</span>
                              {isAdmin && (
                                <button
                                  onClick={() => handleCorrectAttendance(a.id, a.name, true)}
                                  disabled={correctingId === a.id}
                                  className="flex-shrink-0 px-2 py-1 text-xs rounded-md border border-green-300 text-green-700 hover:bg-green-50 disabled:opacity-50"
                                >
                                  {correctingId === a.id ? '...' : '出席にする'}
                                </button>
                              )}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </div>
                </>
              );
            })()}
          </div>
        </div>,
        document.body
      )}

      {/* Excel出力カスタマイズモーダル */}
      {customizeModal.render && createPortal(
        <div
          className={`fixed inset-0 flex items-end sm:items-center justify-center p-4 bg-black/50 ${customizeModal.closing ? 'animate-modal-fade-out' : 'animate-modal-fade-in'}`}
          style={{ zIndex: 1000, backdropFilter: 'blur(8px)', WebkitBackdropFilter: 'blur(8px)' }}
          onClick={() => customizeModal.requestClose()}
        >
          <div
            className={`bg-white w-full max-w-md sm:rounded-2xl rounded-t-2xl flex flex-col overflow-hidden ${customizeModal.closing ? 'animate-modal-slide-down' : 'animate-modal-slide-up'}`}
            style={{ maxHeight: '85vh' }}
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-center justify-between p-4 border-b flex-shrink-0">
              <h3 className="font-bold text-gray-900 flex items-center gap-2">
                <SlidersHorizontal className="w-4 h-4 text-gray-600" />
                出力のカスタマイズ
              </h3>
              <button onClick={() => customizeModal.requestClose()} className="p-1 hover:bg-gray-100 rounded">
                <X className="w-5 h-5 text-gray-500" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-5">
              {/* 並び順 */}
              <div>
                <p className="text-sm font-bold text-gray-700 mb-2">メンバーの並び順</p>
                <div className="space-y-1.5">
                  {[
                    { key: 'grade', label: '学年順' },
                    { key: 'academic', label: '学科順' },
                  ].map(opt => {
                    const checked = exportSort === opt.key;
                    return (
                      <label key={opt.key} className={`flex items-center gap-2 px-3 py-2 rounded-lg border cursor-pointer ${checked ? 'bg-indigo-50 border-indigo-300' : 'bg-gray-50 border-gray-200'}`}>
                        <input
                          type="radio"
                          name="exportSort"
                          checked={checked}
                          onChange={() => setExportSort(opt.key as any)}
                        />
                        <span className="text-sm text-gray-800">{opt.label}</span>
                      </label>
                    );
                  })}
                </div>
              </div>

              {/* シートの分け方 */}
              <div>
                <p className="text-sm font-bold text-gray-700 mb-2">シートの分け方</p>
                <div className="space-y-1.5">
                  {[
                    { key: 'department', label: '部門ごと' },
                    { key: 'grade', label: '学年ごと' },
                    { key: 'academic', label: '学科ごと' },
                    { key: 'none', label: '分けない（全体のみ）' },
                  ].map(opt => {
                    const checked = exportGroupBy === opt.key;
                    return (
                      <label key={opt.key} className={`flex items-center gap-2 px-3 py-2 rounded-lg border cursor-pointer ${checked ? 'bg-indigo-50 border-indigo-300' : 'bg-gray-50 border-gray-200'}`}>
                        <input
                          type="radio"
                          name="exportGroupBy"
                          checked={checked}
                          onChange={() => setExportGroupBy(opt.key as any)}
                        />
                        <span className="text-sm text-gray-800">{opt.label}</span>
                      </label>
                    );
                  })}
                </div>
                <p className="text-xs text-gray-400 mt-1.5">「全体」シートは常に出力されます</p>
              </div>

              {/* 参加希望者 */}
              <div>
                <p className="text-sm font-bold text-gray-700 mb-2">参加希望者</p>
                <label
                  className="flex items-center gap-2 px-3 py-2 rounded-lg border cursor-pointer"
                  style={exportShowHopeful ? { backgroundColor: '#fffbeb', borderColor: '#fcd34d' } : { backgroundColor: '#f9fafb', borderColor: '#e5e7eb' }}
                >
                  <input type="checkbox" checked={exportShowHopeful} onChange={() => setExportShowHopeful(v => !v)} />
                  <span className="text-sm text-gray-800">参加希望者を含める（「参加希望」として出力）</span>
                </label>
                <p className="text-xs text-gray-400 mt-1.5">担当者ではないが参加希望に登録されたメンバーを、出欠欄に「参加希望」として追加します。</p>
              </div>

              {/* 追加する列 */}
              <div>
                <p className="text-sm font-bold text-gray-700 mb-1">追加する列</p>
                <p className="text-xs text-gray-400 mb-2">名前・出欠・出席時刻は常に出力されます</p>
                <div className="grid grid-cols-2 gap-2">
                  {[
                    { key: 'grade', label: '学年' },
                    { key: 'faculty', label: '学部' },
                    { key: 'academic', label: '学科' },
                    { key: 'course', label: 'コース' },
                    { key: 'living', label: '生活状況' },
                  ].map(opt => {
                    const checked = (exportCols as any)[opt.key];
                    return (
                      <label key={opt.key} className={`flex items-center gap-2 px-3 py-2 rounded-lg border cursor-pointer ${checked ? 'bg-indigo-50 border-indigo-300 text-indigo-700' : 'bg-gray-50 border-gray-200 text-gray-700'}`}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => setExportCols(prev => ({ ...prev, [opt.key]: !checked }))}
                        />
                        <span className="text-sm">{opt.label}</span>
                      </label>
                    );
                  })}
                </div>
              </div>
            </div>

            <div className="p-4 border-t flex-shrink-0 flex gap-2">
              <button
                onClick={() => customizeModal.requestClose()}
                className="flex-1 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 text-sm font-medium"
              >
                閉じる
              </button>
              <button
                onClick={() => { customizeModal.requestClose(); handleExportExcel(); }}
                disabled={exporting}
                className="flex-1 py-2 text-white rounded-lg disabled:opacity-50 text-sm font-bold flex items-center justify-center gap-1.5"
                style={{ backgroundColor: '#059669' }}
              >
                <Download className="w-4 h-4" />この設定で出力
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* 参加希望者一覧モーダル */}
      {showHopefulList && createPortal(
        <div
          className="fixed inset-0 flex items-end sm:items-center justify-center sm:p-4 bg-black/50 animate-modal-fade-in"
          style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)', zIndex: 1000, backdropFilter: 'blur(8px)', WebkitBackdropFilter: 'blur(8px)' }}
          onClick={() => setShowHopefulList(false)}
        >
          <div
            className="bg-white w-full sm:w-96 sm:rounded-2xl rounded-t-2xl flex flex-col overflow-hidden h-[80vh] sm:h-auto sm:max-h-[85vh] animate-modal-slide-up"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-4 border-b flex-shrink-0 flex items-center justify-between">
              <h3 className="font-bold flex items-center gap-1.5" style={{ color: '#b45309' }}>
                <UsersIcon className="w-4 h-4" />
                参加希望者一覧（{hopefuls.length}名）
              </h3>
              <button onClick={() => setShowHopefulList(false)} className="p-1 hover:bg-gray-100 rounded">
                <X className="w-5 h-5 text-gray-500" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-4">
              <p className="text-xs text-gray-400 mb-3">担当者ではないが参加を希望しているメンバーです。</p>
              {hopefuls.length === 0 ? (
                <p className="text-gray-400 text-sm text-center py-8">参加希望者はまだ登録されていません</p>
              ) : (
                <ul className="space-y-1">
                  {hopefuls.map(h => {
                    const dep = (deptMap.get(h.id) || []).join('・');
                    return (
                      <li key={h.id} className="px-3 py-2 rounded-lg text-sm flex items-center justify-between gap-2" style={{ backgroundColor: '#fffbeb', border: '1px solid #fde68a', color: '#92400e' }}>
                        <span className="truncate">{h.name}</span>
                        <span className="text-xs flex-shrink-0" style={{ color: '#b45309' }}>
                          {[h.grade ? `${h.grade}年` : '', dep].filter(Boolean).join(' / ')}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
            {isAdmin && (
              <div className="p-4 border-t flex-shrink-0">
                <button
                  onClick={() => { setShowHopefulList(false); openHopefulRegister(); }}
                  className="w-full py-2 text-white rounded-lg text-sm font-bold flex items-center justify-center gap-1.5"
                  style={{ backgroundColor: '#f59e0b' }}
                >
                  <UserPlus className="w-4 h-4" />参加希望者を編集
                </button>
              </div>
            )}
          </div>
        </div>,
        document.body
      )}

      {/* 参加希望者登録モーダル（部門絞り込み + 名前検索） */}
      {showHopefulRegister && createPortal(
        <div
          className="fixed inset-0 flex items-end sm:items-center justify-center sm:p-4 bg-black/50 animate-modal-fade-in"
          style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)', zIndex: 1000, backdropFilter: 'blur(8px)', WebkitBackdropFilter: 'blur(8px)' }}
          onClick={() => setShowHopefulRegister(false)}
        >
          <div
            className="bg-white w-full sm:w-96 sm:rounded-2xl rounded-t-2xl flex flex-col overflow-hidden h-[88vh] sm:h-auto sm:max-h-[88vh] animate-modal-slide-up"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-4 border-b flex-shrink-0 flex items-center justify-between">
              <h3 className="font-bold flex items-center gap-1.5" style={{ color: '#b45309' }}>
                <UserPlus className="w-4 h-4" />
                参加希望者を登録
              </h3>
              <button onClick={() => setShowHopefulRegister(false)} className="p-1 hover:bg-gray-100 rounded">
                <X className="w-5 h-5 text-gray-500" />
              </button>
            </div>

            {/* 検索 + 部門絞り込み */}
            <div className="p-4 border-b flex-shrink-0 space-y-2">
              <div className="flex items-center gap-2 px-3 py-2 bg-gray-50 rounded-lg border border-gray-200">
                <Search className="w-4 h-4 text-gray-400 flex-shrink-0" />
                <input
                  type="text"
                  value={hopefulSearch}
                  onChange={e => setHopefulSearch(e.target.value)}
                  placeholder="名前で検索"
                  className="flex-1 bg-transparent outline-none text-gray-800"
                  style={{ fontSize: '16px' }}
                />
                {hopefulSearch && (
                  <button onClick={() => setHopefulSearch('')} className="p-0.5 hover:bg-gray-200 rounded">
                    <X className="w-4 h-4 text-gray-400" />
                  </button>
                )}
              </div>
              {departments.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => setHopefulDeptFilter('all')}
                    className="px-2.5 py-1 text-xs rounded-full border transition-colors"
                    style={hopefulDeptFilter === 'all'
                      ? { backgroundColor: 'var(--color-blue-100)', color: 'var(--color-blue-800)', borderColor: 'var(--color-blue-400)', fontWeight: 700 }
                      : { backgroundColor: '#fff', color: '#374151', borderColor: '#d1d5db' }}
                  >
                    すべて
                  </button>
                  {departments.map(d => (
                    <button
                      key={d}
                      type="button"
                      onClick={() => setHopefulDeptFilter(d)}
                      className="px-2.5 py-1 text-xs rounded-full border transition-colors"
                      style={hopefulDeptFilter === d
                        ? { backgroundColor: '#f3e8ff', color: '#6b21a8', borderColor: '#c084fc', fontWeight: 700 }
                        : { backgroundColor: '#fff', color: '#374151', borderColor: '#d1d5db' }}
                    >
                      {d}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* メンバー一覧（担当者を除く） */}
            <div className="flex-1 overflow-y-auto p-4">
              {(() => {
                const participantIds = new Set(participants.map(p => p.id));
                const q = hopefulSearch.trim();
                const selectable = (organizationMembers || []).filter(m => {
                  if (participantIds.has(m.id)) return false; // 担当者は除外
                  if (hopefulDeptFilter !== 'all') {
                    const ud = deptMap.get(m.id) || [];
                    if (!ud.includes(hopefulDeptFilter)) return false;
                  }
                  if (q && !m.name.includes(q)) return false;
                  return true;
                });
                if (selectable.length === 0) {
                  return <p className="text-gray-400 text-sm text-center py-8">該当するメンバーがいません</p>;
                }
                return (
                  <ul className="space-y-1">
                    {selectable.map(m => {
                      const checked = hopefulSelIds.includes(m.id);
                      const dep = (deptMap.get(m.id) || []).join('・');
                      return (
                        <li key={m.id}>
                          <label
                            className="flex items-center gap-2 px-3 py-2 rounded-lg border cursor-pointer"
                            style={checked
                              ? { backgroundColor: '#fffbeb', borderColor: '#fcd34d' }
                              : { backgroundColor: '#f9fafb', borderColor: '#e5e7eb' }}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => setHopefulSelIds(prev => checked ? prev.filter(id => id !== m.id) : [...prev, m.id])}
                            />
                            <span className="flex-1 truncate text-sm text-gray-800">{m.name}</span>
                            {dep && <span className="text-xs text-gray-400 flex-shrink-0">{dep}</span>}
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                );
              })()}
            </div>

            <div className="p-4 border-t flex-shrink-0">
              <p className="text-xs text-gray-400 mb-2">{hopefulSelIds.length}名を選択中</p>
              <div className="flex gap-2">
                <button
                  onClick={() => setShowHopefulRegister(false)}
                  className="flex-1 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 text-sm font-medium"
                >
                  キャンセル
                </button>
                <button
                  onClick={saveHopefuls}
                  disabled={savingHopefuls}
                  className="flex-1 py-2 text-white rounded-lg disabled:opacity-50 text-sm font-bold flex items-center justify-center gap-1.5"
                  style={{ backgroundColor: '#f59e0b' }}
                >
                  {savingHopefuls ? <Loader2 className="w-4 h-4 animate-spin" /> : <UserPlus className="w-4 h-4" />}
                  保存
                </button>
              </div>
            </div>
          </div>
        </div>,
        document.body
      )}
    </>
  );
}

function EventDetailModal({ event, organizationId, organizationName, organizationMembers, currentUserId, userRole, onClose, onEdit, onDelete }: EventDetailModalProps) {
  // モーダル開閉アニメ（mountと同時に表示、requestCloseでアニメ後に親へonClose通知）
  const animModal = useAnimatedModal(true, onClose);
  const handleAnimatedClose = animModal.requestClose;

  // 参加者一覧の表示トグル: 「参加者を見る」ボタンで開閉
  const [showParticipants, setShowParticipants] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const supabase = createClient();

  // 共有イベントでなく、他団体のイベントでなく、作成者が自分かadminの場合は編集可能
  const canEdit = !event.isShared && !event.fromOrganizationId && (!event.createdBy || event.createdBy === currentUserId || userRole === 'admin' || userRole === 'attendance_manager');

  // 日付フォーマット
  const formatEventDate = (date: Date) => {
    const weekDays = ['日', '月', '火', '水', '木', '金', '土'];
    return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日（${weekDays[date.getDay()]}）`;
  };

  const handleDelete = async () => {
    if (window.confirm('このイベントを削除しますか？')) {
      setDeleting(true);
      await onDelete(event.id);
      setDeleting(false);
    }
  };

  if (!animModal.render) return null;
  return (
    <div
      className={`fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4 bg-black/50 ${animModal.closing ? 'animate-modal-fade-out' : 'animate-modal-fade-in'}`}
      style={{ backdropFilter: 'blur(8px)', WebkitBackdropFilter: 'blur(8px)' }}
      onClick={handleAnimatedClose}
    >
      <div
        className={`bg-white rounded-t-2xl sm:rounded-2xl shadow-2xl w-full sm:max-w-2xl max-h-[90vh] sm:max-h-[90vh] flex flex-col overflow-hidden relative z-10 ${animModal.closing ? 'animate-modal-slide-down' : 'animate-modal-slide-up'}`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* ヘッダー（イベントカラー・固定） */}
        <div className={`${event.color} px-4 sm:px-6 py-4 sm:py-6 rounded-t-2xl flex-shrink-0`}>
          <div className="flex items-start justify-between">
            <div className="flex-1 min-w-0">
              <h3 className="text-white text-lg sm:text-xl font-bold truncate">{event.title}</h3>
              {event.isShared && (
                <p className="text-white/80 text-sm mt-1">{event.sharedFrom}から共有</p>
              )}
              {event.fromOrganizationName && (
                <p className="text-white/80 text-sm mt-1">{event.fromOrganizationName}のイベント</p>
              )}
            </div>
            <div className="flex items-center gap-2 ml-2">
              {canEdit && (
                <button
                  onClick={onEdit}
                  className="bg-white p-2 rounded-lg transition-colors shadow-md hover:bg-blue-50"
                  title="編集"
                >
                  <Pencil className="w-5 h-5 text-blue-500" />
                </button>
              )}
              <button onClick={handleAnimatedClose} className="text-white/80 hover:text-white p-1">
                <X className="w-6 h-6" />
              </button>
            </div>
          </div>
        </div>

        <div
          className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4 sm:space-y-5"
          style={{ overscrollBehavior: 'contain' }}
        >
          {/* 日時 */}
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 bg-blue-100 rounded-lg flex items-center justify-center flex-shrink-0">
              <CalendarIcon className="w-5 h-5 text-blue-600" />
            </div>
            <div>
              <p className="text-gray-500 text-sm">日時</p>
              <p className="text-gray-900 font-medium">{formatEventDate(event.date)}</p>
              <p className="text-gray-700">{event.startTime} 〜 {event.endTime}</p>
            </div>
          </div>

          {/* 場所 */}
          {event.location && (
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 bg-orange-100 rounded-lg flex items-center justify-center flex-shrink-0">
                <MapPin className="w-5 h-5 text-orange-600" />
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-gray-500 text-sm">場所</p>
                <p className="text-gray-900">{event.location}</p>
              </div>
            </div>
          )}

          {/* 説明 */}
          {event.description && (
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 bg-gray-100 rounded-lg flex items-center justify-center flex-shrink-0">
                <FileText className="w-5 h-5 text-gray-600" />
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-gray-500 text-sm">説明</p>
                <p className="text-gray-900 whitespace-pre-wrap">{event.description}</p>
              </div>
            </div>
          )}

          {/* 参加者 */}
          {event.participants && event.participants.length > 0 && (() => {
            // 参加者が団体メンバー全員と一致する場合は「全員」と表示
            const orgIds = new Set((organizationMembers || []).map(m => m.id));
            const partIds = new Set(event.participants.map(p => p.id));
            const isEveryone =
              orgIds.size > 0 &&
              partIds.size >= orgIds.size &&
              [...orgIds].every(id => partIds.has(id));

            return (
              <div className="flex items-start gap-3">
                <div className="w-10 h-10 bg-purple-100 rounded-lg flex items-center justify-center flex-shrink-0">
                  <UsersIcon className="w-5 h-5 text-purple-600" />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-gray-500 text-sm">参加者（{event.participants.length}名）</p>
                    {!isEveryone && (
                      <button
                        type="button"
                        onClick={() => setShowParticipants(v => !v)}
                        className="px-3 py-1 text-xs rounded-full bg-purple-100 text-purple-700 hover:bg-purple-200 transition-colors font-medium whitespace-nowrap"
                      >
                        {showParticipants ? '参加者を隠す' : '参加者を見る'}
                      </button>
                    )}
                  </div>
                  {isEveryone ? (
                    <div className="flex flex-wrap gap-2 mt-1">
                      <span className="px-3 py-1 rounded-full text-sm bg-purple-100 text-purple-700 font-medium">
                        全員
                      </span>
                    </div>
                  ) : (
                    showParticipants && (
                      <div className="flex flex-wrap gap-2 mt-2">
                        {event.participants.map((participant) => (
                          <span
                            key={participant.id}
                            className={`px-3 py-1 rounded-full text-sm ${
                              participant.id === currentUserId
                                ? 'bg-blue-100 text-blue-700 font-medium'
                                : 'bg-gray-100 text-gray-700'
                            }`}
                          >
                            {participant.name}
                            {participant.id === currentUserId && ' (自分)'}
                          </span>
                        ))}
                      </div>
                    )
                  )}
                </div>
              </div>
            );
          })()}

          {/* 出席状況（参加者がいる場合のみ） */}
          {event.participants && event.participants.length > 0 && (
            <AttendanceStatusSection
              eventId={event.id}
              organizationId={organizationId}
              organizationName={organizationName}
              organizationMembers={organizationMembers}
              participants={event.participants}
              eventTitle={event.title}
              eventDate={event.date}
              eventStartTime={event.startTime}
              eventEndTime={event.endTime}
              // 共有・他団体のイベントは閲覧のみ（出席の修正・参加希望者の登録はイベントの団体の画面から行う。
              // サーバーもイベントの団体での役割で判定する）
              userRole={event.isShared || event.fromOrganizationId ? 'member' : userRole}
            />
          )}

          {/* 参加団体 */}
          {event.participatingOrganizations && (
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 bg-green-100 rounded-lg flex items-center justify-center flex-shrink-0">
                <Building2 className="w-5 h-5 text-green-600" />
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-gray-500 text-sm">参加団体</p>
                <p className="text-gray-900">{event.participatingOrganizations}</p>
              </div>
            </div>
          )}

          {/* 作成者 */}
          {event.createdByName && (
            <div className="text-sm text-gray-500 border-t pt-3">
              作成者: {event.createdByName}
            </div>
          )}

          {/* 関連議事録セクション（他団体イベントは表示しない） */}
          {!event.isShared && !event.fromOrganizationId && (
            <LinkedMinutesSection
              eventId={event.id}
              organizationId={organizationId}
            />
          )}

        </div>

        {/* フッター（固定）: iOSでスクロール領域内だと最下部(padding-bottom)まで
            スクロールできず途切れるため、ボタンはスクロール外に固定し safe-area 分の
            下余白を確保する（一覧モーダルと同じ構造） */}
        <div
          className="flex-shrink-0 border-t border-gray-200 p-4 sm:px-6"
          style={{ paddingBottom: 'calc(1rem + env(safe-area-inset-bottom, 0px))' }}
        >
          <div className="flex gap-3">
            {canEdit && (
              <>
                <button
                  onClick={handleDelete}
                  disabled={deleting}
                  className="px-4 py-2 border border-red-500 text-red-600 rounded-lg hover:bg-red-50 transition-colors disabled:opacity-50 flex items-center gap-2"
                >
                  <Trash2 className="w-4 h-4" />
                  削除
                </button>
                <button
                  onClick={onEdit}
                  className="flex-1 px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all shadow-md flex items-center justify-center gap-2"
                >
                  <Pencil className="w-4 h-4" />
                  編集
                </button>
              </>
            )}
            {!canEdit && (
              <button
                onClick={handleAnimatedClose}
                className="flex-1 px-4 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors"
              >
                閉じる
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

interface EventModalProps {
  date: Date | null;
  event: Event | null;
  organizationId: string;
  organizationName: string;
  organizationMembers: Member[];
  currentUserId: string;
  onClose: () => void;
  onSave: (eventData: {
    title: string;
    date: string;
    startTime: string;
    endTime: string;
    location: string;
    description: string;
    color: string;
    participantIds: string[];
    sharedOrganizationIds: string[];
    participatingOrganizations?: string;
    participantsOnly?: boolean;
    sendNotification?: boolean;
  }) => Promise<void>;
  onDelete: (eventId: string) => Promise<void>;
}

function EventModal({ date, event, organizationId, organizationName, organizationMembers, currentUserId, onClose, onSave, onDelete }: EventModalProps) {
  // モーダル開閉アニメ（mountと同時に表示、requestCloseでアニメ後に親へonClose通知）
  const animModal = useAnimatedModal(true, onClose);
  const handleAnimatedClose = animModal.requestClose;

  const { filterMember, FilterBar } = useMemberFilter({ organizationId, organizationName, members: organizationMembers });
  const [title, setTitle] = useState(event?.title || '');
  const [eventDate, setEventDate] = useState(event?.date || date || new Date());
  const [startTime, setStartTime] = useState(event?.startTime || '09:00');
  const [endTime, setEndTime] = useState(event?.endTime || '10:00');
  const [location, setLocation] = useState(event?.location || '');
  const [description, setDescription] = useState(event?.description || '');
  const [selectedParticipants, setSelectedParticipants] = useState<string[]>(
    event?.participants?.map(p => p.id) || []
  );
  const [color, setColor] = useState(event?.color || 'bg-blue-500');
  const [sharedWith, setSharedWith] = useState<string[]>(event?.sharedWith || []);
  const [participatingOrganizations, setParticipatingOrganizations] = useState(event?.participatingOrganizations || '');
  const [sendNotification, setSendNotification] = useState(true); // 新規作成時のみ使用、デフォルトON
  const [participantsOnly, setParticipantsOnly] = useState<boolean>(event?.participants_only ?? false); // 限定公開（デフォルトOFF）
  const [saving, setSaving] = useState(false);

  const colorOptions = [
    { value: 'bg-blue-500', label: '青' },
    { value: 'bg-purple-500', label: '紫' },
    { value: 'bg-green-500', label: '緑' },
    { value: 'bg-red-500', label: '赤' },
    { value: 'bg-yellow-500', label: '黄' },
    { value: 'bg-pink-500', label: 'ピンク' },
    // 灰色 / 淡色系を追加
    { value: 'bg-slate-400', label: 'スレート' },
    { value: 'bg-stone-400', label: 'ストーン' },
    { value: 'bg-sky-300', label: '水色' },
    { value: 'bg-rose-300', label: '桜色' },
    { value: 'bg-teal-300', label: 'ミント' },
  ];

  const toggleParticipant = (memberId: string) => {
    if (selectedParticipants.includes(memberId)) {
      setSelectedParticipants(selectedParticipants.filter(p => p !== memberId));
    } else {
      setSelectedParticipants([...selectedParticipants, memberId]);
    }
  };

  // 終了 < 開始 は翌日終了として扱う（ブロックはせず注記のみ）。開始 = 終了は保存不可
  const endsNextDay = !!startTime && !!endTime && endTime < startTime;
  const sameStartEnd = !!startTime && startTime === endTime;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    if (sameStartEnd) return;

    setSaving(true);
    await onSave({
      title,
      date: formatDateToString(eventDate),
      startTime,
      endTime,
      location,
      description,
      color,
      participantIds: selectedParticipants,
      sharedOrganizationIds: sharedWith,
      participatingOrganizations,
      participantsOnly,
      // 新規作成時のみ通知設定を送信（編集時は通知を送らない）
      sendNotification: !event ? sendNotification : false,
    });
    setSaving(false);
  };

  const handleDelete = async () => {
    if (event && window.confirm('このイベントを削除しますか？')) {
      setSaving(true);
      await onDelete(event.id);
      setSaving(false);
    }
  };

  if (!animModal.render) return null;
  return (
    <div
      className={`fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4 bg-black/50 ${animModal.closing ? 'animate-modal-fade-out' : 'animate-modal-fade-in'}`}
      style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)', backdropFilter: 'blur(8px)', WebkitBackdropFilter: 'blur(8px)' }}
      onClick={handleAnimatedClose}
    >
      <div
        className={`bg-white rounded-t-2xl sm:rounded-2xl shadow-2xl w-full sm:max-w-2xl max-h-[90vh] sm:max-h-[90vh] overflow-y-auto overscroll-contain relative z-10 ${animModal.closing ? 'animate-modal-slide-down' : 'animate-modal-slide-up'}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sticky top-0 bg-white border-b border-gray-200 px-4 sm:px-6 py-3 sm:py-4 flex items-center justify-between rounded-t-2xl">
          <h3 className="text-gray-900 text-sm sm:text-base font-medium">
            {event ? 'イベント編集' : '新規イベント作成'}
          </h3>
          <button onClick={handleAnimatedClose} className="text-gray-500 hover:text-gray-700 p-1">
            <X className="w-5 h-5 sm:w-6 sm:h-6" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-4 sm:p-6 space-y-3 sm:space-y-4">
          {/* イベントタイトル */}
          <div>
            <label className="block text-gray-700 text-sm sm:text-base mb-1 sm:mb-2">イベント名</label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="w-full px-3 sm:px-4 py-2 text-sm sm:text-base border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              placeholder="イベント名を入力"
              required
            />
          </div>

          {/* 日付 */}
          <div>
            <label className="block text-gray-700 text-sm sm:text-base mb-1 sm:mb-2">日付</label>
            <input
              type="date"
              value={formatDateToString(eventDate)}
              onChange={(e) => setEventDate(parseDateString(e.target.value))}
              className="w-[90%] px-3 sm:px-4 py-2 text-sm sm:text-base border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              required
            />
          </div>

          {/* 時間 */}
          <div className="grid grid-cols-2 gap-2 sm:gap-4 w-[50%]">
            <div>
              <label className="block text-gray-700 text-sm sm:text-base mb-1 sm:mb-2">開始時刻</label>
              <input
                type="time"
                value={startTime}
                onChange={(e) => setStartTime(e.target.value)}
                className="w-full px-1 sm:px-2 py-1.5 text-sm text-center border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                required
              />
            </div>
            <div>
              <label className="block text-gray-700 text-sm sm:text-base mb-1 sm:mb-2">
                終了時刻
                {endsNextDay && <span className="text-xs text-gray-500">（翌日）</span>}
              </label>
              <input
                type="time"
                value={endTime}
                onChange={(e) => setEndTime(e.target.value)}
                className="w-full px-1 sm:px-2 py-1.5 text-sm text-center border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                required
              />
            </div>
          </div>
          {sameStartEnd && (
            <p className="text-xs text-red-600">開始時刻と終了時刻が同じです。終了時刻を変更してください。</p>
          )}

          {/* 場所 */}
          <div>
            <label className="block text-gray-700 text-sm sm:text-base mb-1 sm:mb-2 flex items-center gap-2">
              <MapPin className="w-4 h-4" />
              場所
            </label>
            <input
              type="text"
              value={location}
              onChange={(e) => setLocation(e.target.value)}
              className="w-full px-3 sm:px-4 py-2 text-sm sm:text-base border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              placeholder="開催場所を入力（例：会議室A、体育館）"
            />
          </div>

          {/* 説明 */}
          <div>
            <label className="block text-gray-700 text-sm sm:text-base mb-1 sm:mb-2">説明</label>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="w-[90%] px-3 sm:px-4 py-2 text-sm sm:text-base border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent resize-none"
              rows={3}
              placeholder="イベントの詳細を入力"
            />
          </div>

          {/* カラー選択 */}
          <div>
            <label className="block text-gray-700 text-sm sm:text-base mb-1.5 sm:mb-2">カラー</label>
            <div className="flex gap-2 flex-wrap">
              {colorOptions.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => setColor(option.value)}
                  className={`w-8 h-8 sm:w-10 sm:h-10 rounded-lg ${option.value} ${
                    color === option.value ? 'ring-2 ring-offset-2 ring-gray-400' : ''
                  }`}
                  title={option.label}
                />
              ))}
            </div>
          </div>

          {/* 参加者選択 */}
          <div>
            <div className="flex items-center justify-between mb-1 sm:mb-2">
              <label className="text-gray-700 text-sm sm:text-base flex items-center gap-2">
                <UsersIcon className="w-4 h-4" />
                参加者選択
              </label>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => {
                    // フィルタ済みメンバーに対して全選択/全解除
                    const filteredIds = organizationMembers.filter(filterMember).map(m => m.id);
                    const isAllSelected = filteredIds.length > 0 && filteredIds.every(id => selectedParticipants.includes(id));
                    if (isAllSelected) {
                      // フィルタ済みのみ解除
                      setSelectedParticipants(prev => prev.filter(id => !filteredIds.includes(id)));
                    } else {
                      // フィルタ済みを追加（既存選択は維持）
                      setSelectedParticipants(prev => Array.from(new Set([...prev, ...filteredIds])));
                    }
                  }}
                  className="px-3 py-1 text-xs bg-blue-50 text-blue-600 border border-blue-200 rounded hover:bg-blue-100 transition-colors"
                >
                  {(() => {
                    const filteredIds = organizationMembers.filter(filterMember).map(m => m.id);
                    return filteredIds.length > 0 && filteredIds.every(id => selectedParticipants.includes(id)) ? '全解除' : '全員選択';
                  })()}
                </button>
              </div>
            </div>
            <div className="w-[90%]">
              <FilterBar />
            </div>
            <div className="w-[90%] border border-gray-300 rounded-lg p-3 sm:p-4 max-h-36 sm:max-h-48 overflow-y-auto">
              {organizationMembers.filter(filterMember).map((member) => (
                <label key={member.id} className="flex items-center py-1.5 sm:py-2 hover:bg-gray-50 rounded px-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={selectedParticipants.includes(member.id)}
                    onChange={() => toggleParticipant(member.id)}
                    className="w-4 h-4 text-blue-600 rounded focus:ring-2 focus:ring-blue-500"
                  />
                  <span className="ml-3 text-gray-700 text-sm sm:text-base">{member.name}</span>
                </label>
              ))}
              {organizationMembers.filter(filterMember).length === 0 && (
                <p className="text-xs text-gray-400 text-center py-2">該当するメンバーがいません</p>
              )}
            </div>
            {selectedParticipants.length > 0 && (
              <div className="mt-1.5 sm:mt-2 text-gray-600 text-sm">
                選択中: {selectedParticipants.length}名
              </div>
            )}
          </div>

          {/* 限定公開（参加者にのみ表示）。新規・編集どちらでも表示。デフォルトOFF */}
          <div className="rounded-lg border border-gray-200 bg-gray-50 p-3 sm:p-4">
            <button
              type="button"
              onClick={() => setParticipantsOnly(!participantsOnly)}
              className="w-full flex items-center justify-between gap-3 text-left"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <div className={`w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0 ${
                  participantsOnly ? 'bg-blue-100' : 'bg-gray-200'
                }`}>
                  <UsersIcon className={`w-4 h-4 ${participantsOnly ? 'text-blue-600' : 'text-gray-500'}`} />
                </div>
                <div className="min-w-0">
                  <p className="text-sm font-medium text-gray-900">参加者にのみ表示</p>
                  <p className="text-xs text-gray-500 mt-0.5">
                    {participantsOnly
                      ? '参加者に設定したメンバーのカレンダーにのみ表示されます'
                      : '団体メンバー全員のカレンダーに表示されます'}
                  </p>
                </div>
              </div>
              {/* トグルスイッチ（横長ピル + 白丸ノブ）
                  寸法・位置は inline style で固定する。静的ビルド済みの Tailwind には
                  top-1 等の位置クラスが無く、白丸がトラック上端にずれて見えていたため。
                  トラック 48×28px / ノブ 20px / 上下左右 4px で正確に中央に来る。 */}
              <div
                className={`relative rounded-full transition-colors duration-200 flex-shrink-0 ${
                  participantsOnly ? 'bg-blue-600' : 'bg-gray-300'
                }`}
                style={{ width: '48px', height: '28px' }}
                aria-hidden="true"
              >
                <span
                  className="rounded-full bg-white shadow-md transition-transform duration-200"
                  style={{ position: 'absolute', top: '4px', left: '4px', width: '20px', height: '20px', transform: participantsOnly ? 'translateX(20px)' : 'translateX(0)' }}
                />
              </div>
            </button>
          </div>

          {/* プッシュ通知の送信設定（新規作成時のみ） */}
          {!event && (
            <div className="rounded-lg border border-gray-200 bg-gray-50 p-3 sm:p-4">
              <button
                type="button"
                onClick={() => setSendNotification(!sendNotification)}
                className="w-full flex items-center justify-between gap-3 text-left"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className={`w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0 ${
                    sendNotification ? 'bg-blue-100' : 'bg-gray-200'
                  }`}>
                    {sendNotification ? (
                      <Bell className="w-4 h-4 text-blue-600" />
                    ) : (
                      <BellOff className="w-4 h-4 text-gray-500" />
                    )}
                  </div>
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-gray-900">参加者へプッシュ通知を送信</p>
                    <p className="text-xs text-gray-500 mt-0.5">
                      {sendNotification
                        ? selectedParticipants.length > 0
                          ? `${selectedParticipants.length}名の参加者に通知を送ります`
                          : '参加者を選択すると通知が送信されます'
                        : '通知は送信されません'}
                    </p>
                  </div>
                </div>
                {/* トグルスイッチ（横長ピル + 白丸ノブ）
                    寸法・位置は inline style で固定（上のトグルと同じ理由）。 */}
                <div
                  className={`relative rounded-full transition-colors duration-200 flex-shrink-0 ${
                    sendNotification ? 'bg-blue-600' : 'bg-gray-300'
                  }`}
                  style={{ width: '48px', height: '28px' }}
                  aria-hidden="true"
                >
                  <span
                    className="rounded-full bg-white shadow-md transition-transform duration-200"
                    style={{ position: 'absolute', top: '4px', left: '4px', width: '20px', height: '20px', transform: sendNotification ? 'translateX(20px)' : 'translateX(0)' }}
                  />
                </div>
              </button>
            </div>
          )}

          {/* 参加団体 */}
          <div>
            <label className="block text-gray-700 text-sm sm:text-base mb-1 sm:mb-2 flex items-center gap-2">
              <Building2 className="w-4 h-4" />
              参加団体
            </label>
            <input
              type="text"
              value={participatingOrganizations}
              onChange={(e) => setParticipatingOrganizations(e.target.value)}
              placeholder="参加団体名を入力（例：〇〇大学、△△サークル）"
              className="w-full px-3 sm:px-4 py-2 text-sm sm:text-base border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
            <p className="mt-1 text-xs text-gray-500">
              複数の場合は読点（、）で区切って入力してください
            </p>
          </div>

          {/* ボタン */}
          <div className="flex gap-2 sm:gap-3 pt-3 sm:pt-4">
            <button
              type="button"
              onClick={handleAnimatedClose}
              className="flex-1 px-4 sm:px-6 py-2 text-sm sm:text-base border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors"
            >
              キャンセル
            </button>
            <button
              type="submit"
              disabled={saving}
              className="flex-1 px-4 sm:px-6 py-2 text-sm sm:text-base bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all shadow-md hover:shadow-lg disabled:opacity-50"
            >
              {saving ? (
                <span className="flex items-center justify-center gap-2">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span className="hidden sm:inline">保存中...</span>
                </span>
              ) : (
                event ? '更新' : '作成'
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// =====================================================
// イベント詳細 - 議事録紐付けセクション
// =====================================================
interface LinkedMinute {
  linkId: string;
  minuteId: string;
  title: string;
  meeting_date: string;
  department: string;
  pdf_path?: string | null;
  external_url?: string | null;
  is_external?: boolean;
  pdf_url?: string | null;
}

interface MinuteSummary {
  id: string;
  title: string;
  meeting_date: string;
  department: string;
  pdf_path?: string | null;
  external_url?: string | null;
  is_external?: boolean;
}

function LinkedMinutesSection({ eventId, organizationId }: {
  eventId: string;
  organizationId: string;
}) {
  const supabase = createClient();
  const linkedApiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/events/${organizationId}/${eventId}/linked-minutes`;

  const [linked, setLinked] = useState<LinkedMinute[]>([]);
  const [loadingLinked, setLoadingLinked] = useState(true);
  const [showPicker, setShowPicker] = useState(false);
  const [allMinutes, setAllMinutes] = useState<MinuteSummary[]>([]);
  const [loadingPicker, setLoadingPicker] = useState(false);
  const [pickerSearch, setPickerSearch] = useState('');
  const [pickerDept, setPickerDept] = useState<string>('');
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [unlinkingId, setUnlinkingId] = useState<string | null>(null);
  const [linkingId, setLinkingId] = useState<string | null>(null);

  const fetchLinked = useCallback(async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(linkedApiBase, {
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      const r = await res.json();
      if (r.success) setLinked(r.linkedMinutes || []);
    } catch (e) {
      console.error('[LinkedMinutes] fetch error:', e);
    } finally {
      setLoadingLinked(false);
    }
  }, [eventId, organizationId]);

  useEffect(() => { fetchLinked(); }, [fetchLinked]);

  const handleOpenPicker = async () => {
    setShowPicker(true);
    setPickerSearch('');
    setPickerDept('');
    if (allMinutes.length > 0) return;
    setLoadingPicker(true);
    try {
      const { data, error } = await supabase
        .from('meeting_minutes')
        .select('id, title, meeting_date, department, pdf_path, external_url, is_external')
        .eq('organization_id', organizationId)
        .order('meeting_date', { ascending: false });
      if (!error) setAllMinutes((data || []) as MinuteSummary[]);
    } catch (e) {
      console.error('[LinkedMinutes] picker fetch error:', e);
    } finally {
      setLoadingPicker(false);
    }
  };

  const handleLink = async (minuteId: string) => {
    if (linkingId) return;
    setLinkingId(minuteId);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(linkedApiBase, {
        method: 'POST',
        headers: { Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ minuteId }),
      });
      const r = await res.json();
      if (res.ok && r.success) {
        await fetchLinked();
        setShowPicker(false);
      } else {
        alert(r.error || '登録に失敗しました');
      }
    } catch (e: any) {
      alert(`エラー: ${e?.message || ''}`);
    } finally {
      setLinkingId(null);
    }
  };

  const handleUnlink = async (minuteId: string) => {
    if (unlinkingId) return;
    setUnlinkingId(minuteId);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(`${linkedApiBase}/${minuteId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      if (res.ok) {
        setLinked(prev => prev.filter(m => m.minuteId !== minuteId));
      } else {
        const r = await res.json().catch(() => ({}));
        alert(r.error || '削除に失敗しました');
      }
    } catch (e: any) {
      alert(`エラー: ${e?.message || ''}`);
    } finally {
      setUnlinkingId(null);
    }
  };

  const openUrl = (url: string) => {
    const w = window as any;
    const isNative = !!(w.Capacitor && (
      (typeof w.Capacitor.isNativePlatform === 'function' && w.Capacitor.isNativePlatform()) ||
      w.Capacitor.platform === 'android' || w.Capacitor.platform === 'ios'
    ));
    if (isNative) {
      import('@capacitor/browser').then((m: any) => {
        if (m?.Browser?.open) m.Browser.open({ url });
        else window.open(url, '_blank');
      }).catch(() => window.open(url, '_blank'));
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  };

  const handleOpen = async (minute: LinkedMinute) => {
    if (openingId) return;
    // external_url があれば直接開く
    if (minute.external_url) { openUrl(minute.external_url); return; }
    // pdf_url (署名済み) があれば直接開く
    if (minute.pdf_url) { openUrl(minute.pdf_url); return; }
    // pdf_path から署名URLを生成
    if (!minute.pdf_path) return;
    setOpeningId(minute.minuteId);
    try {
      const { data } = await supabase.storage.from('meeting-minutes').createSignedUrl(minute.pdf_path, 3600);
      if (data?.signedUrl) openUrl(data.signedUrl);
    } catch (e) {
      console.error('[LinkedMinutes] open error:', e);
    } finally {
      setOpeningId(null);
    }
  };

  const linkedIds = new Set(linked.map(m => m.minuteId));

  // カテゴリ一覧（重複排除・出現順）
  const allDepts = useMemo(() => {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const m of allMinutes) {
      if (m.department && !seen.has(m.department)) { seen.add(m.department); result.push(m.department); }
    }
    return result;
  }, [allMinutes]);

  const filteredMinutes = allMinutes.filter(m => {
    if (pickerDept && m.department !== pickerDept) return false;
    if (pickerSearch && !m.title.includes(pickerSearch) && !m.department.includes(pickerSearch)) return false;
    return true;
  });

  const formatDate = (iso: string) => {
    const d = new Date(iso);
    return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
  };

  return (
    <div className="border-t pt-4">
      <div className="flex items-center justify-between gap-2 mb-3">
        <div className="flex items-center gap-2">
          <Link2 className="w-5 h-5 text-blue-600" />
          <h4 className="text-gray-900 font-medium">関連議事録</h4>
          {linked.length > 0 && (
            <span className="px-1.5 py-0.5 text-xs bg-blue-100 text-blue-700 rounded-full">{linked.length}</span>
          )}
        </div>
        <button
          onClick={handleOpenPicker}
          className="flex items-center gap-1 px-3 py-1.5 bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 rounded-lg text-xs font-medium transition-colors"
        >
          <Plus className="w-3.5 h-3.5" />
          議事録を紐付ける
        </button>
      </div>

      {/* 紐付け済みリスト */}
      {loadingLinked ? (
        <div className="flex justify-center py-3">
          <Loader2 className="w-4 h-4 animate-spin text-gray-400" />
        </div>
      ) : linked.length === 0 ? (
        <p className="text-sm text-gray-400 py-2 text-center">紐付けられた議事録はありません</p>
      ) : (
        <div className="space-y-1.5">
          {linked.map(m => {
            const isOpenable = !!(m.pdf_url || m.pdf_path || m.external_url);
            const isOpening = openingId === m.minuteId;
            const isUnlinking = unlinkingId === m.minuteId;
            return (
              <div
                key={m.linkId}
                className="flex items-center gap-2 px-3 py-2.5 bg-blue-50/60 border border-blue-100 rounded-xl"
              >
                <div
                  className={`flex-1 min-w-0 flex items-center gap-2 ${isOpenable ? 'cursor-pointer' : ''}`}
                  onClick={() => isOpenable && !isOpening && handleOpen(m)}
                >
                  {m.is_external
                    ? <ExternalLink className="w-4 h-4 text-emerald-500 flex-shrink-0" />
                    : <FileText className="w-4 h-4 text-blue-500 flex-shrink-0" />
                  }
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-gray-900 truncate">{m.title}</p>
                    <p className="text-xs text-gray-500">{formatDate(m.meeting_date)}　{m.department}</p>
                  </div>
                </div>
                {isOpening && <Loader2 className="w-4 h-4 animate-spin text-blue-500 flex-shrink-0" />}
                <button
                  onClick={() => handleUnlink(m.minuteId)}
                  disabled={isUnlinking}
                  className="p-1.5 text-gray-400 hover:text-red-500 hover:bg-red-50 rounded-lg transition-colors flex-shrink-0 disabled:opacity-50"
                  title="紐付けを解除"
                >
                  {isUnlinking ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <X className="w-3.5 h-3.5" />}
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* 議事録選択ピッカー */}
      {showPicker && (
        <div
          className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center sm:p-4 bg-black/50 animate-modal-fade-in"
          onClick={() => setShowPicker(false)}
          style={{ touchAction: 'none', backdropFilter: 'blur(8px)', WebkitBackdropFilter: 'blur(8px)' }}
        >
          <div
            className="bg-white w-full max-w-md sm:rounded-2xl rounded-t-2xl flex flex-col overflow-hidden animate-modal-slide-up"
            style={{ maxHeight: '80vh' }}
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-center justify-between p-4 border-b border-gray-200 flex-shrink-0">
              <h4 className="font-bold text-gray-900 flex items-center gap-2">
                <FileText className="w-4 h-4 text-blue-500" />
                議事録を選択
              </h4>
              <button onClick={() => setShowPicker(false)} className="p-1.5 hover:bg-gray-100 rounded-lg">
                <X className="w-5 h-5 text-gray-600" />
              </button>
            </div>
            {/* 検索 */}
            <div className="px-4 pt-3 pb-2 border-b border-gray-100 flex-shrink-0 space-y-2">
              <div className="flex items-center gap-2 px-3 py-2 border border-gray-300 rounded-lg focus-within:border-blue-400 focus-within:ring-1 focus-within:ring-blue-200">
                <Search className="w-4 h-4 text-gray-400 flex-shrink-0" />
                <input
                  type="text"
                  value={pickerSearch}
                  onChange={e => setPickerSearch(e.target.value)}
                  placeholder="タイトルで検索"
                  className="flex-1 min-w-0 text-sm bg-transparent focus:outline-none text-gray-900 placeholder-gray-400"
                  style={{ fontSize: '16px' }}
                />
              </div>
              {/* カテゴリボタン */}
              {allDepts.length > 0 && (
                <div className="flex gap-1.5 flex-wrap">
                  <button
                    type="button"
                    onClick={() => setPickerDept('')}
                    className={`px-2.5 py-1 rounded-full text-xs font-medium border transition-colors ${pickerDept === '' ? 'bg-blue-600 text-white border-blue-600' : 'bg-gray-50 text-gray-600 border-gray-200 hover:border-blue-300'}`}
                  >
                    すべて
                  </button>
                  {allDepts.map(d => (
                    <button
                      key={d}
                      type="button"
                      onClick={() => setPickerDept(d === pickerDept ? '' : d)}
                      className={`px-2.5 py-1 rounded-full text-xs font-medium border transition-colors ${pickerDept === d ? 'bg-blue-600 text-white border-blue-600' : 'bg-gray-50 text-gray-600 border-gray-200 hover:border-blue-300'}`}
                    >
                      {d}
                    </button>
                  ))}
                </div>
              )}
            </div>
            {/* 一覧 */}
            <div className="flex-1 overflow-y-auto">
              {loadingPicker ? (
                <div className="flex justify-center py-8">
                  <Loader2 className="w-5 h-5 animate-spin text-gray-400" />
                </div>
              ) : filteredMinutes.length === 0 ? (
                <p className="text-sm text-gray-500 text-center py-8">
                  {pickerSearch ? '一致する議事録がありません' : '議事録がまだありません'}
                </p>
              ) : (
                <div className="divide-y divide-gray-100">
                  {filteredMinutes.map(m => {
                    const alreadyLinked = linkedIds.has(m.id);
                    const isLinking = linkingId === m.id;
                    return (
                      <div
                        key={m.id}
                        className={`flex items-center gap-3 px-4 py-3 transition-colors ${alreadyLinked ? 'opacity-50' : 'hover:bg-blue-50/50 cursor-pointer active:bg-blue-100/50'}`}
                        onClick={() => !alreadyLinked && !isLinking && handleLink(m.id)}
                      >
                        {m.is_external
                          ? <ExternalLink className="w-4 h-4 text-emerald-500 flex-shrink-0" />
                          : <FileText className="w-4 h-4 text-blue-400 flex-shrink-0" />
                        }
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-medium text-gray-900 truncate">{m.title}</p>
                          <p className="text-xs text-gray-500">{formatDate(m.meeting_date)}　{m.department}</p>
                        </div>
                        {alreadyLinked ? (
                          <span className="text-xs text-gray-400 flex-shrink-0">登録済み</span>
                        ) : isLinking ? (
                          <Loader2 className="w-4 h-4 animate-spin text-blue-500 flex-shrink-0" />
                        ) : (
                          <Plus className="w-4 h-4 text-blue-400 flex-shrink-0" />
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
