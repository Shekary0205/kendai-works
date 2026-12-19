import { usePcLayout } from '../hooks/usePcLayout';
import React, { useState, useEffect, useCallback, useMemo, useRef, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import { useMemberFilter } from './MemberFilterBar';
import { MemberSearchInput, useMemberSearch } from './MemberSearchInput';
import { memberMatchesQuery, useMemberStudentIds } from '../utils/memberSearch';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { useBackButtonClose } from '../hooks/useBackButtonClose';
import { Check, ChevronLeft, ChevronRight, Plus, X, Users as UsersIcon, UserPlus, Building2, Send, Pencil, Trash2, Loader2, User, Clock, Calendar as CalendarIcon, MapPin, FileText, CheckSquare, Square, Bell, BellOff, Download, ExternalLink, Link2, Search, SlidersHorizontal } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { prefetch, endpoints, getCached, writeCache, MEMBERS_CHANGED_EVENT } from '../utils/dataCache';
import { compareAcademic, academicRank } from '../utils/academicOrder';
import { PastYearNote, withFiscalYear, type FiscalYearState } from './FiscalYear';
import { AddToCalendarButton, ShareEventButton } from './AddToCalendar';
import { TimePickerSheet, showTime, type TimeTab } from './TimePicker';
import { addDays, coversDate, daysBetween, eventTimeText, EVENT_MAX_SPAN_DAYS, isMultiDay, lastDayOf, layoutWeek, parseEndDate, visibleRuns, type WeekItem } from '../utils/eventSpan';
import { useLineGroups } from '../utils/lineGroups';

// 予定の登録・編集で、時刻の行の右に置く押せる値
const TIME_ROW_BTN: React.CSSProperties = { flex: 1, minWidth: 0, height: 44, textAlign: 'right', fontSize: 16, color: 'var(--kw-text)', cursor: 'pointer' };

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

// 予定の色(bg-xxx のクラス名)を、月の表の帯に使う色コードにする
const EVENT_BAND_COLORS: Record<string, string> = {
  'bg-blue-500': '#3b82f6', 'bg-purple-500': '#a855f7', 'bg-green-500': '#22c55e', 'bg-red-500': '#ef4444',
  'bg-yellow-500': '#eab308', 'bg-pink-500': '#ec4899', 'bg-slate-400': '#94a3b8', 'bg-stone-400': '#a8a29e',
  'bg-sky-300': '#7dd3fc', 'bg-rose-300': '#fda4af', 'bg-teal-300': '#5eead4',
};
const eventBandColor = (c?: string) => EVENT_BAND_COLORS[c || ''] || '#3b82f6';

interface Event {
  id: string;
  title: string;
  date: Date;
  /** 最後の日。2日以上にまたがる予定だけ持つ(単日は undefined) */
  endDate?: Date;
  startTime: string;
  endTime: string;
  location?: string;
  description: string;
  participants: Participant[];
  color: string;
  sharedWith?: string[];
  participatingOrganizations?: string;
  participants_only?: boolean; // 限定公開（参加者にのみ表示）
  line_group_attend?: boolean; // 予定の開始時に団体のLINEグループへ出席ボタンを送る
  line_group_ids?: string[]; // 出席ボタンを送るグループ (空なら結び付けたすべて)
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
  /** 年度の切り替え。過去の年度を見ているあいだは見るだけ */
  fiscal?: FiscalYearState | null;
  onOpenFiscalYear?: () => void;
  /** PC: スケジュールの画面が表に出ているか。左メニューで別の機能へ移ったら、1画面の予定の詳細を閉じる */
  isActive?: boolean;
  /** 通知から開く予定 (この予定の詳細を出す) */
  initialEventId?: string | null;
  onInitialEventHandled?: () => void;
}

// 団体リスト（共有先選択用）
const ORGANIZATIONS = [
  { id: 'org-001', name: '学友会執行部' },
  { id: 'org-002', name: '藤龍祭実行委員会' },
  { id: 'org-003', name: '体育祭実行委員会' },
  { id: 'org-004', name: 'KPAL' },
  { id: 'org-005', name: '部長会' },
];

export function SharedCalendar({ organizationName, organizationId, organizationMembers, currentUserId, userRole = 'member', onNavigateToTask, initialShowTasks = false, onShowTasksChange, onModalOpenChange, fiscal, onOpenFiscalYear, isActive = true, initialEventId, onInitialEventHandled }: SharedCalendarProps) {
  // 幅 1024px 以上では、左に月の表、右に選んだ日の予定を並べる
  const isPc = usePcLayout();
  // PCの月の表は画面の高さに収めるので、升目の高さから出せる帯の数を決める
  const [pcBandFit, setPcBandFit] = useState(3);
  const calendarObserver = useRef<ResizeObserver | null>(null);
  const measureCalendar = useCallback((grid: HTMLDivElement | null) => {
    calendarObserver.current?.disconnect();
    calendarObserver.current = null;
    if (!grid || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const cell = grid.querySelector<HTMLElement>('.kw-mcell');
      if (!cell) return;
      // 升目の余白6 + 日付の数字28 を除き、帯1本は24
      setPcBandFit(Math.max(1, Math.min(4, Math.floor((cell.clientHeight - 34) / 24))));
    };
    calendarObserver.current = new ResizeObserver(measure);
    calendarObserver.current.observe(grid);
    measure();
  }, []);
  // 過去の年度を見るときは、その年度の最後の月 (3 月) から開く
  const [currentDate, setCurrentDate] = useState(() => {
    const now = new Date();
    if (fiscal?.isPast && fiscal.viewYear !== null) {
      const lastMonth = new Date(fiscal.viewYear + 1, 2, 1);
      if (lastMonth < now) return lastMonth;
    }
    return now;
  });
  const readOnlyYear = !!fiscal?.isPast;
  // サーバーが年度に対応しているときだけ、見ている年度の予定に絞る
  const listFiscalYear = fiscal?.available ? fiscal.viewYear : null;
  // 月ごとの予定の控えの名前 (過去の年度を見ているときは年度つきにして、今の年度の控えと混ざらないようにする)
  const eventsCacheUrl = (y: number, m: number) => withFiscalYear(endpoints.events(organizationId, y, m), fiscal);

  // 現在月のキャッシュから初期events/sharedEventsを同期取得
  const buildInitialFromCache = (date: Date) => {
    const cache = getCached<any>(eventsCacheUrl(date.getFullYear(), date.getMonth() + 1));
    if (!cache?.data?.success) return { events: [], sharedEvents: [], hasCache: false };
    const result = cache.data;
    const evs = (result.events || []).map((e: any) => ({
      id: e.id, title: e.title, date: parseDateString(e.event_date), endDate: parseEndDate(e.end_date, parseDateString(e.event_date)),
      startTime: e.start_time?.substring(0, 5) || '', endTime: e.end_time?.substring(0, 5) || '',
      location: e.location || '', description: e.description, color: e.color,
      createdBy: e.created_by, createdByName: e.createdByName,
      participants: e.participants || [], sharedWith: e.sharedWith || [],
      participatingOrganizations: e.participating_organizations || '',
      participants_only: e.participants_only || false,
      line_group_attend: !!e.line_group_attend,
      line_group_ids: Array.isArray(e.line_group_ids) ? e.line_group_ids : [],
    }));
    const shared = (result.sharedEvents || []).map((e: any) => ({
      id: e.id, title: e.title, date: parseDateString(e.event_date), endDate: parseEndDate(e.end_date, parseDateString(e.event_date)),
      startTime: e.start_time?.substring(0, 5) || '', endTime: e.end_time?.substring(0, 5) || '',
      location: e.location || '', description: e.description, color: e.color,
      createdBy: e.created_by, createdByName: e.createdByName,
      participants: e.participants || [], isShared: true, sharedFrom: e.sharedFrom,
      participatingOrganizations: e.participating_organizations || '',
      participants_only: e.participants_only || false,
      line_group_attend: !!e.line_group_attend,
      line_group_ids: Array.isArray(e.line_group_ids) ? e.line_group_ids : [],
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
  // PC: 詳細の1画面から戻ってきたときだけ、月の表をふわっと出す(最初の表示では動かさない)
  const detailWasOpen = useRef(false);
  if (showEventDetail) detailWasOpen.current = true;
  // PC の詳細は画面の外枠(body)に出しているので、別の機能へ移ったら閉じる(残ると上にかぶさる)
  useEffect(() => {
    if (isPc && !isActive) { setShowEventDetail(false); detailWasOpen.current = false; }
  }, [isPc, isActive]);
  // 新デザイン: カレンダーの下に一覧を出す日と、表示の設定の窓
  const [dayView, setDayView] = useState<Date>(() => new Date());
  const [showFilter, setShowFilter] = useState(false);
  const [filterClosing, setFilterClosing] = useState(false);
  // スケジュール詳細・編集モーダルが開いている間は親 (Dashboard) の
  // タブバーを非表示にしてもらうため、状態変化を通知
  useEffect(() => {
    onModalOpenChange?.(showEventModal || showEventDetail);
  }, [showEventModal, showEventDetail, onModalOpenChange]);

  // アンマウント時もOFFを通知（クリーンアップ）
  useEffect(() => {
    return () => onModalOpenChange?.(false);
  }, [onModalOpenChange]);
  const [selectedDate, setSelectedDate] = useState<Date | null>(null);
  const [selectedEvent, setSelectedEvent] = useState<Event | null>(null);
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
        withFiscalYear(`https://${projectId}.supabase.co/functions/v1/make-server-04680042/projects/${organizationId}`, fiscal),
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
              end_date?: string | null;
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
              date: parseDateString(e.event_date), endDate: parseEndDate(e.end_date, parseDateString(e.event_date)),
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

    // その月にかかる予定 (月の前から続く複数日の予定も含める)。
    // データベースがまだ終了日の列を持たないあいだは、開始日だけで絞る
    let spanReady = true;
    const inMonth = (q: any) => spanReady
      ? q.lte('event_date', endDate).or(`event_date.gte.${startDate},end_date.gte.${startDate}`)
      : q.gte('event_date', startDate).lte('event_date', endDate);

    // 1. 自団体のイベント
    const ownBase = () => inMonth(supabase
      .from('events')
      .select('*')
      .eq('organization_id', organizationId));
    const ownQuery = (withYear: boolean) => withYear && listFiscalYear !== null
      ? ownBase().eq('fiscal_year', listFiscalYear).order('event_date', { ascending: true })
      : ownBase().order('event_date', { ascending: true });
    let { data: ownEvents, error: ownError } = await ownQuery(true);
    // 列が無いというエラー (42703) のときは、終了日 → 年度の順に絞り込みを外して取り直す
    if (ownError && ownError.code === '42703') {
      spanReady = false;
      ({ data: ownEvents, error: ownError } = await ownQuery(true));
      if (ownError && listFiscalYear !== null && ownError.code === '42703') {
        ({ data: ownEvents } = await ownQuery(false));
      }
    }

    // 2. 自団体に共有されたイベントの id を取得
    const { data: sharedRel } = await supabase
      .from('event_shared_organizations')
      .select('event_id')
      .eq('shared_organization_id', organizationId);
    const sharedIds = (sharedRel || []).map((s: any) => s.event_id);

    // 3. 共有イベント本体 (該当月のみ)
    let sharedEventsData: any[] = [];
    if (sharedIds.length > 0) {
      const { data } = await inMonth(supabase
        .from('events')
        .select('*')
        .in('id', sharedIds))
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
      end_date: e.end_date ?? null,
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
      line_group_attend: !!e.line_group_attend,
      line_group_ids: Array.isArray(e.line_group_ids) ? e.line_group_ids : [],
    }));
    const sharedEventsRaw = sharedEventsData.map(e => ({
      id: e.id,
      title: e.title,
      event_date: e.event_date,
      end_date: e.end_date ?? null,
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
      line_group_attend: !!e.line_group_attend,
      line_group_ids: Array.isArray(e.line_group_ids) ? e.line_group_ids : [],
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
      writeCache(eventsCacheUrl(year, month), {
        success: true,
        events: eventsRawVisible,
        sharedEvents: sharedEventsRawVisible,
      });
    } catch {}

    return { eventsRaw: eventsRawVisible, sharedEventsRaw: sharedEventsRawVisible };
  }, [organizationId, supabase, currentUserId, listFiscalYear]);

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
        date: parseDateString(e.event_date), endDate: parseEndDate(e.end_date, parseDateString(e.event_date)),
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
        line_group_attend: !!e.line_group_attend,
        line_group_ids: Array.isArray(e.line_group_ids) ? e.line_group_ids : [],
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
      const url = eventsCacheUrl(date.getFullYear(), date.getMonth() + 1);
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
    // 新しいメンバーが加入すると、全員参加の予定の参加者にサーバーで加えられる
    window.addEventListener(MEMBERS_CHANGED_EVENT, onRefresh);
    return () => {
      window.removeEventListener('appRefresh', onRefresh);
      window.removeEventListener(MEMBERS_CHANGED_EVENT, onRefresh);
    };
  }, [fetchEvents]);

  // イベント作成
  const createEvent = async (eventData: {
    title: string;
    date: string;
    /** 終了日 (YYYY-MM-DD)。単日の予定は空 */
    endDate?: string;
    startTime: string;
    endTime: string;
    location: string;
    description: string;
    color: string;
    participantIds: string[];
    sharedOrganizationIds: string[];
    participatingOrganizations?: string;
    participantsOnly?: boolean;
    lineGroupAttend?: boolean;
    lineGroupIds?: string[];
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
      endDate: parseEndDate(eventData.endDate, parseDateString(eventData.date)),
      startTime: eventData.startTime,
      endTime: eventData.endTime,
      location: eventData.location,
      description: eventData.description,
      color: eventData.color,
      participants,
      sharedWith: [],
      createdBy: currentUserId,
      participants_only: !!eventData.participantsOnly,
      line_group_attend: !!eventData.lineGroupAttend,
      line_group_ids: eventData.lineGroupIds || [],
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
              endDate: parseEndDate(serverEvent.end_date, parseDateString(serverEvent.event_date)),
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
              line_group_attend: !!serverEvent.line_group_attend,
              line_group_ids: Array.isArray(serverEvent.line_group_ids) ? serverEvent.line_group_ids : [],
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
    /** 終了日 (YYYY-MM-DD)。単日の予定は空 */
    endDate?: string;
    startTime: string;
    endTime: string;
    location: string;
    description: string;
    color: string;
    participantIds: string[];
    sharedOrganizationIds: string[];
    participatingOrganizations?: string;
    participantsOnly?: boolean;
    lineGroupAttend?: boolean;
    lineGroupIds?: string[];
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
        endDate: parseEndDate(eventData.endDate, parseDateString(eventData.date)),
        startTime: eventData.startTime,
        endTime: eventData.endTime,
        location: eventData.location,
        description: eventData.description,
        color: eventData.color,
        participants,
        participants_only: !!eventData.participantsOnly,
        line_group_attend: !!eventData.lineGroupAttend,
        line_group_ids: eventData.lineGroupIds || [],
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
      // 複数日の予定は、開始日から終了日までの毎日に出す
      .filter(event => coversDate(event, date))
      // 複数日の予定を先に (開始の早い順)。あとは時間帯順にソート (startTime は "HH:mm" 形式のため文字列比較で OK)
      // 開始時刻が同じ場合は終了時刻、それも同じ場合はタイトルで安定ソート
      .sort((a, b) => {
        const ma = isMultiDay(a), mb = isMultiDay(b);
        if (ma !== mb) return ma ? -1 : 1;
        if (ma && mb) {
          const d = a.date.getTime() - b.date.getTime();
          if (d !== 0) return d;
        }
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

  // イベント新規作成モーダルを開く（ヘッダーの「イベント追加」/一覧下部の追加ボタン用）
  const handleOpenCreate = (date: Date) => {
    setSelectedDate(date);
    setSelectedEvent(null);
    setShowEventModal(true);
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


  // 通知から開く予定: 読み込み済みの月にあればすぐ詳細を出す。無ければその予定の日付だけ調べて、その月へ移ってから出す
  const initialEventLookupRef = useRef<{ id: string; phase: 'fetching' | 'moved' } | null>(null);
  useEffect(() => {
    if (!initialEventId) { initialEventLookupRef.current = null; return; }
    const found = events.find(e => e.id === initialEventId) || sharedEvents.find(e => e.id === initialEventId);
    const done = () => { initialEventLookupRef.current = null; onInitialEventHandled?.(); };
    if (found) {
      setSelectedEvent(found);
      setSelectedDate(found.date);
      setShowEventDetail(true);
      done();
      return;
    }
    const look = initialEventLookupRef.current?.id === initialEventId ? initialEventLookupRef.current : null;
    if (look?.phase === 'fetching' || loading) return;
    // その月へ移って読み込んでも無い (消された・見られない) ときは、スケジュールの画面のままにする
    if (look?.phase === 'moved') { done(); return; }
    initialEventLookupRef.current = { id: initialEventId, phase: 'fetching' };
    (async () => {
      try {
        const { data } = await supabase.from('events').select('event_date').eq('id', initialEventId).maybeSingle();
        if (initialEventLookupRef.current?.id !== initialEventId) return;
        const d = data?.event_date ? parseDateString(data.event_date) : null;
        if (d && (d.getFullYear() !== currentDate.getFullYear() || d.getMonth() !== currentDate.getMonth())) {
          initialEventLookupRef.current = { id: initialEventId, phase: 'moved' };
          setLoading(true);
          setCurrentDate(new Date(d.getFullYear(), d.getMonth(), 1));
          return;
        }
        done();
      } catch {
        if (initialEventLookupRef.current?.id === initialEventId) done();
      }
    })();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialEventId, events, sharedEvents, loading]);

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

  // 下に一覧を出す日(初期値は今日)
  const dayEvents = getEventsForDate(dayView);
  const dayTasks = getTasksForDate(dayView);
  const closeFilter = () => {
    setFilterClosing(true);
    window.setTimeout(() => { setShowFilter(false); setFilterClosing(false); }, 200);
  };

  return (
    <div className={`kw${isPc ? ' pc-cal' : ''}${isPc && detailWasOpen.current && !(showEventDetail && selectedEvent) ? ' pc-cal-return' : ''}`} style={{ background: 'transparent', overflow: 'visible', gap: 20, visibility: isPc && showEventDetail && selectedEvent ? 'hidden' : undefined }}>
      <PastYearNote fiscal={fiscal} onOpen={onOpenFiscalYear} />
      {/* 月のカレンダー。日付を押すと下にその日の予定が出る */}
      <div className="kw-card" style={{ padding: '16px 12px 12px', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 4px' }}>
          <button className="kw-icon-btn is-bare" aria-label="前の月" onClick={previousMonth}><ChevronLeft /></button>
          <b style={{ fontSize: 17, flex: 1, textAlign: 'center' }}>{currentDate.getFullYear()}年{monthNames[currentDate.getMonth()]}</b>
          <button className="kw-icon-btn is-bare" aria-label="次の月" onClick={nextMonth}><ChevronRight /></button>
          <button className="kw-icon-btn is-bare" aria-label="表示の設定" onClick={() => setShowFilter(true)} style={(showTasks || selectedOtherOrgs.size > 0) ? { color: 'var(--kw-p)' } : undefined}>
            <SlidersHorizontal />
          </button>
        </div>

        {loading ? (
          <div style={{ display: 'grid', placeItems: 'center', padding: 32 }}>
            <Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} />
          </div>
        ) : (
          <div className="kw-mcal kw-swap" ref={measureCalendar} key={`${currentDate.getFullYear()}-${currentDate.getMonth()}`}>
            {weekDays.map((day, i) => <span key={day} className={`kw-mcal-head${i === 0 ? ' is-sun' : i === 6 ? ' is-sat' : ''}`}>{day}</span>)}
            {(() => {
              // 予定名を細い帯で出す(スマホは2段、PCは升目の高さに入る段まで。あふれた分は「+N」)。
              // 週ごとに段を決め、複数日の予定は開始日から終了日まで1本の帯でつなぐ
              type BandData = { title: string; color: string; done?: boolean };
              const allEvents = [...events, ...sharedEvents, ...otherOrgEvents];
              const cells: React.ReactNode[] = [];
              const spans: React.ReactNode[] = [];
              for (let w = 0; w < 6; w++) {
                const weekStart = calendarDays[w * 7];
                const weekEnd = calendarDays[w * 7 + 6];
                const items: WeekItem<BandData>[] = [];
                for (const ev of allEvents) {
                  if (!isMultiDay(ev) || ev.date > weekEnd || lastDayOf(ev) < weekStart) continue;
                  items.push({ key: `e-${ev.id}-${ev.fromOrganizationId || ''}`, start: ev.date, end: lastDayOf(ev), data: { title: ev.title, color: eventBandColor(ev.color) } });
                }
                for (let c = 0; c < 7; c++) {
                  const date = calendarDays[w * 7 + c];
                  for (const ev of getEventsForDate(date)) {
                    if (isMultiDay(ev)) continue;
                    items.push({ key: `e-${ev.id}-${ev.fromOrganizationId || ''}`, start: date, end: date, data: { title: ev.title, color: eventBandColor(ev.color) } });
                  }
                  for (const t of getTasksForDate(date)) {
                    items.push({ key: `t-${t.id}-${t.fromOrganizationId || ''}`, start: date, end: date, data: { title: t.title, color: t.completed ? '#6b7280' : '#16A34A', done: t.completed } });
                  }
                }
                const placed = layoutWeek(weekStart, items);
                const onDay = (c: number) => placed.filter(p => p.col0 <= c && c <= p.col1);
                // PCは升目の高さに入る数だけ出す。全部入らない日は「+N」の行のぶん1段減らす
                const limits = Array.from({ length: 7 }, (_, c) => {
                  const n = onDay(c).length;
                  return !isPc ? 2 : n <= pcBandFit ? pcBandFit : Math.max(1, pcBandFit - 1);
                });
                for (let c = 0; c < 7; c++) {
                  const index = w * 7 + c;
                  const date = calendarDays[index];
                  const inMonth = isCurrentMonth(date);
                  const here = onDay(c);
                  const shown = here.filter(p => p.lane < limits[c]);
                  const lanes = shown.reduce((m, p) => Math.max(m, p.lane + 1), 0);
                  const hidden = here.length - shown.length;
                  const selected = date.toDateString() === dayView.toDateString();
                  const cls = [
                    'kw-mcell',
                    !inMonth ? 'is-out' : c === 0 ? 'is-sun' : c === 6 ? 'is-sat' : '',
                    isToday(date) ? 'is-today' : '',
                    selected ? 'is-sel' : '',
                  ].filter(Boolean).join(' ');
                  cells.push(
                    <button
                      key={index}
                      className={cls}
                      style={{ gridRow: w + 2, gridColumn: c + 1 }}
                      aria-pressed={selected}
                      aria-label={`${date.getMonth() + 1}月${date.getDate()}日 ${here.length > 0 ? `予定${here.length}件` : '予定なし'}`}
                      onClick={() => setDayView(date)}
                    >
                      <span className="kw-mnum">{date.getDate()}</span>
                      {Array.from({ length: lanes }, (_, lane) => {
                        const p = shown.find(x => x.lane === lane);
                        // 複数日の帯(上に重ねて描く)と空いた段は、高さだけ取って段をそろえる
                        if (!p || p.multi) return <span key={`gap-${lane}`} className="kw-band is-gap" aria-hidden="true" />;
                        return <span key={p.key} className={`kw-band${p.data.done ? ' is-done' : ''}`} style={{ '--c': p.data.color } as React.CSSProperties}>{p.data.title}</span>;
                      })}
                      {hidden > 0 && <span className="kw-mcal-more">+{hidden}</span>}
                    </button>
                  );
                }
                for (const p of placed) {
                  if (!p.multi) continue;
                  for (const [r0, r1] of visibleRuns(p, c => limits[c])) {
                    const contL = r0 > p.col0 || p.fromPrev;
                    const contR = r1 < p.col1 || p.toNext;
                    spans.push(
                      <span
                        key={`${p.key}-w${w}-${r0}`}
                        className={`kw-band is-span${contL ? ' is-cont-l' : ''}${contR ? ' is-cont-r' : ''}`}
                        aria-hidden="true"
                        style={{ '--c': p.data.color, '--lane': p.lane, gridRow: w + 2, gridColumn: `${r0 + 1} / ${r1 + 2}`, ...(r0 === 0 && !contL ? { marginLeft: 3 } : null) } as React.CSSProperties}
                      >{p.data.title}</span>
                    );
                  }
                }
              }
              return <>{cells}{spans}</>;
            })()}
          </div>
        )}
      </div>

      {/* 読み込み失敗表示（表示中の予定が最新でない可能性があるため、再試行を促す） */}
      {!loading && loadError && (
        <div className="kw-group">
          <div className="kw-row">
            <span className="kw-row-main"><b style={{ color: 'var(--kw-ng)' }}>予定の読み込みに失敗しました</b><span>表示中の予定は最新でない可能性があります</span></span>
            <button type="button" className="kw-btn is-secondary is-sm" onClick={() => { setLoading(true); fetchEvents(); }}>再試行</button>
          </div>
        </div>
      )}

      {/* 選んだ日の予定 */}
      <section className="kw-sec">
        <div className="kw-sec-h">
          <h2>{dayView.getMonth() + 1}月{dayView.getDate()}日({weekDays[dayView.getDay()]})</h2>
          {!readOnlyYear && (
            <button className="kw-btn is-text" style={{ margin: '-8px -4px -8px 0' }} onClick={() => handleOpenCreate(dayView)}>
              <Plus />イベント追加
            </button>
          )}
        </div>
        <div className="kw-group kw-swap" key={dayView.toDateString()}>
          {dayEvents.length === 0 && dayTasks.length === 0 && (
            <div className="kw-row"><span className="kw-row-main"><span>予定はありません</span></span></div>
          )}
          {dayEvents.map(event => {
            const from = event.fromOrganizationName || (event.isShared ? `${event.sharedFrom}から共有` : '');
            return (
              <button key={event.id} className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={(e) => handleEventClick(event, e)}>
                <span className={`kw-color ${event.color}`} />
                <span className="kw-row-main">
                  <b className="kw-ellip">{event.title}</b>
                  <span className="kw-ellip">
                    {eventTimeText(event)}
                    {event.location ? ` ・ ${event.location}` : ''}
                    {from ? ` ・ ${from}` : ''}
                  </span>
                </span>
                <ChevronRight className="kw-chev" />
              </button>
            );
          })}
          {dayTasks.map(task => (
            <button
              key={`task-${task.id}-${task.fromOrganizationId || 'own'}`}
              className="kw-row"
              style={{ width: '100%', textAlign: 'left', opacity: task.completed ? 0.6 : 1 }}
              onClick={() => {
                if (task.fromOrganizationId) {
                  // 他団体のタスクは簡易モーダルを表示
                  setSelectedOtherOrgTask(task);
                } else if (onNavigateToTask) {
                  // 自分の団体のタスクはプロジェクトのタスク詳細に遷移
                  onNavigateToTask(task.id, task.projectId);
                }
              }}
            >
              <span className="kw-color" style={{ background: task.completed ? '#6b7280' : '#16A34A', borderRadius: 3 }} />
              <span className="kw-row-main">
                <b className="kw-ellip" style={{ textDecoration: task.completed ? 'line-through' : 'none' }}>{task.title}</b>
                <span className="kw-ellip">
                  タスクの締切
                  {(task.fromOrganizationName || task.projectName) ? ` ・ ${task.fromOrganizationName || task.projectName}` : ''}
                </span>
              </span>
              <ChevronRight className="kw-chev" />
            </button>
          ))}
        </div>
      </section>

      {/* 表示の設定(タスク締切、他の所属団体のイベント) */}
      {showFilter && createPortal(
        <div className={`kw${filterClosing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={closeFilter} />
          <div className="kw-sheet" style={{ maxHeight: '80vh', paddingBottom: 'calc(28px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <h2>表示の設定</h2>
            <div style={{ overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 20, minHeight: 0 }}>
              <div className="kw-form">
                <div className="kw-form-row">
                  <label style={{ width: 'auto', flex: 1 }}>タスク締切を表示</label>
                  {loadingTasks && <Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} />}
                  <button className={`kw-switch${showTasks ? ' is-on' : ''}`} aria-label="タスク締切を表示" aria-pressed={showTasks} onClick={() => setShowTasks(!showTasks)} />
                </div>
              </div>
              {userOrganizations.length > 0 && (
                <section className="kw-sec">
                  <div className="kw-label" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    他の所属団体のイベントを表示
                    {loadingOtherOrgs && <Loader2 className="animate-spin" style={{ width: 16, height: 16, color: 'var(--kw-p)' }} />}
                  </div>
                  <div className="kw-form">
                    {userOrganizations.map(org => (
                      <div key={org.id} className="kw-form-row">
                        <label style={{ width: 'auto', flex: 1 }}>{org.name}</label>
                        <button className={`kw-switch${selectedOtherOrgs.has(org.id) ? ' is-on' : ''}`} aria-label={org.name} aria-pressed={selectedOtherOrgs.has(org.id)} onClick={() => toggleOtherOrg(org.id)} />
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </div>
            <button className="kw-btn is-secondary is-block" onClick={closeFilter}>閉じる</button>
          </div>
        </div>,
        document.body
      )}

      {/* イベント詳細モーダル（createPortalでoverflow:hidden親のクリップを回避） */}
      {showEventDetail && selectedEvent && (!isPc || isActive) && createPortal(
        <EventDetailModal
          event={selectedEvent}
          organizationId={organizationId}
          organizationName={organizationName}
          organizationMembers={organizationMembers}
          currentUserId={currentUserId}
          userRole={userRole}
          readOnly={readOnlyYear}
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
  const [closing, setClosing] = useState(false);
  const close = () => { setClosing(true); window.setTimeout(onClose, 200); };
  const formatDate = (date: Date) => {
    const weekDays = ['日', '月', '火', '水', '木', '金', '土'];
    return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日（${weekDays[date.getDay()]}）`;
  };

  const row = (label: string, value: React.ReactNode) => (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, fontSize: 15 }}>
      <span style={{ color: 'var(--kw-sub)', flex: 'none' }}>{label}</span>
      <b style={{ fontWeight: 600, textAlign: 'right', minWidth: 0, overflowWrap: 'anywhere' }}>{value}</b>
    </div>
  );

  return (
    <div className={`kw${closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'transparent' }}>
      <button className="kw-scrim" aria-label="閉じる" onClick={close} />
      <div className={`kw-sheet${task.assignees && task.assignees.length > 0 ? ' is-wide' : ''}`} style={{ maxHeight: '85vh', gap: 16, paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
        <span className="kw-grab" />
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <h2 style={{ overflowWrap: 'anywhere', textDecoration: task.completed ? 'line-through' : undefined }}>{task.title}</h2>
            <span className="kw-sub">{task.fromOrganizationName}のタスク</span>
          </div>
          <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={close}><X /></button>
        </div>
        <div className="kw-scroll">
          <div className="kw-cols">
          <div>
          <div className="kw-card" style={{ background: 'var(--kw-soft)', gap: 12 }}>
            {row('種別', `プロジェクト管理${task.projectName ? ` (${task.projectName})` : ''}`)}
            {row('締切日', formatDate(task.dueDate))}
            {row('ステータス', task.completed ? '完了' : '未完了')}
          </div>
          {task.description && (
            <p style={{ fontSize: 15, lineHeight: 1.8, whiteSpace: 'pre-wrap', padding: '0 4px' }}>{task.description}</p>
          )}
          </div>
          {task.assignees && task.assignees.length > 0 && (
            <div>
            <section className="kw-sec">
              <div className="kw-sec-h"><h2 style={{ fontSize: 17 }}>担当者 {task.assignees.length}名</h2></div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {task.assignees.map((assignee) => (
                  <span key={assignee.id} className="kw-pill">{assignee.name}</span>
                ))}
              </div>
            </section>
            </div>
          )}
          </div>
        </div>
        <button className="kw-btn is-secondary" onClick={close}>閉じる</button>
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
  /** 過去の年度の予定 (見るだけ) */
  readOnly?: boolean;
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
function AttendanceStatusSection({ eventId, organizationId, participants, eventTitle, eventDate, eventEndDate, eventStartTime, eventEndTime, organizationName, organizationMembers, userRole = 'member' }: {
  eventId: string;
  organizationId: string;
  participants: { id: string; name: string }[];
  eventTitle: string;
  eventDate: Date | string;
  eventEndDate?: Date;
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
  const studentIds = useMemberStudentIds(organizationId);
  const hopefulListSearch = useMemberSearch(organizationId);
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
  const hopefulListModal = useAnimatedModal(showHopefulList, () => setShowHopefulList(false));
  const hopefulRegisterModal = useAnimatedModal(showHopefulRegister, () => setShowHopefulRegister(false));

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
      const eventTimeStr = eventStartTime && eventEndTime
        ? (eventEndDate && daysBetween(dateObj, eventEndDate) > 0
          ? `${eventStartTime} 〜 ${eventEndDate.getFullYear()}年${eventEndDate.getMonth() + 1}月${eventEndDate.getDate()}日 ${eventEndTime}`
          : `${eventStartTime} 〜 ${eventEndTime}`)
        : '';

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
      <section className="kw-sec">
        <div className="kw-sec-h"><h2 style={{ fontSize: 17 }}>出席状況</h2></div>
        <button type="button" className="kw-group" style={{ background: 'var(--kw-soft)', textAlign: 'left' }} onClick={() => setShowModal(true)}>
          <span className="kw-row">
            <span className="kw-row-main">
              <b style={{ display: 'flex', gap: 14 }}>
                <span style={{ color: 'var(--kw-ok)' }}>出席 {attendees.length}名</span>
                <span style={{ color: 'var(--kw-sub)' }}>欠席 {absentees.length}名</span>
              </b>
            </span>
            <span className="kw-sub">一覧を見る</span>
            <ChevronRight className="kw-chev" />
          </span>
        </button>
      </section>

      {/* 出席者・欠席者一覧（Portalで body にレンダー、親のスタッキングコンテキストを回避） */}
      {attendanceModal.render && createPortal(
        <div className={`kw${attendanceModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 200, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={attendanceModal.requestClose} />
          <div className="kw-sheet is-wide" style={{ height: '92vh', gap: 16, paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flex: 'none' }}>
              <h2>出席状況</h2>
              <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={attendanceModal.requestClose}><X /></button>
            </div>
            {(() => {
              const filteredAttendees = attendees.filter(a => filterMember({ id: a.id, name: a.name }));
              const filteredAbsentees = absentees.filter(a => filterMember({ id: a.id, name: a.name }));
              return (
                <div className="kw-scroll" style={{ flex: 1 }}>
                  <div className="kw-stats">
                    <div className="kw-stat" style={{ background: 'var(--kw-ok-soft)' }}>
                      <span style={{ color: 'var(--kw-ok)' }}>出席</span>
                      <b style={{ color: 'var(--kw-ok)' }}>{filteredAttendees.length}<small>名</small></b>
                    </div>
                    <div className="kw-stat" style={{ background: 'var(--kw-soft)' }}>
                      <span>欠席</span>
                      <b>{filteredAbsentees.length}<small>名</small></b>
                    </div>
                  </div>

                  <FilterBar />

                  {/* PCでは出席と欠席を左右に並べる(スマホは今までどおり縦) */}
                  <div className="kw-pair">
                  <section className="kw-sec">
                    <div className="kw-sec-h"><h2>出席 {filteredAttendees.length}名</h2></div>
                    <div className="kw-group">
                      {filteredAttendees.length === 0 ? (
                        <div className="kw-row"><span className="kw-row-main"><span>{attendees.length === 0 ? 'まだ出席者はいません' : '該当する出席者はいません'}</span></span></div>
                      ) : filteredAttendees.map(a => (
                        <div key={a.id} className="kw-row" style={{ minHeight: 56 }}>
                          <span className="kw-row-main">
                            <b style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.name}</b>
                            <span>{new Date(a.attendedAt).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })}</span>
                          </span>
                          {isAdmin && (
                            <button
                              className="kw-btn is-white is-sm"
                              style={{ height: 36, padding: '0 14px', fontSize: 13 }}
                              onClick={() => handleCorrectAttendance(a.id, a.name, false)}
                              disabled={correctingId === a.id}
                            >
                              {correctingId === a.id ? '...' : '欠席にする'}
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </section>

                  <section className="kw-sec">
                    <div className="kw-sec-h"><h2>欠席 {filteredAbsentees.length}名</h2></div>
                    <div className="kw-group">
                      {filteredAbsentees.length === 0 ? (
                        <div className="kw-row"><span className="kw-row-main"><span>{absentees.length === 0 ? '全員出席しています' : '該当する欠席者はいません'}</span></span></div>
                      ) : filteredAbsentees.map(a => (
                        <div key={a.id} className="kw-row" style={{ minHeight: 56 }}>
                          <span className="kw-row-main">
                            <b style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.name}</b>
                          </span>
                          {isAdmin && (
                            <button
                              className="kw-btn is-white is-sm"
                              style={{ height: 36, padding: '0 14px', fontSize: 13 }}
                              onClick={() => handleCorrectAttendance(a.id, a.name, true)}
                              disabled={correctingId === a.id}
                            >
                              {correctingId === a.id ? '...' : '出席にする'}
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </section>
                  </div>

                  {/* 参加希望者（担当者ではないが参加希望のメンバー）と出力の設定 */}
                  <div className="kw-group">
                    <button className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => { hopefulListSearch.setQuery(''); setShowHopefulList(true); }}>
                      <UsersIcon style={{ width: 22, height: 22, flex: 'none' }} />
                      <span className="kw-row-main"><b>参加希望者一覧</b></span>
                      <span style={{ fontSize: 14, color: 'var(--kw-sub)' }}>{hopefuls.length}名</span>
                      <ChevronRight style={{ width: 18, height: 18, color: 'var(--kw-sub)', flex: 'none' }} />
                    </button>
                    {isAdmin && (
                      <button className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={openHopefulRegister}>
                        <UserPlus style={{ width: 22, height: 22, flex: 'none' }} />
                        <span className="kw-row-main"><b>参加希望者登録</b></span>
                        <ChevronRight style={{ width: 18, height: 18, color: 'var(--kw-sub)', flex: 'none' }} />
                      </button>
                    )}
                    <button className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => setShowCustomize(true)}>
                      <SlidersHorizontal style={{ width: 22, height: 22, flex: 'none' }} />
                      <span className="kw-row-main"><b>出力のカスタマイズ</b></span>
                      <ChevronRight style={{ width: 18, height: 18, color: 'var(--kw-sub)', flex: 'none' }} />
                    </button>
                  </div>
                </div>
              );
            })()}
            <button className="kw-btn is-primary" style={{ flex: 'none' }} onClick={handleExportExcel} disabled={exporting}>
              {exporting ? <Loader2 className="animate-spin" /> : <Download />}
              Excel出力
            </button>
          </div>
        </div>,
        document.body
      )}

      {/* Excel出力カスタマイズ */}
      {customizeModal.render && createPortal(
        <div className={`kw${customizeModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={() => customizeModal.requestClose()} />
          <div className="kw-sheet" style={{ maxHeight: '88vh', gap: 16, paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flex: 'none' }}>
              <h2>出力のカスタマイズ</h2>
              <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={() => customizeModal.requestClose()}><X /></button>
            </div>
            <div className="kw-scroll">
              <div className="kw-field">
                <div className="kw-label">メンバーの並び順</div>
                <div className="kw-group">
                  {[
                    { key: 'grade', label: '学年順' },
                    { key: 'academic', label: '学科順' },
                  ].map(opt => {
                    const checked = exportSort === opt.key;
                    return (
                      <button key={opt.key} type="button" role="radio" aria-checked={checked} className="kw-row" style={{ width: '100%', textAlign: 'left', minHeight: 52 }} onClick={() => setExportSort(opt.key as any)}>
                        <span className="kw-row-main"><b style={{ fontWeight: 500 }}>{opt.label}</b></span>
                        <span className={`kw-radio${checked ? ' is-on' : ''}`} />
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="kw-field">
                <div className="kw-label">シートの分け方</div>
                <div className="kw-group">
                  {[
                    { key: 'department', label: '部門ごと' },
                    { key: 'grade', label: '学年ごと' },
                    { key: 'academic', label: '学科ごと' },
                    { key: 'none', label: '分けない（全体のみ）' },
                  ].map(opt => {
                    const checked = exportGroupBy === opt.key;
                    return (
                      <button key={opt.key} type="button" role="radio" aria-checked={checked} className="kw-row" style={{ width: '100%', textAlign: 'left', minHeight: 52 }} onClick={() => setExportGroupBy(opt.key as any)}>
                        <span className="kw-row-main"><b style={{ fontWeight: 500 }}>{opt.label}</b></span>
                        <span className={`kw-radio${checked ? ' is-on' : ''}`} />
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="kw-group">
                <button type="button" role="switch" aria-checked={exportShowHopeful} className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => setExportShowHopeful(v => !v)}>
                  <span className="kw-row-main"><b>参加希望者を含める</b></span>
                  <span className={`kw-switch${exportShowHopeful ? ' is-on' : ''}`} />
                </button>
              </div>

              <div className="kw-field">
                <div className="kw-label">追加する列</div>
                <div className="kw-group">
                  {[
                    { key: 'grade', label: '学年' },
                    { key: 'faculty', label: '学部' },
                    { key: 'academic', label: '学科' },
                    { key: 'course', label: 'コース' },
                    { key: 'living', label: '生活状況' },
                  ].map(opt => {
                    const checked = (exportCols as any)[opt.key];
                    return (
                      <button key={opt.key} type="button" role="checkbox" aria-checked={!!checked} className="kw-row" style={{ width: '100%', textAlign: 'left', minHeight: 52 }} onClick={() => setExportCols(prev => ({ ...prev, [opt.key]: !checked }))}>
                        <span className="kw-row-main"><b style={{ fontWeight: 500 }}>{opt.label}</b></span>
                        <span className={`kw-check${checked ? ' is-on' : ''}`}>{checked && <Check />}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
            <div style={{ display: 'flex', gap: 10, flex: 'none' }}>
              <button className="kw-btn is-secondary" onClick={() => customizeModal.requestClose()}>閉じる</button>
              <button className="kw-btn is-primary" style={{ flex: 1 }} onClick={() => { customizeModal.requestClose(); handleExportExcel(); }} disabled={exporting}>
                <Download />この設定で出力
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* 参加希望者一覧 */}
      {hopefulListModal.render && createPortal(
        <div className={`kw${hopefulListModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={hopefulListModal.requestClose} />
          <div className="kw-sheet" style={{ maxHeight: '85vh', gap: 16, paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flex: 'none' }}>
              <h2>参加希望者 {hopefuls.length}名</h2>
              <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={hopefulListModal.requestClose}><X /></button>
            </div>
            {hopefuls.length > 0 && (
              <MemberSearchInput value={hopefulListSearch.query} onChange={hopefulListSearch.setQuery} style={{ flex: 'none', background: 'var(--kw-soft)' }} />
            )}
            <div className="kw-scroll">
              <div className="kw-group">
                {hopefuls.length === 0 ? (
                  <div className="kw-row"><span className="kw-row-main"><span>参加希望者はまだ登録されていません</span></span></div>
                ) : hopefuls.filter(hopefulListSearch.matches).length === 0 ? (
                  <div className="kw-row"><span className="kw-row-main"><span>該当するメンバーがいません</span></span></div>
                ) : hopefuls.filter(hopefulListSearch.matches).map(h => {
                  const dep = (deptMap.get(h.id) || []).join('・');
                  const sub = [h.grade ? `${h.grade}年` : '', dep].filter(Boolean).join(' / ');
                  return (
                    <div key={h.id} className="kw-row" style={{ minHeight: 56 }}>
                      <span className="kw-row-main">
                        <b style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{h.name}</b>
                        {sub && <span>{sub}</span>}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
            {isAdmin ? (
              <button className="kw-btn is-primary" style={{ flex: 'none' }} onClick={() => { setShowHopefulList(false); openHopefulRegister(); }}>
                <UserPlus />参加希望者を編集
              </button>
            ) : (
              <button className="kw-btn is-secondary" style={{ flex: 'none' }} onClick={hopefulListModal.requestClose}>閉じる</button>
            )}
          </div>
        </div>,
        document.body
      )}

      {/* 参加希望者登録（部門絞り込み + 名前検索） */}
      {hopefulRegisterModal.render && createPortal(
        <div className={`kw${hopefulRegisterModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={hopefulRegisterModal.requestClose} />
          <div className="kw-sheet" style={{ height: '88vh', gap: 16, paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flex: 'none' }}>
              <h2>参加希望者を登録</h2>
              <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={hopefulRegisterModal.requestClose}><X /></button>
            </div>

            {/* 検索 + 部門絞り込み */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12, flex: 'none' }}>
              <MemberSearchInput value={hopefulSearch} onChange={setHopefulSearch} placeholder="名前で検索" style={{ background: 'var(--kw-soft)' }} />
              {departments.length > 0 && (
                <div className="kw-chips">
                  <button type="button" className={`kw-chip${hopefulDeptFilter === 'all' ? ' is-on' : ''}`} onClick={() => setHopefulDeptFilter('all')}>すべて</button>
                  {departments.map(d => (
                    <button key={d} type="button" className={`kw-chip${hopefulDeptFilter === d ? ' is-on' : ''}`} onClick={() => setHopefulDeptFilter(d)}>{d}</button>
                  ))}
                </div>
              )}
            </div>

            {/* メンバー一覧（担当者を除く） */}
            <div className="kw-scroll" style={{ flex: 1 }}>
              {(() => {
                const participantIds = new Set(participants.map(p => p.id));
                const selectable = (organizationMembers || []).filter(m => {
                  if (participantIds.has(m.id)) return false; // 担当者は除外
                  if (hopefulDeptFilter !== 'all') {
                    const ud = deptMap.get(m.id) || [];
                    if (!ud.includes(hopefulDeptFilter)) return false;
                  }
                  if (!memberMatchesQuery(m, hopefulSearch, studentIds)) return false;
                  return true;
                });
                return (
                  <div className="kw-group kw-swap" key={hopefulDeptFilter}>
                    {selectable.length === 0 ? (
                      <div className="kw-row"><span className="kw-row-main"><span>該当するメンバーがいません</span></span></div>
                    ) : selectable.map(m => {
                      const checked = hopefulSelIds.includes(m.id);
                      const dep = (deptMap.get(m.id) || []).join('・');
                      return (
                        <button key={m.id} type="button" role="checkbox" aria-checked={checked} className="kw-row" style={{ width: '100%', textAlign: 'left', minHeight: 52 }} onClick={() => setHopefulSelIds(prev => checked ? prev.filter(id => id !== m.id) : [...prev, m.id])}>
                          <span className="kw-row-main">
                            <b style={{ fontWeight: 500 }}>{m.name}</b>
                            {dep && <span>{dep}</span>}
                          </span>
                          <span className={`kw-check${checked ? ' is-on' : ''}`}>{checked && <Check />}</span>
                        </button>
                      );
                    })}
                  </div>
                );
              })()}
            </div>

            <div style={{ display: 'flex', gap: 10, flex: 'none' }}>
              <button className="kw-btn is-secondary" onClick={hopefulRegisterModal.requestClose}>キャンセル</button>
              <button className="kw-btn is-primary" style={{ flex: 1 }} onClick={saveHopefuls} disabled={savingHopefuls}>
                {savingHopefuls && <Loader2 className="animate-spin" />}
                保存{hopefulSelIds.length > 0 ? `（${hopefulSelIds.length}名）` : ''}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </>
  );
}

function EventDetailModal({ event, organizationId, organizationName, organizationMembers, currentUserId, userRole, readOnly = false, onClose, onEdit, onDelete }: EventDetailModalProps) {
  // モーダル開閉アニメ（mountと同時に表示、requestCloseでアニメ後に親へonClose通知）
  const animModal = useAnimatedModal(true, onClose);
  const handleAnimatedClose = animModal.requestClose;

  // 参加者一覧の表示トグル: 「参加者を見る」ボタンで開閉
  const [showParticipants, setShowParticipants] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const supabase = createClient();
  const isPc = usePcLayout();

  // 共有イベントでなく、他団体のイベントでなく、作成者が自分かadminの場合は編集可能
  const canEdit = !readOnly && !event.isShared && !event.fromOrganizationId && (!event.createdBy || event.createdBy === currentUserId || userRole === 'admin' || userRole === 'attendance_manager');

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
  // 端末のカレンダーへ追加するときの内容
  const calendarInput = {
    id: event.id,
    title: event.title,
    date: event.date,
    endDate: event.endDate,
    startTime: event.startTime,
    endTime: event.endTime,
    location: event.location,
    description: event.description,
  };
  const kvRow = (label: string, value: React.ReactNode) => (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, fontSize: 15 }}>
      <span style={{ color: 'var(--kw-sub)', flex: 'none' }}>{label}</span>
      <b style={{ fontWeight: 600, textAlign: 'right', minWidth: 0, overflowWrap: 'anywhere' }}>{value}</b>
    </div>
  );
  // 日時の行。複数日の予定は「開始」「終了」に日付と時刻を並べる
  const multiDay = isMultiDay(event);
  const whenRows = multiDay ? (
    <>
      {kvRow('開始', `${formatEventDate(event.date)} ${event.startTime}`)}
      {kvRow('終了', `${formatEventDate(lastDayOf(event))} ${event.endTime}`)}
    </>
  ) : (
    <>
      {kvRow('日付', formatEventDate(event.date))}
      {kvRow('時間', `${event.startTime} 〜 ${event.endTime}`)}
    </>
  );
  // 参加者が団体メンバー全員と一致する場合は「全員」と表示
  const orgIds = new Set((organizationMembers || []).map(m => m.id));
  const partIds = new Set((event.participants || []).map(p => p.id));
  const isEveryone = orgIds.size > 0 && partIds.size >= orgIds.size && [...orgIds].every(id => partIds.has(id));
  // PC: 窓ではなく1画面を使う。左に予定の項目と出席、右に紐付いた議事録の本文
  if (isPc) {
    const hasParticipants = !!event.participants && event.participants.length > 0;
    const ownEvent = !event.isShared && !event.fromOrganizationId;
    return (
      <div className={`kw pc-pane pc-evpage${animModal.closing ? ' is-closing' : ''}`}>
        <button type="button" className="pc-acc-back" style={{ margin: 0 }} onClick={handleAnimatedClose}><ChevronLeft />スケジュール</button>
        <header className="pc-evpage-head">
          <span className={`${event.color}`} style={{ width: 6, alignSelf: 'stretch', minHeight: 40, borderRadius: 3, flex: 'none' }} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <h1 className="kw-ellip">{event.title}</h1>
            <p className="kw-sub kw-ellip">
              {multiDay ? eventTimeText(event) : `${formatEventDate(event.date)} ${event.startTime}〜${event.endTime}`}{event.location ? ` ・ ${event.location}` : ''}
              {event.isShared ? ` ・ ${event.sharedFrom}から共有` : ''}{event.fromOrganizationName ? ` ・ ${event.fromOrganizationName}のイベント` : ''}
            </p>
          </div>
          <AddToCalendarButton event={calendarInput} pc />
          {canEdit && (
            <>
              <button type="button" className="kw-btn is-danger" onClick={handleDelete} disabled={deleting}><Trash2 />削除</button>
              <button type="button" className="kw-btn is-primary" onClick={onEdit}><Pencil />編集</button>
            </>
          )}
        </header>
        <div className={`pc-evpage-cols${ownEvent ? '' : ' is-single'}`}>
          <aside className="pc-accws-pane pc-evpage-side">
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {whenRows}
              {event.location && kvRow('場所', event.location)}
              {event.participatingOrganizations && kvRow('参加団体', event.participatingOrganizations)}
              {event.createdByName && kvRow('作成者', event.createdByName)}
            </div>
            {event.description && (
              <section className="kw-sec">
                <div className="kw-label">説明</div>
                <p style={{ fontSize: 15, lineHeight: 1.8, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{event.description}</p>
              </section>
            )}
            {hasParticipants && (
              <section className="kw-sec">
                <div className="kw-sec-h">
                  <h2 style={{ fontSize: 17 }}>参加者 {isEveryone ? '全員' : `${event.participants.length}名`}</h2>
                  {!isEveryone && (
                    <button type="button" className="kw-more" onClick={() => setShowParticipants(v => !v)}>
                      {showParticipants ? '参加者を隠す' : '参加者を見る'}
                      <ChevronRight className="kw-chev" style={showParticipants ? { transform: 'rotate(90deg)' } : undefined} />
                    </button>
                  )}
                </div>
                {!isEveryone && showParticipants && (
                  <div className="kw-chips kw-swap">
                    {event.participants.map(participant => (
                      <span key={participant.id} className={`kw-pill${participant.id === currentUserId ? ' is-info' : ''}`}>
                        {participant.name}{participant.id === currentUserId && ' (自分)'}
                      </span>
                    ))}
                  </div>
                )}
              </section>
            )}
            {hasParticipants && (
              <AttendanceStatusSection
                eventId={event.id}
                organizationId={organizationId}
                organizationName={organizationName}
                organizationMembers={organizationMembers}
                participants={event.participants}
                eventTitle={event.title}
                eventDate={event.date}
                eventEndDate={event.endDate}
                eventStartTime={event.startTime}
                eventEndTime={event.endTime}
                userRole={readOnly || event.isShared || event.fromOrganizationId ? 'member' : userRole}
              />
            )}
          </aside>
          {ownEvent && <LinkedMinutesSection eventId={event.id} organizationId={organizationId} readOnly={readOnly} pane />}
        </div>
      </div>
    );
  }
  return (
    <div className={`kw${animModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'transparent' }}>
      <button className="kw-scrim" aria-label="閉じる" onClick={handleAnimatedClose} />
      <div className={`kw-sheet${event.participants && event.participants.length > 0 ? ' is-wide' : ''}`} style={{ maxHeight: '90vh', gap: 16, paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
        <span className="kw-grab" />
        {/* 見出し（固定） */}
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
          <span className={`${event.color}`} style={{ width: 6, alignSelf: 'stretch', minHeight: 28, borderRadius: 3, flex: 'none' }} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <h2 style={{ overflowWrap: 'anywhere' }}>{event.title}</h2>
            {event.isShared && <span className="kw-sub">{event.sharedFrom}から共有</span>}
            {event.fromOrganizationName && <span className="kw-sub">{event.fromOrganizationName}のイベント</span>}
          </div>
          <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={handleAnimatedClose}><X /></button>
        </div>

        <div className="kw-scroll">
          <div className="kw-cols">
          <div>
          <div className="kw-card" style={{ background: 'var(--kw-soft)', gap: 12 }}>
            {whenRows}
            {event.location && kvRow('場所', event.location)}
            {event.participatingOrganizations && kvRow('参加団体', event.participatingOrganizations)}
            {event.createdByName && kvRow('作成者', event.createdByName)}
          </div>

          {/* 説明 */}
          {event.description && (
            <p style={{ fontSize: 15, lineHeight: 1.8, whiteSpace: 'pre-wrap', padding: '0 4px' }}>{event.description}</p>
          )}

          {/* カレンダーに追加: いちばん下(関連議事録 order:1 のさらに下) */}
          <div style={{ order: 2, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <AddToCalendarButton event={calendarInput} />
            <ShareEventButton event={calendarInput} />
          </div>

          {/* 関連議事録セクション（他団体イベントは表示しない） */}
          {!event.isShared && !event.fromOrganizationId && (
            <div className="kw-cols-last">
            <LinkedMinutesSection
              eventId={event.id}
              organizationId={organizationId}
              readOnly={readOnly}
            />
            </div>
          )}
          </div>
          {event.participants && event.participants.length > 0 && (
          <div>
          {/* 参加者 */}
          {event.participants && event.participants.length > 0 && (
            <section className="kw-sec">
              <div className="kw-sec-h">
                <h2 style={{ fontSize: 17 }}>参加者 {isEveryone ? '全員' : `${event.participants.length}名`}</h2>
                {!isEveryone && (
                  <button type="button" className="kw-more" onClick={() => setShowParticipants(v => !v)}>
                    {showParticipants ? '参加者を隠す' : '参加者を見る'}
                    <ChevronRight className="kw-chev" style={showParticipants ? { transform: 'rotate(90deg)' } : undefined} />
                  </button>
                )}
              </div>
              {!isEveryone && showParticipants && (
                <div className="kw-chips kw-swap">
                  {event.participants.map(participant => (
                    <span key={participant.id} className={`kw-pill${participant.id === currentUserId ? ' is-info' : ''}`}>
                      {participant.name}{participant.id === currentUserId && ' (自分)'}
                    </span>
                  ))}
                </div>
              )}
            </section>
          )}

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
              eventEndDate={event.endDate}
              eventStartTime={event.startTime}
              eventEndTime={event.endTime}
              // 共有・他団体のイベントは閲覧のみ（出席の修正・参加希望者の登録はイベントの団体の画面から行う。
              // サーバーもイベントの団体での役割で判定する）
              userRole={readOnly || event.isShared || event.fromOrganizationId ? 'member' : userRole}
            />
          )}

          </div>
          )}
          </div>
        </div>

        {/* フッター（固定）: iOSでスクロール領域内だと最下部まで届かないため、ボタンはスクロールの外に置く */}
        <div style={{ display: 'flex', gap: 10, flex: 'none' }}>
          {canEdit ? (
            <>
              <button className="kw-btn is-danger" onClick={handleDelete} disabled={deleting}>
                <Trash2 />削除
              </button>
              <button className="kw-btn is-primary" style={{ flex: 1 }} onClick={onEdit}>
                <Pencil />編集
              </button>
            </>
          ) : (
            <button className="kw-btn is-secondary" style={{ flex: 1 }} onClick={handleAnimatedClose}>閉じる</button>
          )}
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
    /** 終了日 (YYYY-MM-DD)。単日の予定は空 */
    endDate?: string;
    startTime: string;
    endTime: string;
    location: string;
    description: string;
    color: string;
    participantIds: string[];
    sharedOrganizationIds: string[];
    participatingOrganizations?: string;
    participantsOnly?: boolean;
    lineGroupAttend?: boolean;
    lineGroupIds?: string[];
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
  // 終了日。単日の予定は開始日と同じ
  const [eventEndDate, setEventEndDate] = useState<Date>(event ? lastDayOf(event) : (date || new Date()));
  const spanDays = daysBetween(eventDate, eventEndDate);
  const multiDay = spanDays > 0;
  // 開始日を動かしたら、予定の長さ(日数)はそのままで終了日もずらす
  const changeStartDate = (d: Date) => {
    setEventEndDate(addDays(d, Math.max(0, spanDays)));
    setEventDate(d);
  };
  const [startTime, setStartTime] = useState(event?.startTime || '09:00');
  const [endTime, setEndTime] = useState(event?.endTime || '10:00');
  const [timeTab, setTimeTab] = useState<TimeTab | null>(null);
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
  // 予定の開始時に団体のLINEグループへ出席ボタンを送る（デフォルトOFF）。結び付けたグループがある団体だけ出す
  const [lineGroupAttend, setLineGroupAttend] = useState<boolean>(event?.line_group_attend ?? false);
  const lineGroups = useLineGroups(organizationId);
  // 送るグループ。null はまだ選んでいない (結び付けたすべてのグループ)
  const [lineGroupPick, setLineGroupPick] = useState<string[] | null>(event?.line_group_ids?.length ? event.line_group_ids : null);
  const lineGroupIds = lineGroupPick ?? lineGroups.map((g) => g.id);
  const toggleLineGroup = (id: string) => {
    const next = lineGroupIds.includes(id) ? lineGroupIds.filter((x) => x !== id) : [...lineGroupIds, id];
    setLineGroupPick(next);
    if (next.length === 0) setLineGroupAttend(false);
  };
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

  // 単日の予定で 終了 < 開始 は翌日終了として扱う（ブロックはせず注記のみ）。開始 = 終了は保存不可
  // (複数日の予定は終了日の時刻なので、同じ時刻でもよい)
  const endsNextDay = !multiDay && !!startTime && !!endTime && endTime < startTime;
  const sameStartEnd = !multiDay && !!startTime && startTime === endTime;
  const endBeforeStart = spanDays < 0;
  const tooLong = spanDays > EVENT_MAX_SPAN_DAYS;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    if (sameStartEnd || endBeforeStart || tooLong) return;

    setSaving(true);
    await onSave({
      title,
      date: formatDateToString(eventDate),
      endDate: multiDay ? formatDateToString(eventEndDate) : '',
      startTime,
      endTime,
      location,
      description,
      color,
      participantIds: selectedParticipants,
      sharedOrganizationIds: sharedWith,
      participatingOrganizations,
      participantsOnly,
      lineGroupAttend,
      // 選んだグループのうち、今も結び付いているものだけ
      lineGroupIds: lineGroupAttend ? lineGroupIds.filter((id) => !lineGroups.length || lineGroups.some((g) => g.id === id)) : [],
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
  const filteredMembers = organizationMembers.filter(filterMember);
  const filteredIds = filteredMembers.map(m => m.id);
  const isAllSelected = filteredIds.length > 0 && filteredIds.every(id => selectedParticipants.includes(id));
  return (
    <div className={`kw${animModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'transparent' }}>
      <button className="kw-scrim" aria-label="閉じる" onClick={handleAnimatedClose} />
      <form
        onSubmit={handleSubmit}
        className="kw-sheet is-wide"
        style={{ maxHeight: '92vh', gap: 16, paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}
      >
        <span className="kw-grab" />
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flex: 'none' }}>
          <h2>{event ? 'イベント編集' : '新規イベント作成'}</h2>
          <button type="button" className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={handleAnimatedClose}><X /></button>
        </div>

        <div className="kw-scroll">
          <div className="kw-cols is-even">
          <div>
          {/* イベント名 */}
          <input
            type="text"
            className="kw-input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="イベント名"
            aria-label="イベント名"
            required
          />

          {/* 日付と時間 */}
          <div className="kw-form">
            <div className="kw-form-row">
              <label>開始日</label>
              <input type="date" aria-label="開始日" value={formatDateToString(eventDate)} onChange={(e) => { if (e.target.value) changeStartDate(parseDateString(e.target.value)); }} required />
            </div>
            <div className="kw-form-row">
              <label>終了日</label>
              <input type="date" aria-label="終了日" value={formatDateToString(eventEndDate)} min={formatDateToString(eventDate)} max={formatDateToString(addDays(eventDate, EVENT_MAX_SPAN_DAYS))} onChange={(e) => { if (e.target.value) setEventEndDate(parseDateString(e.target.value)); }} required />
            </div>
            <div className="kw-form-row">
              <label>開始時刻</label>
              <button type="button" className="kw-time-field kw-num" aria-label={`開始時刻 ${showTime(startTime)}`} aria-haspopup="dialog" onClick={() => setTimeTab('start')} style={TIME_ROW_BTN}>{showTime(startTime)}</button>
            </div>
            <div className="kw-form-row">
              <label>終了時刻{endsNextDay && '（翌日）'}</label>
              <button type="button" className="kw-time-field kw-num" aria-label={`終了時刻 ${showTime(endTime)}`} aria-haspopup="dialog" onClick={() => setTimeTab('end')} style={TIME_ROW_BTN}>{showTime(endTime)}</button>
            </div>
          </div>
          <TimePickerSheet open={timeTab !== null} onClose={() => setTimeTab(null)} range start={startTime} end={endTime} initialTab={timeTab || 'start'}
            startLabel="開始" endLabel="終了" endOnLaterDay={multiDay} onDone={(s, e) => { setStartTime(s); setEndTime(e); }} />
          {sameStartEnd && (
            <p style={{ fontSize: 13, color: 'var(--kw-ng)', padding: '0 4px', marginTop: -12 }}>開始時刻と終了時刻が同じです。終了時刻を変更してください。</p>
          )}
          {endBeforeStart && (
            <p style={{ fontSize: 13, color: 'var(--kw-ng)', padding: '0 4px', marginTop: -12 }}>終了日が開始日より前です。</p>
          )}
          {tooLong && (
            <p style={{ fontSize: 13, color: 'var(--kw-ng)', padding: '0 4px', marginTop: -12 }}>予定の期間は{EVENT_MAX_SPAN_DAYS}日までです。</p>
          )}

          {/* 場所 */}
          <input type="text" className="kw-input" value={location} onChange={(e) => setLocation(e.target.value)} placeholder="場所" aria-label="場所" />

          {/* 説明 */}
          <textarea className="kw-input is-area" value={description} onChange={(e) => setDescription(e.target.value)} rows={3} placeholder="説明" aria-label="説明" />

          {/* カラー選択 */}
          <div className="kw-field">
            <div className="kw-label">カラー</div>
            <div className="kw-swatches" style={{ gridTemplateColumns: 'repeat(6, minmax(0, 1fr))' }}>
              {colorOptions.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => setColor(option.value)}
                  className={`kw-swatch${color === option.value ? ' is-on' : ''}`}
                  aria-label={option.label}
                  aria-pressed={color === option.value}
                >
                  <span className={option.value}>{color === option.value && <Check />}</span>
                </button>
              ))}
            </div>
          </div>

          </div>
          <div>
          {/* 参加者選択 */}
          <section className="kw-sec">
            <div className="kw-sec-h">
              <h2 style={{ fontSize: 17 }}>参加者{selectedParticipants.length > 0 ? ` ${selectedParticipants.length}名` : ''}</h2>
              <button
                type="button"
                className="kw-btn is-text"
                style={{ margin: '-8px -4px -8px 0' }}
                onClick={() => {
                  // フィルタ済みメンバーに対して全選択/全解除
                  if (isAllSelected) {
                    // フィルタ済みのみ解除
                    setSelectedParticipants(prev => prev.filter(id => !filteredIds.includes(id)));
                  } else {
                    // フィルタ済みを追加（既存選択は維持）
                    setSelectedParticipants(prev => Array.from(new Set([...prev, ...filteredIds])));
                  }
                }}
              >
                {isAllSelected ? '全解除' : '全員選択'}
              </button>
            </div>
            <FilterBar />
            <div className="kw-group" style={{ maxHeight: 264, overflowY: 'auto' }}>
              {filteredMembers.map((member) => {
                const on = selectedParticipants.includes(member.id);
                return (
                  <button key={member.id} type="button" className="kw-row" style={{ width: '100%', textAlign: 'left', minHeight: 52 }} aria-pressed={on} onClick={() => toggleParticipant(member.id)}>
                    <span className="kw-row-main"><b style={{ fontWeight: 500 }}>{member.name}</b></span>
                    <span className={`kw-check${on ? ' is-on' : ''}`}>{on && <Check />}</span>
                  </button>
                );
              })}
              {filteredMembers.length === 0 && (
                <div className="kw-row"><span className="kw-row-main"><span>該当するメンバーがいません</span></span></div>
              )}
            </div>
          </section>

          <div className="kw-form">
            {/* 限定公開（参加者にのみ表示）。新規・編集どちらでも表示。デフォルトOFF */}
            <div className="kw-form-row">
              <label style={{ width: 'auto', flex: 1 }}>参加者にのみ表示</label>
              <button type="button" className={`kw-switch${participantsOnly ? ' is-on' : ''}`} aria-label="参加者にのみ表示" aria-pressed={participantsOnly} onClick={() => setParticipantsOnly(!participantsOnly)} />
            </div>
            {(lineGroups.length > 0 || lineGroupAttend) && (
              <div className="kw-form-row">
                <label style={{ width: 'auto', flex: 1 }}>LINEグループに出席ボタンを送る</label>
                <button
                  type="button" className={`kw-switch${lineGroupAttend ? ' is-on' : ''}`} aria-label="LINEグループに出席ボタンを送る" aria-pressed={lineGroupAttend}
                  onClick={() => {
                    // オンにしたとき、選んだグループが無ければすべてを選び直す
                    if (!lineGroupAttend && lineGroupIds.length === 0) setLineGroupPick(null);
                    setLineGroupAttend(!lineGroupAttend);
                  }}
                />
              </div>
            )}
            {/* 送るグループを選ぶ (予定が始まったら選んだグループに出席ボタンが届く) */}
            {lineGroupAttend && lineGroups.map((g) => {
              const on = lineGroupIds.includes(g.id);
              return (
                <button key={g.id} type="button" className="kw-form-row" style={{ width: '100%', textAlign: 'left', paddingLeft: 34, minHeight: 50, background: 'transparent', border: 0, color: 'inherit' }} aria-pressed={on} onClick={() => toggleLineGroup(g.id)}>
                  <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 15 }}>{g.name}</span>
                  <span className={`kw-check${on ? ' is-on' : ''}`}>{on && <Check />}</span>
                </button>
              );
            })}
            {/* プッシュ通知の送信設定（新規作成時のみ） */}
            {!event && (
              <div className="kw-form-row">
                <label style={{ width: 'auto', flex: 1 }}>参加者へプッシュ通知を送信</label>
                <button type="button" className={`kw-switch${sendNotification ? ' is-on' : ''}`} aria-label="参加者へプッシュ通知を送信" aria-pressed={sendNotification} onClick={() => setSendNotification(!sendNotification)} />
              </div>
            )}
          </div>

          {/* 参加団体（複数は読点で区切る） */}
          <input
            type="text"
            className="kw-input"
            value={participatingOrganizations}
            onChange={(e) => setParticipatingOrganizations(e.target.value)}
            placeholder="参加団体（複数は「、」で区切る）"
            aria-label="参加団体"
          />
          </div>
          </div>
        </div>

        {/* ボタン（スクロールの外に固定） */}
        <div style={{ display: 'flex', gap: 10, flex: 'none' }}>
          <button type="button" className="kw-btn is-secondary" onClick={handleAnimatedClose}>キャンセル</button>
          <button type="submit" className="kw-btn is-primary" style={{ flex: 1 }} disabled={saving}>
            {saving ? <Loader2 className="animate-spin" /> : (event ? '更新' : '作成')}
          </button>
        </div>
      </form>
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

// 議事録の本文の欄(議事録の画面のPC版と同じ見出しと順番)
const MINUTE_BODY_SECTIONS: [string, string][] = [
  ['今日の内容', 'today_content'],
  ['完了した仕事', 'completed_work'],
  ['進行中の仕事', 'in_progress_work'],
  ['次回やること', 'next_actions'],
  ['周知事項', 'announcements'],
  ['質問・アイデア・やりたいこと', 'questions_ideas'],
  ['自由記述', 'free_text'],
];

function LinkedMinutesSection({ eventId, organizationId, readOnly = false, pane = false }: {
  eventId: string;
  organizationId: string;
  readOnly?: boolean;
  /** PCのイベント詳細の右側。紐付いた議事録の本文をその場で読める形で出す */
  pane?: boolean;
}) {
  const supabase = createClient();
  const linkedApiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/events/${organizationId}/${eventId}/linked-minutes`;

  const [linked, setLinked] = useState<LinkedMinute[]>([]);
  const [loadingLinked, setLoadingLinked] = useState(true);
  const [showPicker, setShowPicker] = useState(false);
  const pickerModal = useAnimatedModal(showPicker, () => setShowPicker(false));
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

  // PCの右側: 紐付いた議事録の本文を取り、選んだ1件を出す
  const [bodies, setBodies] = useState<Record<string, Record<string, any>>>({});
  const [bodyError, setBodyError] = useState(false);
  const [paneId, setPaneId] = useState<string | null>(null);
  const linkedKey = linked.map(m => m.minuteId).join(',');
  useEffect(() => {
    if (!pane || !linkedKey) return;
    let cancelled = false;
    setBodyError(false);
    (async () => {
      const { data, error } = await supabase.from('meeting_minutes').select('*').in('id', linkedKey.split(','));
      if (cancelled) return;
      if (error) { setBodyError(true); return; }
      setBodies(Object.fromEntries((data || []).map((row: any) => [row.id, row])));
    })();
    return () => { cancelled = true; };
  }, [pane, linkedKey]);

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

  const pickerNode = (
    <>
      {/* 議事録選択ピッカー */}
      {pickerModal.render && createPortal(
        <div className={`kw${pickerModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 60, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={pickerModal.requestClose} />
          <div className="kw-sheet" style={{ height: '82vh', gap: 16, paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flex: 'none' }}>
              <h2>議事録を選択</h2>
              <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={pickerModal.requestClose}><X /></button>
            </div>
            {/* 検索 */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12, flex: 'none' }}>
              <label className="kw-search" style={{ background: 'var(--kw-soft)' }}>
                <Search />
                <input
                  type="text"
                  value={pickerSearch}
                  onChange={e => setPickerSearch(e.target.value)}
                  placeholder="タイトルで検索"
                  aria-label="タイトルで検索"
                  style={{ flex: 1, minWidth: 0, background: 'transparent', border: 0, outline: 'none', fontSize: 16, color: 'var(--kw-text)' }}
                />
              </label>
              {/* カテゴリボタン */}
              {allDepts.length > 0 && (
                <div className="kw-chips">
                  <button type="button" className={`kw-chip${pickerDept === '' ? ' is-on' : ''}`} onClick={() => setPickerDept('')}>すべて</button>
                  {allDepts.map(d => (
                    <button key={d} type="button" className={`kw-chip${pickerDept === d ? ' is-on' : ''}`} onClick={() => setPickerDept(d === pickerDept ? '' : d)}>{d}</button>
                  ))}
                </div>
              )}
            </div>
            {/* 一覧 */}
            <div className="kw-scroll" style={{ flex: 1 }}>
              {loadingPicker ? (
                <div style={{ display: 'grid', placeItems: 'center', padding: '32px 0', color: 'var(--kw-sub)' }}>
                  <Loader2 className="animate-spin" style={{ width: 22, height: 22 }} />
                </div>
              ) : (
                <div className="kw-group kw-swap" key={pickerDept}>
                  {filteredMinutes.length === 0 ? (
                    <div className="kw-row"><span className="kw-row-main"><span>{pickerSearch ? '一致する議事録がありません' : '議事録がまだありません'}</span></span></div>
                  ) : filteredMinutes.map(m => {
                    const alreadyLinked = linkedIds.has(m.id);
                    const isLinking = linkingId === m.id;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        className="kw-row"
                        style={{ width: '100%', textAlign: 'left', opacity: alreadyLinked ? 0.5 : 1 }}
                        disabled={alreadyLinked || isLinking}
                        onClick={() => handleLink(m.id)}
                      >
                        {m.is_external
                          ? <ExternalLink style={{ width: 20, height: 20, flex: 'none', color: 'var(--kw-sub)' }} />
                          : <FileText style={{ width: 20, height: 20, flex: 'none', color: 'var(--kw-sub)' }} />
                        }
                        <span className="kw-row-main">
                          <b style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m.title}</b>
                          <span>{formatDate(m.meeting_date)}　{m.department}</span>
                        </span>
                        {alreadyLinked ? (
                          <span className="kw-pill">登録済み</span>
                        ) : isLinking ? (
                          <Loader2 className="animate-spin" style={{ width: 18, height: 18, flex: 'none', color: 'var(--kw-p)' }} />
                        ) : (
                          <Plus style={{ width: 20, height: 20, flex: 'none', color: 'var(--kw-p)' }} />
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>,
        document.body
      )}
    </>
  );
  if (pane) {
    const current = linked.find(m => m.minuteId === paneId) || linked[0] || null;
    const body = current ? bodies[current.minuteId] : null;
    const shown = body && !current!.is_external ? MINUTE_BODY_SECTIONS.filter(([, key]) => typeof body[key] === 'string' && body[key].trim()) : [];
    const isOpenable = !!current && !!(current.pdf_url || current.pdf_path || current.external_url);
    return (
      <section className="pc-accws-pane pc-evpage-min">
        <div className="pc-evpage-tabs">
          <h2>議事録</h2>
          <div className="kw-chips" style={{ flex: 1, minWidth: 0 }}>
            {linked.length > 1 && linked.map(m => (
              <button key={m.linkId} type="button" className={`kw-chip${current?.minuteId === m.minuteId ? ' is-on' : ''}`} aria-pressed={current?.minuteId === m.minuteId} onClick={() => setPaneId(m.minuteId)}>
                <span className="kw-ellip" style={{ maxWidth: 220 }}>{m.title}</span>
              </button>
            ))}
          </div>
          {!readOnly && <button type="button" className="kw-btn is-text" onClick={handleOpenPicker}><Plus />議事録を紐付ける</button>}
        </div>
        {loadingLinked ? (
          <div style={{ display: 'grid', placeItems: 'center', padding: 40 }}><Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} /></div>
        ) : !current ? (
          <div className="pc-evpage-empty">
            <span>紐付けられた議事録はありません</span>
            {!readOnly && <button type="button" className="kw-btn is-tonal is-sm" onClick={handleOpenPicker}><Plus />議事録を紐付ける</button>}
          </div>
        ) : (
          <div className="pc-evpage-body" key={current.minuteId}>
            <div className="pc-evpage-mh">
              <h3>{current.title}</h3>
              {isOpenable && (
                <button type="button" className="kw-btn is-secondary is-sm" disabled={openingId === current.minuteId} onClick={() => handleOpen(current)}>
                  {openingId === current.minuteId ? <Loader2 className="animate-spin" /> : <ExternalLink />}{current.is_external ? 'ファイルを開く' : 'PDFを開く'}
                </button>
              )}
              {!readOnly && (
                <button type="button" className="kw-btn is-text is-sub" disabled={unlinkingId === current.minuteId} onClick={() => handleUnlink(current.minuteId)}>紐付けを外す</button>
              )}
            </div>
            <p className="kw-sub kw-num" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {current.department && <span className="kw-pill is-info">{current.department}</span>}
              <span>{formatDate(current.meeting_date)}{body?.location ? ` ・ ${body.location}` : ''}{body?.created_by_name ? ` ・ 作成者: ${body.created_by_name}` : ''}</span>
            </p>
            {bodyError ? (
              <p className="kw-sub" role="alert">議事録の本文を取得できませんでした</p>
            ) : !body ? (
              <div style={{ display: 'grid', placeItems: 'center', padding: 32 }}><Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} /></div>
            ) : (
              <>
                {shown.map(([label, key]) => (
                  <section key={key} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <h4>{label}</h4>
                    <p style={{ fontSize: 16, lineHeight: 1.8, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{body[key]}</p>
                  </section>
                ))}
                {current.is_external && <span className="kw-sub">外部ファイルとして登録された議事録です。「ファイルを開く」で見られます</span>}
                {!current.is_external && shown.length === 0 && <span className="kw-sub">本文の記入はありません{isOpenable ? '。「PDFを開く」で見られます' : ''}</span>}
                {!current.is_external && !!body.image_paths?.length && <span className="kw-sub">写真 {body.image_paths.length}枚はPDFで見られます</span>}
              </>
            )}
          </div>
        )}
        {pickerNode}
      </section>
    );
  }
  return (
    <section className="kw-sec">
      <div className="kw-sec-h">
        <h2 style={{ fontSize: 17 }}>関連議事録{linked.length > 0 ? ` ${linked.length}` : ''}</h2>
        {!readOnly && (
          <button className="kw-btn is-text" style={{ margin: '-8px -4px -8px 0' }} onClick={handleOpenPicker}>
            <Plus />議事録を紐付ける
          </button>
        )}
      </div>

      {/* 紐付け済みリスト */}
      {loadingLinked ? (
        <div style={{ display: 'grid', placeItems: 'center', padding: 12 }}>
          <Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} />
        </div>
      ) : (
        <div className="kw-group" style={{ background: 'var(--kw-soft)' }}>
          {linked.length === 0 && (
            <div className="kw-row"><span className="kw-row-main"><span>紐付けられた議事録はありません</span></span></div>
          )}
          {linked.map(m => {
            const isOpenable = !!(m.pdf_url || m.pdf_path || m.external_url);
            const isOpening = openingId === m.minuteId;
            const isUnlinking = unlinkingId === m.minuteId;
            return (
              <div key={m.linkId} className="kw-row">
                <button
                  className="kw-row-main"
                  style={{ textAlign: 'left', flexDirection: 'row', alignItems: 'center', gap: 12 }}
                  onClick={() => isOpenable && !isOpening && handleOpen(m)}
                >
                  <span className="kw-ic" style={{ background: 'var(--kw-surface)' }}>{m.is_external ? <ExternalLink /> : <FileText />}</span>
                  <span className="kw-row-main">
                    <b className="kw-ellip">{m.title}</b>
                    <span>{formatDate(m.meeting_date)}　{m.department}</span>
                  </span>
                </button>
                {isOpening && <Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} />}
                {!readOnly && (
                  <button className="kw-icon-btn is-bare" aria-label="紐付けを解除" onClick={() => handleUnlink(m.minuteId)} disabled={isUnlinking} style={{ color: '#8A909C', marginRight: -10 }}>
                    {isUnlinking ? <Loader2 className="animate-spin" /> : <X />}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {pickerNode}
    </section>
  );
}
