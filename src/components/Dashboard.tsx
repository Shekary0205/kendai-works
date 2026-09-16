import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { Calendar, Newspaper, Users, Settings, LogOut, ArrowLeft, Plus, Folder, BookOpen, Megaphone, X, Check, Trash2, Clock, Loader2, Package, ClipboardList, Building2, Wallet, Home, Menu, FileText, RefreshCw, HardDrive, Mail, ShieldCheck, Eye, SmilePlus } from 'lucide-react';
import { ConfirmDialog } from './ConfirmDialog';
import { SharedCalendar } from './SharedCalendar';
import { Settings as SettingsComponent } from './Settings';
import { MemberManagement } from './MemberManagement';
import { Board } from './Board';
import { Notifications, NotificationBadge, type Notification } from './Notifications';
import { ProjectManagement } from './ProjectManagement';
import { ManualManagement } from './ManualManagement';
import { ScheduleAdjustment } from './ScheduleAdjustment';
import { EquipmentManagement } from './EquipmentManagement';
import { Survey } from './Survey';
import { getSurveySummary } from './survey/api';
import { AccountingManagement } from './AccountingManagement';
import { AttendanceSection } from './AttendanceSection';
import { MeetingMinutes } from './MeetingMinutes';
import { DepartmentMembers } from './DepartmentMembers';
import { GoogleDriveSettings } from './GoogleDriveSettings';
import { GmailSettings } from './GmailSettings';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { useIOSPWA } from '../hooks/useIOSPWA';
import { usePullToRefresh } from '../hooks/usePullToRefresh';
import {
  prefetchDashboardData,
  prefetchCrossOrgMembers,
  fetchSWR,
  endpoints,
  getCached,
} from '../utils/dataCache';
import { useDashboardRealtime } from '../hooks/useDashboardRealtime';
import { useBackButtonClose } from '../hooks/useBackButtonClose';

interface Organization {
  id: string;
  name: string;
  role?: 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager';
}

interface DashboardProps {
  organizationName: string;
  organizationId: string;
  userName: string;
  userId: string;
  onBackToOrganizationSelector: () => void;
  onLogout: () => void;
  onPasswordReset: () => void;
  onOrganizationJoined?: (org: Organization) => void;
  pendingNotificationLink?: string | null;
  onClearPendingNotificationLink?: () => void;
}

// 全体通知の絵文字リアクション（記名）。
// 増減する場合は Edge (make-server-04680042/index.ts) の ANNOUNCEMENT_REACTION_EMOJIS も必ず合わせる。
const ANNOUNCEMENT_REACTION_EMOJIS = ['👍', '❤️', '😆', '😮', '🎉', '🙏'];

type TabType = 'home' | 'board' | 'calendar' | 'projects' | 'more';
type MoreSubView = null | 'accounting' | 'survey' | 'equipment' | 'manual' | 'members' | 'settings' | 'adminSettings' | 'drive' | 'gmail' | 'schedule';

export function Dashboard({
  organizationName,
  organizationId,
  userName,
  userId,
  onBackToOrganizationSelector,
  onLogout,
  onPasswordReset,
  onOrganizationJoined,
  pendingNotificationLink,
  onClearPendingNotificationLink
}: DashboardProps) {
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
  // タスクナビゲーション用のstate
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [showTasksOnCalendar, setShowTasksOnCalendar] = useState(false);
  // プッシュ通知からのチャットナビゲーション用
  const [boardInitialPostId, setBoardInitialPostId] = useState<string | null>(null);
  // チャット会話中（相手選択済み）かどうか
  const [inBoardDetail, setInBoardDetail] = useState(false);
  const [inCalendarModal, setInCalendarModal] = useState(false); // スケジュール系モーダル表示中
  const [inProjectModal, setInProjectModal] = useState(false); // プロジェクト系モーダル表示中
  const [inEquipmentModal, setInEquipmentModal] = useState(false); // 備品管理系モーダル表示中
  const [inManualModal, setInManualModal] = useState(false); // マニュアル系モーダル表示中
  const [inMembersDetailView, setInMembersDetailView] = useState(false); // メンバー管理の詳細画面表示中
  const [inSettingsModal, setInSettingsModal] = useState(false); // 設定画面内のモーダル (時間割など) 表示中
  const [showMeetingMinutes, setShowMeetingMinutes] = useState(false); // 議事録機能表示中
  const [inMeetingMinutesModal, setInMeetingMinutesModal] = useState(false); // 議事録系モーダル表示中
  const [showDeptMembers, setShowDeptMembers] = useState(false); // 部門別メンバー一覧
  const [inDeptMembersSubView, setInDeptMembersSubView] = useState(false); // 部門メンバー機能のサブビュー表示中
  // 部門が1つ以上登録されているか (ホーム画面の部門メンバー一覧カード表示判定)
  // localStorage に前回の結果をキャッシュし、初回ペイントから即座にカードを表示する
  // (stale-while-revalidate: マウント後に実データで再検証)
  const [hasDepartments, setHasDepartments] = useState<boolean>(() => {
    try { return localStorage.getItem(`kw-hasdept:${organizationId}`) === '1'; } catch { return false; }
  });

  // ホーム画面に表示する Drive ピン留め
  type DrivePinHome = {
    id: string;          // drive_file_id
    name: string;
    mimeType: string;
    webViewLink?: string | null;
  };
  // ホームに出すカードは localStorage キャッシュで「前回の状態」を初期値にして
  // ネットワーク応答を待たず即時表示。フェッチ完了時に裏で差分更新する。
  const drivePinsCacheKey = `kw-home-drive-pins:${organizationId}`;
  const gmailHomeCacheKey = `kw-home-gmail-today:${organizationId}`;

  const readDrivePinsCache = (): DrivePinHome[] => {
    try {
      const raw = localStorage.getItem(drivePinsCacheKey);
      if (!raw) return [];
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr as DrivePinHome[] : [];
    } catch { return []; }
  };
  const writeDrivePinsCache = (pins: DrivePinHome[]) => {
    try { localStorage.setItem(drivePinsCacheKey, JSON.stringify(pins)); } catch { /* ignore */ }
  };

  type GmailHomeMsg = {
    id: string; threadId: string;
    subject: string; from: string; date: string; snippet: string;
  };
  // Gmail のキャッシュは「今日 (JST)」の枠で有効。日付が変わったら無効化。
  const todayJstKey = (() => {
    const now = new Date();
    const j = new Date(now.getTime() + 9 * 3600 * 1000);
    return `${j.getUTCFullYear()}-${j.getUTCMonth() + 1}-${j.getUTCDate()}`;
  })();
  const readGmailHomeCache = (): { connected: boolean; messages: GmailHomeMsg[] } | null => {
    try {
      const raw = localStorage.getItem(gmailHomeCacheKey);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      if (obj?.day !== todayJstKey) return null; // 日付が変わったらキャッシュ無効
      return { connected: !!obj.connected, messages: Array.isArray(obj.messages) ? obj.messages : [] };
    } catch { return null; }
  };
  const writeGmailHomeCache = (connected: boolean, messages: GmailHomeMsg[]) => {
    try {
      localStorage.setItem(gmailHomeCacheKey, JSON.stringify({ day: todayJstKey, connected, messages }));
    } catch { /* ignore */ }
  };

  const _initialDrivePins = readDrivePinsCache();
  const _initialGmail = readGmailHomeCache();
  const [drivePins, setDrivePins] = useState<DrivePinHome[]>(_initialDrivePins);
  // ピン経由で Drive 画面に遷移する際に target フォルダを指定
  const [driveInitialFolder, setDriveInitialFolder] = useState<{ id: string; name: string } | null>(null);

  // ホーム: 今日届いた受信メール (キャッシュがあればそれで即時表示)
  const [todayInbox, setTodayInbox] = useState<GmailHomeMsg[]>(_initialGmail?.messages || []);
  const [gmailConnected, setGmailConnected] = useState<boolean | null>(
    _initialGmail ? _initialGmail.connected : null,
  );

  // 議事録/部門メンバーのオーバーレイの開閉は openHomeOverlay の実 history エントリ
  // ＋ handlePopState で管理する（modalHistory マーカーには載せない）。
  // プッシュ通知からの支出伺い詳細ナビゲーション用
  const [initialExpenseId, setInitialExpenseId] = useState<string | null>(null);
  // チャットからのアンケートナビゲーション用
  const [initialSurveyId, setInitialSurveyId] = useState<string | null>(null);
  // 通知リンクから開くアンケートのビュー（'respond' = 回答 / 'results' = 集計）
  const [initialSurveyView, setInitialSurveyView] = useState<'respond' | 'results' | null>(null);

  // ヘッダーの更新ボタン: 各画面のデータ再取得を促す
  // - localStorage キャッシュをクリア (kw-cache:* 接頭辞のもの)
  // - 'appRefresh' カスタムイベントを dispatch → 各コンポーネントが listen して
  //   それぞれの fetch を実行する (画面遷移はしない)
  const [isRefreshing, setIsRefreshing] = useState(false);
  const handleRefresh = useCallback(() => {
    if (isRefreshing) return;
    setIsRefreshing(true);
    try {
      // localStorage の API キャッシュをクリア
      const toRemove: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && (k.startsWith('kw-cache:') || k.startsWith('kw-deptmap:'))) {
          toRemove.push(k);
        }
      }
      toRemove.forEach(k => localStorage.removeItem(k));
    } catch {}
    // 各画面に再取得を促す (画面状態は維持)
    try {
      window.dispatchEvent(new CustomEvent('appRefresh'));
    } catch {}
    // 視覚的フィードバック (アイコン回転) は 1 秒で停止
    setTimeout(() => setIsRefreshing(false), 1000);
  }, [isRefreshing]);

  // 下方向スワイプで更新（Pull-to-Refresh）
  const { containerRef: ptrRef, pull: ptrPull, refreshing: ptrRefreshing, dragging: ptrDragging } = usePullToRefresh(handleRefresh);

  // タブナビゲーション
  const [activeTab, setActiveTabState] = useState<TabType>(() => {
    const params = new URLSearchParams(window.location.search);
    const tab = params.get('tab');
    if (tab && ['home', 'board', 'calendar', 'projects', 'more'].includes(tab)) {
      return tab as TabType;
    }
    return 'home';
  });
  const [moreSubView, setMoreSubViewState] = useState<MoreSubView>(() => {
    const params = new URLSearchParams(window.location.search);
    const sub = params.get('sub');
    if (sub && ['accounting', 'survey', 'equipment', 'manual', 'members', 'settings', 'drive', 'gmail', 'schedule'].includes(sub)) {
      return sub as MoreSubView;
    }
    return null;
  });

  const [currentUserRole, setCurrentUserRole] = useState<'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager'>('member');
  const { isIOSPWA, layoutHeight, isMobile, keyboardOpen } = useIOSPWA();

  // タブ変更時にURL更新
  const setActiveTab = useCallback((tab: TabType) => {
    setActiveTabState(tab);
    if (tab !== 'more') {
      setMoreSubViewState(null);
    }
    const url = new URL(window.location.href);
    url.searchParams.set('tab', tab);
    url.searchParams.delete('sub');
    window.history.pushState({ tab, sub: null }, '', url.toString());
  }, []);

  const setMoreSubView = useCallback((sub: MoreSubView) => {
    setMoreSubViewState(sub);
    // フィーチャーを開く時は「その他」タブに切り替える（履歴は pushState で1つだけ積む。
    // setActiveTab を別途呼ぶと {tab:more} の余分な履歴が残り、戻ると一覧に飛ぶため）
    if (sub) setActiveTabState('more');
    const url = new URL(window.location.href);
    if (sub) {
      url.searchParams.set('tab', 'more');
      url.searchParams.set('sub', sub);
    } else {
      url.searchParams.set('tab', 'more');
      url.searchParams.delete('sub');
    }
    window.history.pushState({ tab: 'more', sub }, '', url.toString());
  }, []);

  // ブラウザの戻る・進むボタン
  // popstate ハンドラ内で最新の activeTab を参照するための ref（依存[]のため）
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  // 議事録/部門メンバーのフルスクリーンオーバーレイを「実 history エントリ」で開く。
  // これらは他機能(moreSubView)と違いタブ履歴を積まないため、以前は内部ビューの
  // 戻りで着地先が {tab:'home'} になり、Dashboard が一瞬ホームへ切替えて
  // フリーズして見えていた。homeOverlay を持つ実エントリを積むことで、戻って
  // 着地しても overlay を継続でき、ホームちらつきを根本から解消する。
  const openHomeOverlay = useCallback((which: 'meetingMinutes' | 'deptMembers') => {
    if (which === 'meetingMinutes') { setShowMeetingMinutes(true); setShowDeptMembers(false); }
    else { setShowDeptMembers(true); setShowMeetingMinutes(false); }
    try {
      window.history.pushState({ ...(window.history.state || {}), homeOverlay: which }, '', window.location.href);
    } catch { /* ignore */ }
  }, []);
  useEffect(() => {
    const handlePopState = (event: PopStateEvent) => {
      // モーダル層のマーカーエントリはタブ情報ではないので、タブを変更しない
      // （modalHistory が管理。孤児マーカーに着地しても誤ってタブを切替えない）
      if ((event.state as { __modalLayer?: boolean } | null)?.__modalLayer) {
        return;
      }
      // 議事録/部門メンバーのフルスクリーンオーバーレイを履歴 state から開閉する。
      // 内部ビュー(登録フォーム/プロフィール)の戻りでマーカーを消費して着地しても、
      // 着地先 state に homeOverlay が残るためオーバーレイを継続でき、
      // 「一瞬ホーム→約1秒フリーズ」を根本から防ぐ（overlay表示中はタブも変えない）。
      const overlay = (event.state as { homeOverlay?: string } | null)?.homeOverlay;
      setShowMeetingMinutes(overlay === 'meetingMinutes');
      setShowDeptMembers(overlay === 'deptMembers');
      if (overlay) return;
      if (event.state?.tab) {
        setActiveTabState(event.state.tab);
        setMoreSubViewState(event.state.sub || null);
      } else {
        const params = new URLSearchParams(window.location.search);
        // tab が state にも URL にも無い曖昧な popstate では 'home' に飛ばさず
        // 現在のタブを維持する（誤ってホームに着地する問題を防ぐ）
        const tab = (params.get('tab') as TabType) || activeTabRef.current;
        const sub = params.get('sub') as MoreSubView || null;
        setActiveTabState(tab);
        setMoreSubViewState(sub);
      }
    };
    window.addEventListener('popstate', handlePopState);
    // 初回ロード
    const params = new URLSearchParams(window.location.search);
    const tab = params.get('tab') || 'home';
    const sub = params.get('sub') || null;
    window.history.replaceState({ tab, sub }, '', window.location.href);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  // プッシュ通知クリック時のナビゲーション処理
  const handleNotificationNavigation = useCallback((link: string) => {
    if (link.startsWith('board:')) {
      const targetId = link.replace('board:', '');
      setBoardInitialPostId(targetId);
      setActiveTab('board');
    } else if (link === 'board') {
      setActiveTab('board');
    } else if (link === 'todo') {
      // Todoリストは廃止。タスク関連通知はプロジェクト管理へ遷移
      setActiveTab('projects');
    } else if (link === 'calendar') {
      setActiveTab('calendar');
    } else if (link === 'members') {
      setActiveTabState('more');
      setMoreSubView('members');
    } else if (link === 'accounting') {
      setActiveTabState('more');
      setMoreSubView('accounting');
    } else if (link.startsWith('accounting:')) {
      const expenseId = link.replace('accounting:', '');
      setInitialExpenseId(expenseId);
      setActiveTabState('more');
      setMoreSubView('accounting');
    } else if (link.startsWith('survey-results:')) {
      const surveyId = link.replace('survey-results:', '');
      setInitialSurveyId(surveyId);
      setInitialSurveyView('results');
      setActiveTabState('more');
      setMoreSubView('survey');
    } else if (link.startsWith('survey:')) {
      const surveyId = link.replace('survey:', '');
      setInitialSurveyId(surveyId);
      setInitialSurveyView('respond');
      setActiveTabState('more');
      setMoreSubView('survey');
    } else if (link === 'survey') {
      setInitialSurveyId(null);
      setInitialSurveyView(null);
      setActiveTabState('more');
      setMoreSubView('survey');
    } else if (link === 'projects') {
      setActiveTab('projects');
    }
  }, [setActiveTab, setMoreSubView]);

  // App.tsxから渡されたpendingNotificationLinkを処理
  useEffect(() => {
    if (pendingNotificationLink) {
      handleNotificationNavigation(pendingNotificationLink);
      onClearPendingNotificationLink?.();
    }
  }, [pendingNotificationLink, handleNotificationNavigation, onClearPendingNotificationLink]);

  // タスクへのナビゲーションハンドラ（プロジェクトのタスク詳細を開く）
  // タブは切り替えず、ProjectManagement の詳細モーダル（body直下にportalで
  // 全画面表示）をカレンダーの上にオーバーレイ表示する。これにより「戻る」で
  // モーダルを閉じれば自然にカレンダー（スケジュール）へ戻る。
  const handleNavigateToTask = useCallback((taskId: string, projectIdParam?: string) => {
    setSelectedTaskId(taskId);
    setSelectedProjectId(projectIdParam ?? null);
  }, []);

  // タスク選択をクリア（モーダルを閉じると呼ばれる）
  const handleClearTaskSelection = useCallback(() => {
    setSelectedTaskId(null);
    setSelectedProjectId(null);
  }, []);

  // メンバー情報
  interface Member { id: string; name: string; role?: string; position?: string; }
  interface CrossOrgMemberGroup { organizationName: string; members: Member[]; }
  const [members, setMembers] = useState<Member[]>([]);
  const [crossOrgMemberGroups, setCrossOrgMemberGroups] = useState<CrossOrgMemberGroup[]>([]);

  useEffect(() => {
    const fetchMembersAndRole = async () => {
      try {
        const supabase = createClient();
        const { data: { session } } = await supabase.auth.getSession();
        if (!session?.access_token) return;
        const headers = { 'Authorization': `Bearer ${session.access_token}` };
        const init = { headers };

        // ★最初に全主要データを並列プリフェッチ（キャッシュ充填）
        prefetchDashboardData(organizationId, session.access_token);

        // 自団体メンバー取得（キャッシュ即表示＋バックグラウンド更新）
        const applyMembersResult = (result: any) => {
          if (result?.currentUserRole) setCurrentUserRole(result.currentUserRole);
          if (result?.members) {
            setMembers(result.members.map((m: { id: string; name: string; role?: string; position?: string }) => ({
              id: m.id,
              name: m.name,
              role: m.role,
              position: m.position,
            })));
          }
        };
        await fetchSWR<any>(
          endpoints.organizationMembers(organizationId),
          init,
          {
            onCached: applyMembersResult,
            onFresh: applyMembersResult,
          }
        ).then(applyMembersResult).catch(() => {});

        // 接続済み他団体メンバー取得（キャッシュファースト）
        try {
          const applyConnections = async (connResult: any) => {
            if (!connResult?.success || !connResult?.connections) return;
            // 接続済みOrgメンバーもキャッシュからプリフェッチ
            prefetchCrossOrgMembers(
              organizationId,
              session.access_token,
              connResult.connections.map((c: any) => c.id)
            );

            const groups: CrossOrgMemberGroup[] = [];
            await Promise.all(connResult.connections.map(async (conn: any) => {
              try {
                const memResult = await fetchSWR<any>(
                  endpoints.connectionMembers(organizationId, conn.id),
                  init
                );
                if (memResult?.success && memResult?.members) {
                  groups.push({
                    organizationName: memResult.organizationName || conn.name,
                    members: memResult.members.map((m: any) => ({ id: m.id, name: m.name })),
                  });
                }
              } catch {}
            }));
            setCrossOrgMemberGroups(groups);
          };

          await fetchSWR<any>(
            endpoints.organizationConnections(organizationId),
            init,
            {
              onCached: applyConnections,
              onFresh: applyConnections,
            }
          ).then(applyConnections).catch(() => {});
        } catch (e) {
          console.error('Failed to fetch cross-org members:', e);
        }
      } catch (error) {
        console.error('Failed to fetch members:', error);
      }
    };
    fetchMembersAndRole();
  }, [organizationId]);

  // 通知
  const [showNotifications, setShowNotifications] = useState(false);
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [notificationsLoading, setNotificationsLoading] = useState(false);

  const unreadBoardCount = notifications.filter(n => !n.read && (n.type === 'board_post' || n.type === 'board_comment')).length;
  const unreadTaskCount = notifications.filter(n => !n.read && (n.type === 'task_assigned' || n.type === 'task_comment')).length;
  const unreadSurveyCount = notifications.filter(n => !n.read && n.type === 'survey').length;

  const [accountingBadgeCount, setAccountingBadgeCount] = useState(0);

  useEffect(() => {
    const fetchAccountingCounts = async () => {
      try {
        const supabase = createClient();
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) return;
        const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/accounting/${organizationId}`;
        const response = await fetch(`${apiBase}/expense-counts`, {
          headers: { 'Authorization': `Bearer ${session.access_token}` },
        });
        if (response.ok) {
          const data = await response.json();
          setAccountingBadgeCount((data.mySettlementPendingCount || 0) + (data.pendingApprovalCount || 0));
        }
      } catch (error) {
        console.error('Fetch accounting counts error:', error);
      }
    };
    fetchAccountingCounts();
  }, [organizationId, activeTab]);

  // ホームの「未回答アンケート」カード（UX 仕様 §1.1）。0 件ならカードごと非表示
  const [surveySummary, setSurveySummary] = useState<{ unansweredCount: number; items: { id: string; title: string; deadline: string | null }[] }>({ unansweredCount: 0, items: [] });

  useEffect(() => {
    let alive = true;
    getSurveySummary(organizationId)
      .then(res => {
        if (!alive) return;
        setSurveySummary({ unansweredCount: res.unansweredCount || 0, items: res.items || [] });
      })
      .catch(() => { /* 取得できなければカードを出さない */ });
    return () => { alive = false; };
  }, [organizationId, activeTab]);

  // 直近の締切（無ければ「タップして回答」）
  const surveyHomeHint = (() => {
    const dated = surveySummary.items
      .filter(i => !!i.deadline)
      .sort((a, b) => String(a.deadline).localeCompare(String(b.deadline)))[0];
    if (dated && dated.deadline) {
      const d = new Date(dated.deadline);
      if (!Number.isNaN(d.getTime())) {
        return `締切 ${d.getMonth() + 1}/${d.getDate()}「${dated.title || '無題のアンケート'}」`;
      }
    }
    return 'タップして回答';
  })();

  const openSurveyFromHome = useCallback(() => {
    // 1 件だけなら一覧を経由せず回答画面へ直行する
    if (surveySummary.unansweredCount === 1 && surveySummary.items[0]) {
      setInitialSurveyId(surveySummary.items[0].id);
      setInitialSurveyView('respond');
    }
    setActiveTabState('more');
    setMoreSubView('survey');
  }, [surveySummary, setMoreSubView]);

  const moreBadgeCount = accountingBadgeCount + surveySummary.unansweredCount;

  // 通知関連
  const markNotificationsByTypeAsRead = async (types: string[]) => {
    const targetNotifications = notifications.filter(n => !n.read && types.includes(n.type));
    if (targetNotifications.length === 0) return;
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) return;
      await Promise.all(
        targetNotifications.map(n =>
          fetch(`https://${projectId}.supabase.co/functions/v1/make-server-04680042/notifications/${n.id}/read`, {
            method: 'PUT', headers: { 'Authorization': `Bearer ${session.access_token}` },
          })
        )
      );
      setNotifications(prev => prev.map(n => types.includes(n.type) ? { ...n, read: true } : n));
    } catch (error) {
      console.error('Failed to mark notifications as read:', error);
    }
  };

  const markNotificationsByIdsAsRead = async (ids: string[]) => {
    if (ids.length === 0) return;
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) return;
      await Promise.all(
        ids.map(id =>
          fetch(`https://${projectId}.supabase.co/functions/v1/make-server-04680042/notifications/${id}/read`, {
            method: 'PUT', headers: { 'Authorization': `Bearer ${session.access_token}` },
          })
        )
      );
      setNotifications(prev => prev.map(n => ids.includes(n.id) ? { ...n, read: true } : n));
    } catch (error) {
      console.error('Failed to mark notifications as read:', error);
    }
  };

  const fetchNotifications = async () => {
    try {
      // Direct Supabase access: notifications テーブル
      // RLS は authenticated_select=true (open) なので user_id でクライアント絞込
      const supabase = createClient();
      const { data, error } = await supabase
        .from('notifications')
        .select('*')
        .eq('organization_id', organizationId)
        .eq('user_id', userId)
        .order('created_at', { ascending: false });
      if (error) throw error;
      setNotifications((data || []).map((n: any) => ({
        id: n.id, type: n.type, title: n.title, description: n.message,
        timestamp: new Date(n.created_at), read: n.is_read, sender: n.sender_name,
        link: n.link, relatedId: n.related_id,
      })));
    } catch (error) {
      console.error('Failed to fetch notifications:', error);
    } finally {
      setNotificationsLoading(false);
    }
  };

  useEffect(() => {
    fetchNotifications();
    const interval = setInterval(fetchNotifications, 30000);
    return () => clearInterval(interval);
  }, [organizationId]);

  // 部門が1つ以上登録されているか (ホーム画面の部門メンバー一覧カード表示判定)
  useEffect(() => {
    let cancelled = false;
    const fetchHasDepartments = async () => {
      try {
        const supabase = createClient();
        const { count, error } = await supabase
          .from('organization_departments')
          .select('id', { count: 'exact', head: true })
          .eq('organization_id', organizationId);
        if (error) throw error;
        const has = (count || 0) > 0;
        if (!cancelled) setHasDepartments(has);
        try { localStorage.setItem(`kw-hasdept:${organizationId}`, has ? '1' : '0'); } catch {}
      } catch (error) {
        console.error('Failed to fetch department count:', error);
      }
    };
    fetchHasDepartments();
    const onUpdated = () => fetchHasDepartments();
    window.addEventListener('memberDepartmentsUpdated', onUpdated);
    return () => {
      cancelled = true;
      window.removeEventListener('memberDepartmentsUpdated', onUpdated);
    };
  }, [organizationId]);

  // 全体通知（お知らせ）
  interface Announcement {
    id: string; title: string; description: string; color: string;
    created_by: string; created_by_name: string; is_approved: boolean; created_at: string;
  }
  interface AnnouncementReaction {
    announcement_id: string; user_id: string; user_name: string | null; emoji: string;
  }
  interface AnnouncementReadStatus {
    announcementId: string;
    totalMembers: number;
    readCount: number;
    readers: { userId: string; name: string; readAt: string }[];
    unread: { userId: string; name: string }[];
  }

  // 全体通知: キャッシュがあれば初期表示として即時利用しスピナーを出さない
  const [announcements, setAnnouncements] = useState<Announcement[]>(() => {
    try {
      const cached = getCached<any>(endpoints.announcements(organizationId));
      return cached?.data?.announcements || [];
    } catch { return []; }
  });
  const [announcementsLoading, setAnnouncementsLoading] = useState(() => {
    try {
      const cached = getCached<any>(endpoints.announcements(organizationId));
      return !cached?.data?.announcements;
    } catch { return true; }
  });
  const [pendingCount, setPendingCount] = useState(() => {
    try {
      const cached = getCached<any>(endpoints.announcements(organizationId));
      return cached?.data?.pendingCount || 0;
    } catch { return 0; }
  });
  // 既読はサーバー (announcement_reads) が正。localStorage は初回ペイント用のキャッシュで、
  // サーバー導入前に貯まっていた既読はマウント時にまとめてバックフィルする。
  const [readAnnouncementIds, setReadAnnouncementIds] = useState<Set<string>>(() => {
    try {
      const stored = localStorage.getItem(`read_announcements_${userId}`);
      return stored ? new Set(JSON.parse(stored)) : new Set();
    } catch { return new Set(); }
  });
  // 既読済みであることをサーバーに記録済みの通知 ID（重複 POST を避けるためのローカル管理）
  const syncedReadIdsRef = useRef<Set<string>>(new Set());
  // 既読行。管理者は団体全員分、一般メンバーは自分の分だけが RLS で返る。
  const [announcementReadRows, setAnnouncementReadRows] = useState<{ announcement_id: string; user_id: string }[]>([]);
  const [announcementReactions, setAnnouncementReactions] = useState<AnnouncementReaction[]>([]);
  // 「＋」を押してリアクション絵文字パレットを開いている通知 ID
  const [reactionPickerFor, setReactionPickerFor] = useState<string | null>(null);
  const [reactingKey, setReactingKey] = useState<string | null>(null);
  // 管理者向け既読状況（詳細モーダル内）
  const [readStatus, setReadStatus] = useState<AnnouncementReadStatus | null>(null);
  const [readStatusLoading, setReadStatusLoading] = useState(false);
  const [readStatusTab, setReadStatusTab] = useState<'read' | 'unread'>('read');
  const [showAnnouncementDetail, setShowAnnouncementDetail] = useState<Announcement | null>(null);
  const [showAddAnnouncementModal, setShowAddAnnouncementModal] = useState(false);
  const [newAnnouncementTitle, setNewAnnouncementTitle] = useState('');
  const [newAnnouncementDescription, setNewAnnouncementDescription] = useState('');
  const [newAnnouncementColor, setNewAnnouncementColor] = useState('blue');
  useBackButtonClose(showAddAnnouncementModal, () => { setShowAddAnnouncementModal(false); setNewAnnouncementTitle(''); setNewAnnouncementDescription(''); setNewAnnouncementColor('blue'); });
  useBackButtonClose(!!showAnnouncementDetail, () => setShowAnnouncementDetail(null));
  const [creatingAnnouncement, setCreatingAnnouncement] = useState(false);
  const [showPendingAnnouncements, setShowPendingAnnouncements] = useState(false);

  const colorOptions = [
    { value: 'blue', label: '青', bg: 'bg-blue-500' },
    { value: 'green', label: '緑', bg: 'bg-green-500' },
    { value: 'purple', label: '紫', bg: 'bg-purple-500' },
    { value: 'orange', label: 'オレンジ', bg: 'bg-orange-500' },
    { value: 'red', label: '赤', bg: 'bg-red-500' },
    { value: 'yellow', label: '黄', bg: 'bg-yellow-500' },
    { value: 'pink', label: 'ピンク', bg: 'bg-pink-500' },
    { value: 'gray', label: 'グレー', bg: 'bg-gray-500' },
    // 灰色 / 淡色系を追加
    { value: 'slate', label: 'スレート', bg: 'bg-slate-400' },
    { value: 'stone', label: 'ストーン', bg: 'bg-stone-400' },
    { value: 'sky', label: '水色', bg: 'bg-sky-300' },
    { value: 'rose', label: '桜色', bg: 'bg-rose-300' },
    { value: 'teal', label: 'ミント', bg: 'bg-teal-300' },
  ];

  const getColorClass = (color: string) => {
    const found = colorOptions.find(c => c.value === color);
    return found ? found.bg : 'bg-blue-500';
  };

  const fetchAnnouncements = async (includePending = false) => {
    try {
      // キャッシュ即表示で長いロードを回避
      const cachedUrl = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/announcements/${organizationId}`;
      const cached = getCached<any>(cachedUrl);
      if (cached?.data?.announcements) {
        setAnnouncements(cached.data.announcements);
        setPendingCount(cached.data.pendingCount || 0);
        setAnnouncementsLoading(false);
      } else {
        setAnnouncementsLoading(true);
      }

      // Direct Supabase access (Edge Function 経由を回避して高速化)
      // RLS: authenticated_all で全認証ユーザー read 可、organization_id で絞込
      const supabase = createClient();
      const { data, error } = await supabase
        .from('organization_announcements')
        .select('*')
        .eq('organization_id', organizationId)
        .order('created_at', { ascending: false });
      if (error) throw error;

      const all = (data || []) as Announcement[];
      // 管理者は承認待ちも含めて全件、一般ユーザーは承認済みのみ
      const visible = includePending ? all : all.filter(a => a.is_approved !== false);
      const pending = all.filter(a => a.is_approved === false).length;

      setAnnouncements(visible);
      setPendingCount(pending);
    } catch (error) {
      console.error('Failed to fetch announcements:', error);
    } finally {
      setAnnouncementsLoading(false);
    }
  };

  useEffect(() => {
    fetchAnnouncements(currentUserRole === 'admin');
  }, [organizationId, currentUserRole]);

  // ===== 全体通知の既読 / 絵文字リアクション =====
  const readAnnouncementIdsRef = useRef(readAnnouncementIds);
  readAnnouncementIdsRef.current = readAnnouncementIds;
  // 既読状況リクエストの取り違え防止（連続で別の通知を開いた時に古い応答を捨てる）
  const readStatusRequestRef = useRef<string | null>(null);

  // 詳細モーダルを閉じたら既読状況をリセット（次に開いた通知の情報と混ざらないように）
  useEffect(() => {
    if (showAnnouncementDetail) return;
    readStatusRequestRef.current = null;
    setReadStatus(null);
    setReadStatusLoading(false);
  }, [showAnnouncementDetail]);

  const announcementIdsKey = useMemo(
    () => announcements.map(a => a.id).sort().join(','),
    [announcements],
  );

  const markAnnouncementsReadOnServer = useCallback(async (ids: string[]) => {
    const targets = ids.filter(Boolean);
    if (targets.length === 0) return false;
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) return false;
      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/announcements/${organizationId}/reads`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${session.access_token}` },
          body: JSON.stringify({ announcementIds: targets }),
        },
      );
      return response.ok;
    } catch (error) {
      console.error('Failed to mark announcements as read:', error);
      return false;
    }
  }, [organizationId]);

  // 既読行とリアクション行をまとめて取得する。
  // announcement_reads の RLS により、管理者は団体全員分・一般メンバーは自分の行だけが返るので
  // 同じクエリで「未読ドット」と「管理者向けの既読人数」の両方をまかなえる。
  const fetchAnnouncementMeta = useCallback(async () => {
    const ids = announcementIdsKey ? announcementIdsKey.split(',') : [];
    if (ids.length === 0) {
      setAnnouncementReactions([]);
      setAnnouncementReadRows([]);
      return;
    }
    try {
      const supabase = createClient();
      const [readsRes, reactionsRes] = await Promise.all([
        supabase.from('announcement_reads')
          .select('announcement_id, user_id')
          .eq('organization_id', organizationId)
          .in('announcement_id', ids),
        supabase.from('announcement_reactions')
          .select('announcement_id, user_id, user_name, emoji')
          .eq('organization_id', organizationId)
          .in('announcement_id', ids),
      ]);

      if (readsRes.error) {
        console.error('Failed to fetch announcement reads:', readsRes.error);
      } else {
        const rows = (readsRes.data || []) as { announcement_id: string; user_id: string }[];
        const mine = new Set<string>();
        rows.forEach(row => { if (row.user_id === userId) mine.add(row.announcement_id); });
        setAnnouncementReadRows(rows);
        syncedReadIdsRef.current = mine;

        // 別端末で既読にした分の未読ドットを消す
        if (mine.size > 0) {
          setReadAnnouncementIds(prev => {
            const next = new Set(prev);
            let changed = false;
            mine.forEach(id => { if (!next.has(id)) { next.add(id); changed = true; } });
            if (!changed) return prev;
            try { localStorage.setItem(`read_announcements_${userId}`, JSON.stringify([...next])); } catch { /* ignore */ }
            return next;
          });
        }

        // サーバー導入前に localStorage だけに残っていた既読をまとめてバックフィル
        const backfill = ids.filter(id => readAnnouncementIdsRef.current.has(id) && !mine.has(id));
        if (backfill.length > 0 && await markAnnouncementsReadOnServer(backfill)) {
          backfill.forEach(id => syncedReadIdsRef.current.add(id));
          setAnnouncementReadRows(prev => [...prev, ...backfill.map(id => ({ announcement_id: id, user_id: userId }))]);
        }
      }

      if (reactionsRes.error) {
        console.error('Failed to fetch announcement reactions:', reactionsRes.error);
      } else {
        setAnnouncementReactions((reactionsRes.data || []) as AnnouncementReaction[]);
      }
    } catch (error) {
      console.error('Failed to fetch announcement meta:', error);
    }
  }, [announcementIdsKey, organizationId, userId, markAnnouncementsReadOnServer]);

  useEffect(() => { fetchAnnouncementMeta(); }, [fetchAnnouncementMeta]);

  // 通知ID → 既読人数。Edge の既読状況と数字を揃えるため、現メンバー以外の既読行は数えない。
  // (members 未取得のうちはフィルタせずそのまま数える)
  const announcementReadCounts = useMemo(() => {
    const memberIds = members.length > 0 ? new Set(members.map(m => m.id)) : null;
    const counts: Record<string, number> = {};
    announcementReadRows.forEach(row => {
      if (memberIds && !memberIds.has(row.user_id)) return;
      counts[row.announcement_id] = (counts[row.announcement_id] || 0) + 1;
    });
    return counts;
  }, [announcementReadRows, members]);
  const fetchAnnouncementMetaRef = useRef(fetchAnnouncementMeta);
  fetchAnnouncementMetaRef.current = fetchAnnouncementMeta;
  // Realtime からの再取得はデバウンスする（自分の楽観的更新を巻き戻さないための猶予も兼ねる）
  const metaRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleAnnouncementMetaRefresh = useCallback(() => {
    if (metaRefreshTimerRef.current) clearTimeout(metaRefreshTimerRef.current);
    metaRefreshTimerRef.current = setTimeout(() => {
      metaRefreshTimerRef.current = null;
      fetchAnnouncementMetaRef.current();
    }, 600);
  }, []);
  useEffect(() => () => {
    if (metaRefreshTimerRef.current) clearTimeout(metaRefreshTimerRef.current);
  }, []);

  // 通知ID → 絵文字ごとの集計（件数 / 自分が押したか / 押した人の名前）
  const reactionSummary = useMemo(() => {
    const map = new Map<string, Map<string, { count: number; mine: boolean; names: string[] }>>();
    announcementReactions.forEach(r => {
      if (!ANNOUNCEMENT_REACTION_EMOJIS.includes(r.emoji)) return;
      let byEmoji = map.get(r.announcement_id);
      if (!byEmoji) { byEmoji = new Map(); map.set(r.announcement_id, byEmoji); }
      const entry = byEmoji.get(r.emoji) || { count: 0, mine: false, names: [] };
      entry.count += 1;
      if (r.user_id === userId) entry.mine = true;
      entry.names.push(r.user_id === userId ? `${userName}（自分）` : (r.user_name || 'メンバー'));
      byEmoji.set(r.emoji, entry);
    });
    return map;
  }, [announcementReactions, userId, userName]);

  // 押された絵文字だけを ANNOUNCEMENT_REACTION_EMOJIS の順で返す（押すたびに並びが動かないように）
  const getReactionChips = useCallback((announcementId: string) => {
    const byEmoji = reactionSummary.get(announcementId);
    if (!byEmoji) return [] as { emoji: string; count: number; mine: boolean; names: string[] }[];
    return ANNOUNCEMENT_REACTION_EMOJIS
      .map(emoji => ({ emoji, entry: byEmoji.get(emoji) }))
      .filter((x): x is { emoji: string; entry: { count: number; mine: boolean; names: string[] } } => !!x.entry && x.entry.count > 0)
      .map(x => ({ emoji: x.emoji, count: x.entry.count, mine: x.entry.mine, names: x.entry.names }));
  }, [reactionSummary]);

  const toggleAnnouncementReaction = async (announcementId: string, emoji: string) => {
    if (reactingKey) return;
    const willReact = !announcementReactions.some(
      r => r.announcement_id === announcementId && r.emoji === emoji && r.user_id === userId,
    );
    setReactingKey(`${announcementId}:${emoji}`);
    const optimisticRow: AnnouncementReaction = {
      announcement_id: announcementId, user_id: userId, user_name: userName, emoji,
    };
    const withoutMine = (rows: AnnouncementReaction[]) => rows.filter(
      r => !(r.announcement_id === announcementId && r.emoji === emoji && r.user_id === userId),
    );
    // 楽観的更新
    setAnnouncementReactions(prev => (willReact ? [...withoutMine(prev), optimisticRow] : withoutMine(prev)));
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) throw new Error('セッションの有効期限が切れています');
      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/announcements/${organizationId}/${announcementId}/react`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${session.access_token}` },
          body: JSON.stringify({ emoji, reacted: willReact }),
        },
      );
      if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        throw new Error(result.error || 'リアクションに失敗しました');
      }
    } catch (error: any) {
      // ロールバック
      setAnnouncementReactions(prev => (willReact ? withoutMine(prev) : [...withoutMine(prev), optimisticRow]));
      alert(error?.message || 'リアクションに失敗しました');
    } finally {
      setReactingKey(null);
    }
  };

  // 管理者向け: 既読メンバー / 未読メンバーの一覧を取得
  const fetchAnnouncementReadStatus = useCallback(async (announcementId: string) => {
    readStatusRequestRef.current = announcementId;
    setReadStatusLoading(true);
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) return;
      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/announcements/${organizationId}/${announcementId}/reads`,
        { headers: { 'Authorization': `Bearer ${session.access_token}` } },
      );
      const result = await response.json().catch(() => ({}));
      if (readStatusRequestRef.current !== announcementId) return; // 別の通知に切り替わった
      if (!response.ok) throw new Error(result.error || '既読状況の取得に失敗しました');
      setReadStatus({
        announcementId,
        totalMembers: result.totalMembers || 0,
        readCount: result.readCount || 0,
        readers: result.readers || [],
        unread: result.unread || [],
      });
    } catch (error) {
      console.error('Failed to fetch announcement read status:', error);
      if (readStatusRequestRef.current === announcementId) setReadStatus(null);
    } finally {
      if (readStatusRequestRef.current === announcementId) setReadStatusLoading(false);
    }
  }, [organizationId]);


  // ヘッダー更新ボタンによる appRefresh イベントで通知 + 全体通知を再取得
  useEffect(() => {
    const onRefresh = () => {
      fetchNotifications();
      fetchAnnouncements(currentUserRole === 'admin');
      fetchAnnouncementMetaRef.current();
      fetchDrivePins();
      fetchTodayInbox();
    };
    window.addEventListener('appRefresh', onRefresh);
    return () => window.removeEventListener('appRefresh', onRefresh);
  }, [currentUserRole]);

  // Drive ピン留め一覧 (ホーム画面のカード用)
  const fetchDrivePins = useCallback(async () => {
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/drive-pins`,
        { headers: { Authorization: `Bearer ${session.access_token}` } },
      );
      if (!res.ok) return;
      const json = await res.json();
      const list = (json.pins || []).map((p: any) => ({
        id: p.drive_file_id,
        name: p.name || '',
        mimeType: p.mime_type || '',
        webViewLink: p.web_view_link || null,
      }));
      setDrivePins(list);
      writeDrivePinsCache(list);
    } catch (e) {
      // 連携未設定や Drive 設定なしの団体では呼んでも害がないが
      // ネットワーク例外も握り潰す (ホーム表示の補助機能なので)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [organizationId]);

  useEffect(() => {
    fetchDrivePins();
  }, [fetchDrivePins]);

  // 今日届いた Gmail 受信メール (Gmail 連携済みのときだけ表示) - 団体単位
  const fetchTodayInbox = useCallback(async () => {
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const headers = { Authorization: `Bearer ${session.access_token}` };
      // 団体の連携状態確認
      const sRes = await fetch(`https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/gmail/status`, { headers });
      if (!sRes.ok) { setGmailConnected(false); return; }
      const sj = await sRes.json();
      if (!sj.connected) {
        setGmailConnected(false);
        setTodayInbox([]);
        writeGmailHomeCache(false, []);
        return;
      }
      setGmailConnected(true);
      // 受信箱の上位を取得し、今日 (JST 00:00) 以降だけフィルタ
      const r = await fetch(`https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/gmail/inbox?limit=20`, { headers });
      if (!r.ok) return;
      const j = await r.json();
      const startOfTodayJst = (() => {
        const now = new Date();
        const jstNow = new Date(now.getTime() + 9 * 3600 * 1000);
        const y = jstNow.getUTCFullYear(); const m = jstNow.getUTCMonth(); const d = jstNow.getUTCDate();
        return new Date(Date.UTC(y, m, d) - 9 * 3600 * 1000).getTime();
      })();
      const filtered: GmailHomeMsg[] = (j.messages || [])
        .filter((m: any) => {
          if (!m.date) return false;
          const t = new Date(m.date).getTime();
          return Number.isFinite(t) && t >= startOfTodayJst;
        });
      setTodayInbox(filtered);
      writeGmailHomeCache(true, filtered);
    } catch (e) {
      // 失敗してもホーム表示の補助なので静かに無視
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [organizationId]);

  useEffect(() => { fetchTodayInbox(); }, [fetchTodayInbox]);

  // Realtime: 全体通知の即時反映
  // 新規 INSERT / UPDATE / DELETE が発生したらフルリストを再取得
  // (承認状態や所属チェックの判定をサーバー側に委ねるため fetch は維持)
  useDashboardRealtime({
    enabled: !!userId,
    userId,
    organizationId,
    onAnnouncementChange: () => {
      fetchAnnouncements(currentUserRole === 'admin');
    },
    onAnnouncementMetaChange: () => {
      // 他メンバーのリアクション/既読を反映（RLS が効くので届く行だけが対象）。
      // 連打や複数人の同時操作でクエリが飽和しないよう少しまとめてから取りに行く。
      scheduleAnnouncementMetaRefresh();
    },
  });

  const handleOpenAnnouncementDetail = (announcement: Announcement) => {
    setShowAnnouncementDetail(announcement);
    setReactionPickerFor(null);
    setReadStatusTab('read');
    if (!readAnnouncementIds.has(announcement.id)) {
      const newSet = new Set(readAnnouncementIds);
      newSet.add(announcement.id);
      setReadAnnouncementIds(newSet);
      try { localStorage.setItem(`read_announcements_${userId}`, JSON.stringify([...newSet])); } catch {}
    }
    const showReadStatus = currentUserRole === 'admin' && announcement.is_approved;
    // 既読をサーバーにも記録（管理者が「誰が読んだか」を確認できるようにするため）
    if (!syncedReadIdsRef.current.has(announcement.id)) {
      syncedReadIdsRef.current.add(announcement.id);
      setAnnouncementReadRows(prev => (
        prev.some(r => r.announcement_id === announcement.id && r.user_id === userId)
          ? prev
          : [...prev, { announcement_id: announcement.id, user_id: userId }]
      ));
      markAnnouncementsReadOnServer([announcement.id]).then(ok => {
        if (!ok) {
          // 失敗したら次回開いたときに再送できるよう巻き戻す
          syncedReadIdsRef.current.delete(announcement.id);
          setAnnouncementReadRows(prev => prev.filter(r => !(r.announcement_id === announcement.id && r.user_id === userId)));
          return;
        }
        // 自分の既読が反映された状態で一覧を取り直す
        if (showReadStatus) fetchAnnouncementReadStatus(announcement.id);
      });
    }
    if (showReadStatus) {
      setReadStatus(null);
      fetchAnnouncementReadStatus(announcement.id);
    }
  };

  const handleLogoutClick = () => setShowLogoutConfirm(true);
  const handleConfirmLogout = () => { setShowLogoutConfirm(false); onLogout(); };
  const handleCancelLogout = () => setShowLogoutConfirm(false);

  const handleCreateAnnouncement = async () => {
    if (!newAnnouncementTitle.trim()) return;
    setCreatingAnnouncement(true);
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) return;
      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/announcements/${organizationId}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${session.access_token}` },
          body: JSON.stringify({ title: newAnnouncementTitle.trim(), description: newAnnouncementDescription.trim(), color: newAnnouncementColor }),
        }
      );
      const result = await response.json();
      if (response.ok) {
        if (result.needsApproval) {
          alert('通知を申請しました。管理者の承認後に公開されます。');
        } else {
          setAnnouncements([result.announcement, ...announcements]);
        }
        setShowAddAnnouncementModal(false);
        setNewAnnouncementTitle('');
        setNewAnnouncementDescription('');
        setNewAnnouncementColor('blue');
      } else {
        alert(result.error || '通知の作成に失敗しました');
      }
    } catch (error) {
      console.error('Failed to create announcement:', error);
      alert('通知の作成に失敗しました');
    } finally {
      setCreatingAnnouncement(false);
    }
  };

  const handleApproveAnnouncement = async (announcementId: string) => {
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) return;
      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/announcements/${organizationId}/${announcementId}/approve`,
        { method: 'PUT', headers: { 'Authorization': `Bearer ${session.access_token}` } }
      );
      if (response.ok) {
        setAnnouncements(announcements.map(a => a.id === announcementId ? { ...a, is_approved: true } : a));
        setPendingCount(Math.max(0, pendingCount - 1));
      }
    } catch (error) { console.error('Failed to approve announcement:', error); }
  };

  const handleRejectAnnouncement = async (announcementId: string) => {
    if (!confirm('この通知を却下しますか？')) return;
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) return;
      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/announcements/${organizationId}/${announcementId}/reject`,
        { method: 'DELETE', headers: { 'Authorization': `Bearer ${session.access_token}` } }
      );
      if (response.ok) {
        setAnnouncements(announcements.filter(a => a.id !== announcementId));
        setPendingCount(Math.max(0, pendingCount - 1));
      }
    } catch (error) { console.error('Failed to reject announcement:', error); }
  };

  const handleDeleteAnnouncement = async (announcementId: string) => {
    if (!confirm('この通知を削除しますか？')) return;
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) return;
      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/announcements/${organizationId}/${announcementId}`,
        { method: 'DELETE', headers: { 'Authorization': `Bearer ${session.access_token}` } }
      );
      if (response.ok) {
        setAnnouncements(announcements.filter(a => a.id !== announcementId));
        setShowAnnouncementDetail(null);
      }
    } catch (error) { console.error('Failed to delete announcement:', error); }
  };

  const formatAnnouncementTime = (dateString: string) => {
    const date = new Date(dateString);
    const now = new Date();
    const diff = now.getTime() - date.getTime();
    const hours = Math.floor(diff / 3600000);
    const days = Math.floor(diff / 86400000);
    if (hours < 1) return 'たった今';
    if (hours < 24) return `${hours}時間前`;
    if (days < 7) return `${days}日前`;
    return date.toLocaleDateString('ja-JP', { month: 'short', day: 'numeric' });
  };

  const handleMarkAsRead = async (id: string) => {
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) return;
      await fetch(`https://${projectId}.supabase.co/functions/v1/make-server-04680042/notifications/${id}/read`, {
        method: 'PUT', headers: { 'Authorization': `Bearer ${session.access_token}` },
      });
      setNotifications(notifications.map(n => n.id === id ? { ...n, read: true } : n));
    } catch (error) { console.error('Failed to mark notification as read:', error); }
  };

  const handleMarkAllAsRead = async () => {
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) return;
      await fetch(`https://${projectId}.supabase.co/functions/v1/make-server-04680042/notifications/${organizationId}/read-all`, {
        method: 'PUT', headers: { 'Authorization': `Bearer ${session.access_token}` },
      });
      setNotifications(notifications.map(n => ({ ...n, read: true })));
    } catch (error) { console.error('Failed to mark all notifications as read:', error); }
  };

  const handleDeleteNotification = (id: string) => {
    setNotifications(notifications.filter(n => n.id !== id));
  };

  const handleNotificationClick = (notification: Notification) => {
    if (notification.link) handleNotificationNavigation(notification.link);
    setShowNotifications(false);
  };

  const unreadCount = notifications.filter(n => !n.read).length;

  // 「その他」メニュー定義
  const moreMenuItems = [
    { id: 'accounting' as MoreSubView, label: '会計管理', icon: Wallet, bgColor: 'bg-emerald-100', iconColor: 'text-emerald-600', badge: accountingBadgeCount },
    { id: 'survey' as MoreSubView, label: 'アンケート', icon: ClipboardList, bgColor: 'bg-red-100', iconColor: 'text-red-600', badge: surveySummary.unansweredCount },
    { id: 'schedule' as MoreSubView, label: '日程調整', icon: Clock, bgColor: 'bg-green-100', iconColor: 'text-green-600', badge: 0 },
    { id: 'equipment' as MoreSubView, label: '備品管理', icon: Package, bgColor: 'bg-orange-100', iconColor: 'text-orange-600', badge: 0 },
    { id: 'manual' as MoreSubView, label: 'マニュアル', icon: BookOpen, bgColor: 'bg-gray-100', iconColor: 'text-gray-600', badge: 0 },
    { id: 'drive' as MoreSubView, label: 'Google Drive', icon: HardDrive, bgColor: 'bg-blue-100', iconColor: 'text-blue-600', badge: 0 },
    { id: 'gmail' as MoreSubView, label: 'Gmail', icon: Mail, bgColor: 'bg-red-100', iconColor: 'text-red-600', badge: 0 },
    { id: 'members' as MoreSubView, label: 'メンバー管理', icon: Users, bgColor: 'bg-purple-100', iconColor: 'text-purple-600', badge: 0 },
    { id: 'settings' as MoreSubView, label: '設定', icon: Settings, bgColor: 'bg-gray-100', iconColor: 'text-gray-600', badge: 0 },
    // 管理者のみ表示（招待コード・団体削除などの管理機能。表示制御は描画時に id で判定）
    { id: 'adminSettings' as MoreSubView, label: '管理者設定', icon: ShieldCheck, bgColor: 'bg-indigo-100', iconColor: 'text-indigo-600', badge: 0 },
  ];

  // タブ定義
  const tabs = [
    { id: 'home' as TabType, label: 'ホーム', icon: Home, badge: 0 },
    { id: 'board' as TabType, label: 'ボード', icon: Newspaper, badge: unreadBoardCount },
    { id: 'calendar' as TabType, label: 'スケジュール', icon: Calendar, badge: 0 },
    { id: 'projects' as TabType, label: 'プロジェクト', icon: Folder, badge: unreadTaskCount },
    { id: 'more' as TabType, label: 'その他', icon: Menu, badge: moreBadgeCount },
  ];

  const handleTabChange = (tab: TabType) => {
    if (tab === 'more' && activeTab === 'more') {
      // 既に「その他」タブの場合、サブビューをクリアしてメニューに戻る
      setMoreSubView(null);
      return;
    }
    setActiveTab(tab);
  };

  return (
    <div data-app-shell="dashboard" className="fixed inset-0 flex flex-col bg-gray-50" style={{ height: isMobile ? `${layoutHeight}px` : '100dvh' }}>
      {/* 共通ヘッダー */}
      {(
        <header className="bg-white shadow-sm flex-shrink-0">
          <div className="px-4 py-3 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <button onClick={onBackToOrganizationSelector} className="p-1.5 text-gray-500 hover:text-indigo-600 hover:bg-indigo-50 rounded-lg transition-colors" title="団体選択に戻る">
                <Building2 className="w-5 h-5" />
              </button>
              <h1 className="text-gray-900 text-lg font-bold truncate">{organizationName}</h1>
            </div>
            <div className="flex items-center gap-3">
              <button
                onClick={handleRefresh}
                disabled={isRefreshing}
                className="p-1.5 text-gray-500 hover:text-indigo-600 hover:bg-indigo-50 rounded-lg transition-colors disabled:opacity-50"
                title="最新の情報に更新"
              >
                <RefreshCw className={`w-5 h-5 ${isRefreshing ? 'animate-spin' : ''}`} />
              </button>
              <NotificationBadge count={unreadCount} onClick={() => setShowNotifications(true)} />
              <button onClick={handleLogoutClick} className="p-1.5 text-gray-500 hover:text-gray-900 transition-colors">
                <LogOut className="w-5 h-5" />
              </button>
            </div>
          </div>
        </header>
      )}

      {/* メインコンテンツエリア */}
      <div ref={ptrRef} className="flex-1 overflow-hidden relative">
        {/* Pull-to-Refresh インジケータ */}
        <div
          className="absolute left-0 right-0 flex justify-center pointer-events-none z-20"
          style={{
            top: 0,
            transform: `translateY(${ptrPull - 44}px)`,
            opacity: Math.min(1, ptrPull / 60),
            transition: ptrDragging ? 'none' : 'transform 0.25s ease, opacity 0.25s ease',
          }}
        >
          <div className="mt-2 bg-white shadow-md rounded-full p-2">
            <RefreshCw
              className={`w-5 h-5 text-indigo-600 ${ptrRefreshing ? 'animate-spin' : ''}`}
              style={ptrRefreshing ? undefined : { transform: `rotate(${ptrPull * 3}deg)` }}
            />
          </div>
        </div>
        <div className="h-full">
        {/* ホーム */}
        <div style={{ display: activeTab === 'home' ? 'flex' : 'none' }} className="h-full flex-col animate-view-fade">
          <div className="flex-1 overflow-y-auto">
            <div className="px-4 py-4 space-y-4">
              {/* サマリーカード */}
              <div className="grid grid-cols-2 gap-3">
                {unreadTaskCount > 0 && (
                  <div onClick={() => setActiveTab('projects')} className="bg-white rounded-xl p-4 shadow-sm cursor-pointer active:bg-gray-50">
                    <div className="flex items-center gap-2 mb-1">
                      <Folder className="w-4 h-4 text-yellow-600" />
                      <span className="text-xs text-gray-500">未処理タスク</span>
                    </div>
                    <p className="text-2xl font-bold text-yellow-600">{unreadTaskCount}</p>
                  </div>
                )}
                {accountingBadgeCount > 0 && (
                  <div onClick={() => { setActiveTabState('more'); setMoreSubView('accounting'); }} className="bg-white rounded-xl p-4 shadow-sm cursor-pointer active:bg-gray-50">
                    <div className="flex items-center gap-2 mb-1">
                      <Wallet className="w-4 h-4 text-emerald-600" />
                      <span className="text-xs text-gray-500">支出伺い</span>
                    </div>
                    <p className="text-2xl font-bold text-emerald-600">{accountingBadgeCount}</p>
                  </div>
                )}
                {surveySummary.unansweredCount > 0 && (
                  <div onClick={openSurveyFromHome} className="bg-white rounded-xl p-4 shadow-sm cursor-pointer">
                    <div className="flex items-center gap-2 mb-1">
                      <ClipboardList className="w-4 h-4 text-red-600" />
                      <span className="text-xs text-gray-500">未回答アンケート</span>
                    </div>
                    <p className="text-2xl text-red-600" style={{ fontWeight: 700 }}>{surveySummary.unansweredCount}</p>
                    <p className="text-xs text-gray-500 truncate">{surveyHomeHint}</p>
                  </div>
                )}
              </div>

              {/* 出席機能（全団体共通） */}
              <AttendanceSection organizationId={organizationId} currentUserId={userId} userRole={currentUserRole} />

              {/* 議事録ボタン（全団体共通） */}
              <button
                onClick={() => openHomeOverlay('meetingMinutes')}
                className="w-full flex items-center gap-3 bg-white rounded-xl shadow-sm p-4 hover:bg-blue-50 active:bg-blue-100 transition-colors text-left border-2 border-transparent hover:border-blue-200"
              >
                <div className="w-10 h-10 bg-blue-50 rounded-lg flex items-center justify-center flex-shrink-0 border border-blue-200">
                  <FileText className="w-5 h-5 text-blue-500" />
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-gray-900 font-bold text-sm">議事録</p>
                  <p className="text-xs text-gray-500 mt-0.5">
                    カテゴリごとの議事録を登録・閲覧
                  </p>
                </div>
                <span className="text-blue-500 text-xs font-medium">›</span>
              </button>

              {/* 部門別メンバー一覧（部門が1つ以上登録されている団体） */}
              {hasDepartments && (
                <button
                  onClick={() => openHomeOverlay('deptMembers')}
                  className="w-full flex items-center gap-3 bg-white rounded-xl shadow-sm p-4 hover:bg-blue-50 active:bg-blue-100 transition-colors text-left border-2 border-transparent hover:border-blue-200"
                >
                  <div className="w-10 h-10 bg-blue-50 rounded-lg flex items-center justify-center flex-shrink-0 border border-blue-200">
                    <Users className="w-5 h-5 text-blue-500" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-gray-900 font-bold text-sm">部門別メンバー一覧</p>
                    <p className="text-xs text-gray-500 mt-0.5">部門ごとのメンバーと出席状況を確認</p>
                  </div>
                  <span className="text-blue-500 text-xs font-medium">›</span>
                </button>
              )}

              {/* 受信メール (Gmail 連携済みなら本日中に届いたメールを表示) */}
              {gmailConnected && (
                <div className="bg-white rounded-xl shadow-sm p-4">
                  <div className="flex items-center justify-between gap-2 mb-3">
                    <div className="flex items-center gap-2">
                      <div className="w-8 h-8 bg-red-50 border border-red-200 rounded-lg flex items-center justify-center">
                        <Mail className="w-4 h-4 text-red-500" />
                      </div>
                      <h3 className="text-gray-900 font-bold text-sm">受信メール</h3>
                      <span className="text-xs text-gray-500">本日 {todayInbox.length}件</span>
                    </div>
                    <button
                      onClick={() => { setMoreSubView('gmail'); }}
                      className="text-xs text-red-600 hover:text-red-800 font-medium"
                    >
                      Gmail を開く
                    </button>
                  </div>
                  {todayInbox.length === 0 ? (
                    <p className="text-xs text-gray-500 text-center py-4">本日届いたメールはまだありません</p>
                  ) : (
                    <ul className="divide-y divide-gray-100">
                      {todayInbox.map(m => {
                        const fromName = (m.from || '').replace(/<.+>/, '').trim() || (m.from || '');
                        const dateStr = m.date ? new Date(m.date).toLocaleString('ja-JP', { hour: '2-digit', minute: '2-digit' }) : '';
                        return (
                          <li
                            key={m.id}
                            className="py-2 flex items-start gap-2 cursor-pointer hover:bg-red-50/40 active:bg-red-50 -mx-2 px-2 rounded"
                            onClick={() => { setMoreSubView('gmail'); }}
                          >
                            <Mail className="w-4 h-4 text-red-400 flex-shrink-0 mt-0.5" />
                            <div className="flex-1 min-w-0">
                              <div className="flex items-center justify-between gap-2">
                                <p className="text-sm font-bold text-gray-900 truncate">{m.subject || '(件名なし)'}</p>
                                {dateStr && <span className="text-[10px] text-gray-400 flex-shrink-0">{dateStr}</span>}
                              </div>
                              <p className="text-xs text-gray-500 truncate">{fromName}</p>
                              {m.snippet && <p className="text-xs text-gray-600 truncate">{m.snippet}</p>}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              )}

              {/* Drive ピン留め (ピンが1件以上あるときだけ表示) */}
              {drivePins.length > 0 && (
                <div className="bg-white rounded-xl shadow-sm p-4">
                  <div className="flex items-center justify-between gap-2 mb-3">
                    <div className="flex items-center gap-2">
                      <div className="w-8 h-8 bg-amber-50 border border-amber-200 rounded-lg flex items-center justify-center">
                        <HardDrive className="w-4 h-4 text-amber-600" />
                      </div>
                      <h3 className="text-gray-900 font-bold text-sm">ピン留め</h3>
                      <span className="text-xs text-gray-500">{drivePins.length}件</span>
                    </div>
                    <button
                      onClick={() => {
                        setDriveInitialFolder(null);
                        setMoreSubView('drive');
                      }}
                      className="text-xs text-blue-600 hover:text-blue-800 font-medium"
                    >
                      Drive を開く
                    </button>
                  </div>
                  <ul className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {drivePins.map((p) => {
                      const isFolder = p.mimeType === 'application/vnd.google-apps.folder';
                      return (
                        <li
                          key={p.id}
                          className="flex items-center gap-2 px-3 py-2 bg-amber-50/40 border border-amber-200 rounded-lg cursor-pointer hover:bg-amber-100/60 active:bg-amber-100 transition-colors animate-pin-appear"
                          onClick={() => {
                            if (isFolder) {
                              // フォルダ → Drive 画面に遷移して該当フォルダを開く
                              setDriveInitialFolder({ id: p.id, name: p.name });
                              setMoreSubView('drive');
                            } else if (p.webViewLink) {
                              // ファイル → Drive で開く (新規タブ) + アクセスログ記録
                              (async () => {
                                try {
                                  const supabase = createClient();
                                  const { data: { session } } = await supabase.auth.getSession();
                                  if (session) {
                                    fetch(
                                      `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/drive-access-log`,
                                      {
                                        method: 'POST',
                                        headers: {
                                          Authorization: `Bearer ${session.access_token}`,
                                          'Content-Type': 'application/json',
                                        },
                                        body: JSON.stringify({
                                          fileId: p.id,
                                          fileName: p.name,
                                          mimeType: p.mimeType,
                                          via: 'pin-home',
                                        }),
                                      },
                                    ).catch(() => { /* ignore */ });
                                  }
                                } catch { /* ignore */ }
                              })();
                              {
                                // ネイティブは既定ブラウザ（@capacitor/browser）、Webは新規タブ。
                                // Googleフォーム等がアプリ内WebViewで開けない問題を回避。
                                // フォームの編集URL(/edit)は iOS Safari でループするため
                                // 回答ビュー(/viewform)に変換して開く（GoogleDriveSettings と同様）。
                                let url = p.webViewLink;
                                if (url && p.mimeType === 'application/vnd.google-apps.form') {
                                  url = url.replace(/\/edit(?=$|[?#])/, '/viewform');
                                }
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
                              }
                            }
                          }}
                        >
                          <div className="w-7 h-7 flex items-center justify-center flex-shrink-0 bg-white rounded">
                            {isFolder
                              ? <Folder className="w-4 h-4 text-blue-500" />
                              : <FileText className="w-4 h-4 text-gray-600" />}
                          </div>
                          <span className="flex-1 min-w-0 text-sm text-gray-900 truncate">{p.name}</span>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}

              {/* 全体通知 */}
              <div className="bg-white rounded-xl shadow-sm p-4">
                <div className="flex items-center justify-between mb-3">
                  <div className="flex items-center gap-2">
                    <div className="w-8 h-8 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-lg flex items-center justify-center">
                      <Megaphone className="w-4 h-4 text-white" />
                    </div>
                    <h3 className="text-gray-900 font-bold text-sm">全体通知</h3>
                    {currentUserRole === 'admin' && pendingCount > 0 && (
                      <button onClick={() => setShowPendingAnnouncements(!showPendingAnnouncements)} className="flex items-center gap-1 px-2 py-0.5 bg-orange-100 text-orange-700 rounded text-xs">
                        <Clock className="w-3 h-3" />承認待ち {pendingCount}件
                      </button>
                    )}
                  </div>
                  <button onClick={() => setShowAddAnnouncementModal(true)} className="flex items-center gap-1.5 px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded text-xs">
                    <Plus className="w-3 h-3" />追加
                  </button>
                </div>

                {announcementsLoading ? (
                  <div className="flex items-center justify-center py-6">
                    <Loader2 className="w-5 h-5 animate-spin text-blue-500" />
                  </div>
                ) : (
                  <div className="space-y-2">
                    {showPendingAnnouncements && currentUserRole === 'admin' && (
                      <div className="mb-3 p-3 bg-orange-50 rounded-lg border border-orange-200">
                        <h4 className="text-orange-800 text-xs font-medium mb-2">承認待ちの通知</h4>
                        <div className="space-y-2">
                          {announcements.filter(a => !a.is_approved).map(announcement => (
                            <div key={announcement.id} className="flex items-center justify-between p-2 bg-white rounded-lg border border-orange-200">
                              <div className="flex items-center gap-2 flex-1 min-w-0">
                                <div className={`w-2.5 h-2.5 ${getColorClass(announcement.color)} rounded-full flex-shrink-0`}></div>
                                <div className="min-w-0">
                                  <p className="text-gray-900 text-xs truncate">{announcement.title}</p>
                                  <p className="text-gray-500 text-[10px]">{announcement.created_by_name}</p>
                                </div>
                              </div>
                              <div className="flex items-center gap-1 flex-shrink-0">
                                <button onClick={() => handleOpenAnnouncementDetail(announcement)} className="px-1.5 py-0.5 text-gray-600 hover:bg-gray-100 rounded text-[10px]">詳細</button>
                                <button onClick={() => handleApproveAnnouncement(announcement.id)} className="p-1 text-blue-600 hover:bg-blue-100 rounded"><Check className="w-3.5 h-3.5" /></button>
                                <button onClick={() => handleRejectAnnouncement(announcement.id)} className="p-1 text-red-600 hover:bg-red-100 rounded"><X className="w-3.5 h-3.5" /></button>
                              </div>
                            </div>
                          ))}
                          {announcements.filter(a => !a.is_approved).length === 0 && (
                            <p className="text-orange-600 text-xs text-center py-1">承認待ちの通知はありません</p>
                          )}
                        </div>
                      </div>
                    )}

                    {announcements.filter(a => a.is_approved).length === 0 ? (
                      <div className="text-center py-6">
                        <Megaphone className="w-10 h-10 text-gray-300 mx-auto mb-1" />
                        <p className="text-gray-500 text-sm">通知はありません</p>
                      </div>
                    ) : (
                      announcements.filter(a => a.is_approved).map(announcement => {
                        const chips = getReactionChips(announcement.id);
                        const picking = reactionPickerFor === announcement.id;
                        const readCount = announcementReadCounts[announcement.id] || 0;
                        return (
                          <div key={announcement.id} className="bg-gray-50 rounded-lg overflow-hidden">
                            <div onClick={() => handleOpenAnnouncementDetail(announcement)} className="flex items-center px-4 py-3 hover:bg-gray-100 cursor-pointer transition-colors">
                              {/* 通知の色バー。index.css に .w-1 が無く幅0になってしまうので幅はインラインで指定する */}
                              <div className={`h-5 ${getColorClass(announcement.color)} rounded-full mr-3 flex-shrink-0`} style={{ width: '4px' }}></div>
                              {!readAnnouncementIds.has(announcement.id) && (
                                <span className="w-2 h-2 bg-red-500 rounded-full mr-2 flex-shrink-0"></span>
                              )}
                              <p className="text-gray-900 text-sm flex-1 truncate">{announcement.title}</p>
                              <span className="ml-auto text-gray-400 text-xs flex-shrink-0">{formatAnnouncementTime(announcement.created_at)}</span>
                            </div>

                            {/* 絵文字リアクション（小さめ） */}
                            <div className="flex items-center flex-wrap px-4" style={{ gap: '6px', paddingBottom: '10px' }}>
                              {chips.map(chip => (
                                <button
                                  key={chip.emoji}
                                  onClick={() => toggleAnnouncementReaction(announcement.id, chip.emoji)}
                                  disabled={!!reactingKey}
                                  title={chip.names.join('、')}
                                  aria-pressed={chip.mine}
                                  className="flex items-center rounded-full"
                                  style={{
                                    gap: '3px',
                                    padding: '2px 8px',
                                    border: chip.mine ? '1px solid var(--color-blue-500)' : '1px solid #e5e7eb',
                                    backgroundColor: chip.mine ? 'var(--color-blue-50)' : '#ffffff',
                                    opacity: reactingKey ? 0.6 : 1,
                                    transition: 'background-color 0.15s ease, border-color 0.15s ease',
                                  }}
                                >
                                  <span style={{ fontSize: '13px', lineHeight: 1.4 }}>{chip.emoji}</span>
                                  <span style={{ fontSize: '11px', lineHeight: 1.4, fontWeight: 700, color: chip.mine ? 'var(--color-blue-600)' : '#6b7280' }}>{chip.count}</span>
                                </button>
                              ))}
                              <button
                                onClick={() => setReactionPickerFor(picking ? null : announcement.id)}
                                aria-label="リアクションを追加"
                                aria-expanded={picking}
                                className="flex items-center justify-center rounded-full"
                                style={{
                                  padding: '2px 8px',
                                  minHeight: '22px',
                                  border: picking ? '1px solid var(--color-blue-500)' : '1px solid #e5e7eb',
                                  backgroundColor: picking ? 'var(--color-blue-50)' : '#ffffff',
                                }}
                              >
                                <SmilePlus className="w-4 h-4" style={{ color: picking ? 'var(--color-blue-600)' : '#9ca3af' }} />
                              </button>
                              {currentUserRole === 'admin' && (
                                <button
                                  onClick={() => handleOpenAnnouncementDetail(announcement)}
                                  className="flex items-center ml-auto rounded-full"
                                  style={{ gap: '4px', padding: '2px 8px', backgroundColor: '#f3f4f6', color: '#6b7280' }}
                                >
                                  <Eye className="w-3 h-3" />
                                  <span style={{ fontSize: '11px', lineHeight: 1.4 }}>既読 {readCount}</span>
                                </button>
                              )}
                            </div>

                            {/* 絵文字パレット */}
                            {picking && (
                              <div className="flex items-center flex-wrap px-4" style={{ gap: '6px', paddingBottom: '10px' }}>
                                {ANNOUNCEMENT_REACTION_EMOJIS.map(emoji => {
                                  const mine = chips.find(c => c.emoji === emoji)?.mine === true;
                                  return (
                                    <button
                                      key={emoji}
                                      onClick={() => { toggleAnnouncementReaction(announcement.id, emoji); setReactionPickerFor(null); }}
                                      disabled={!!reactingKey}
                                      aria-pressed={mine}
                                      className="rounded-full"
                                      style={{
                                        padding: '3px 9px',
                                        border: mine ? '1px solid var(--color-blue-500)' : '1px solid #e5e7eb',
                                        backgroundColor: mine ? 'var(--color-blue-50)' : '#ffffff',
                                        fontSize: '16px',
                                        lineHeight: 1.3,
                                        opacity: reactingKey ? 0.6 : 1,
                                      }}
                                    >
                                      {emoji}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* ボード */}
        <div style={{ display: activeTab === 'board' ? 'block' : 'none' }} className="h-full relative overflow-hidden animate-view-fade">
          <Board
            organizationName={organizationName}
            organizationId={organizationId}
            currentUserId={userId}
            currentUserName={userName}
            currentUserRole={currentUserRole}
            organizationMembers={members}
            initialPostId={boardInitialPostId || undefined}
            onClearInitialPost={() => setBoardInitialPostId(null)}
            onMessagesRead={() => markNotificationsByTypeAsRead(['board_post', 'board_comment'])}
            onDetailChange={setInBoardDetail}
          />
        </div>

        {/* スケジュール */}
        <div style={{ display: activeTab === 'calendar' ? 'flex' : 'none' }} className="h-full flex-col overflow-y-auto animate-view-fade">
          <div className="px-4 py-4">
            <SharedCalendar
              organizationName={organizationName}
              organizationId={organizationId}
              organizationMembers={members}
              currentUserId={userId}
              userRole={currentUserRole}
              onNavigateToTask={handleNavigateToTask}
              initialShowTasks={showTasksOnCalendar}
              onShowTasksChange={setShowTasksOnCalendar}
              onModalOpenChange={setInCalendarModal}
            />
          </div>
        </div>

        {/* プロジェクト */}
        <div style={{ display: activeTab === 'projects' ? 'flex' : 'none' }} className="h-full flex-col overflow-y-auto animate-view-fade">
          <div className="px-4 py-4">
            <ProjectManagement
              organizationName={organizationName}
              organizationId={organizationId}
              organizationMembers={members.map(m => ({ id: m.id, name: m.name }))}
              crossOrgMemberGroups={crossOrgMemberGroups}
              currentUserId={userId}
              currentUserRole={currentUserRole}
              initialSelectedTaskId={selectedTaskId || undefined}
              initialSelectedProjectId={selectedProjectId || undefined}
              onClearSelection={handleClearTaskSelection}
              unreadTaskNotifications={notifications
                .filter(n => !n.read && (n.type === 'task_assigned' || n.type === 'task_comment') && n.relatedId)
                .map(n => ({ notificationId: n.id, relatedId: n.relatedId! }))}
              onTaskNotificationsRead={(ids) => markNotificationsByIdsAsRead(ids)}
              onModalOpenChange={setInProjectModal}
            />
          </div>
        </div>

        {/* その他 */}
        <div style={{ display: activeTab === 'more' ? 'flex' : 'none' }} className="h-full flex-col animate-view-fade">
          {/* サブビューがない場合、グリッドメニュー */}
          {!moreSubView && (
            <div className="flex-1 overflow-y-auto animate-view-enter">
              <div className="px-4 py-4">
                <h2 className="text-gray-900 font-bold text-lg mb-4">その他</h2>
                <div className="grid grid-cols-2 gap-3">
                  {moreMenuItems.filter(item => item.id !== 'adminSettings' || currentUserRole === 'admin').map(item => (
                    <div key={item.id} onClick={() => setMoreSubView(item.id)} className="bg-white rounded-xl p-4 shadow-sm cursor-pointer active:bg-gray-50 relative">
                      {item.badge > 0 && (
                        <span className="absolute bg-red-500 text-white rounded-full flex items-center justify-center font-bold shadow" style={{ minWidth: '20px', height: '20px', fontSize: '11px', lineHeight: 1, top: '-6px', right: '-6px', padding: '0 4px' }}>
                          {item.badge > 99 ? '99+' : item.badge}
                        </span>
                      )}
                      <div className={`w-10 h-10 ${item.bgColor} rounded-xl flex items-center justify-center mb-2`}>
                        <item.icon className={`w-5 h-5 ${item.iconColor}`} />
                      </div>
                      <p className="text-gray-900 text-sm font-medium">{item.label}</p>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* 各機能画面(会計/アンケート/…)はルート直下のfixedオーバーレイへ移動した。
              iOS Safariでは will-change/overflow を持つ祖先の内側の position:fixed が
              ビューポート基準にならずヘッダーが残るため、議事録/部門メンバーと同じ
              「ルート直下」階層で描画する。ここ(その他タブ内)にはメニューのみ残す。 */}
        </div>
        </div>
      </div>

      {/* 下部タブバー。
          - 「その他」から個別機能を開いている間(moreSubView != null)は、議事録/部門
            メンバーと同様にタブバーごと非表示にして機能を全画面で表示する。これに
            より入力時にタブバーが本文へせり上がる問題を根本から回避する。
          - 各タブのモーダル表示中/キーボード表示中も非表示。 */}
      <nav className={`bg-white border-t border-gray-200 flex-shrink-0 ${
        keyboardOpen ||
        (activeTab === 'board' && inBoardDetail) ||
        (activeTab === 'calendar' && inCalendarModal) ||
        inProjectModal ||
        (activeTab === 'more' && moreSubView !== null) ||
        showMeetingMinutes ||
        showDeptMembers
        ? 'hidden' : ''
      }`} style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}>
        <div className="flex items-center justify-around h-14">
          {tabs.map(tab => (
            <button
              key={tab.id}
              onClick={() => handleTabChange(tab.id)}
              className={`flex flex-col items-center justify-center flex-1 h-full relative transition-colors ${
                activeTab === tab.id ? 'text-indigo-600' : 'text-gray-400'
              }`}
            >
              <div className="relative mt-1" style={{ width: '22px', height: '22px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <tab.icon className="w-[18px] h-[18px]" />
                {tab.badge > 0 && (
                  <span className="absolute bg-red-500 text-white rounded-full flex items-center justify-center font-bold" style={{ minWidth: '14px', height: '14px', fontSize: '8px', lineHeight: 1, top: '-4px', right: '-5px', padding: '0 2px' }}>
                    {tab.badge > 9 ? '9+' : tab.badge}
                  </span>
                )}
              </div>
              <span className="text-[5px] leading-none mt-0.5 whitespace-nowrap">{tab.label}</span>
            </button>
          ))}
        </div>
      </nav>

      {/* モーダル類 */}
      <ConfirmDialog
        isOpen={showLogoutConfirm}
        title="ログアウト確認"
        message="ログアウトしますか？"
        confirmText="ログアウト"
        cancelText="キャンセル"
        onConfirm={handleConfirmLogout}
        onCancel={handleCancelLogout}
      />

      {showNotifications && (
        <Notifications
          notifications={notifications}
          onMarkAsRead={handleMarkAsRead}
          onMarkAllAsRead={handleMarkAllAsRead}
          onDelete={handleDeleteNotification}
          onClose={() => setShowNotifications(false)}
          onNotificationClick={handleNotificationClick}
        />
      )}

      {/* 全体通知追加モーダル */}
      {showAddAnnouncementModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black bg-opacity-50" onClick={() => { setShowAddAnnouncementModal(false); setNewAnnouncementTitle(''); setNewAnnouncementDescription(''); setNewAnnouncementColor('blue'); }} />
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full relative z-10 p-6">
            <div className="flex items-center gap-3 mb-6">
              <div className="w-10 h-10 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-xl flex items-center justify-center">
                <Megaphone className="w-5 h-5 text-white" />
              </div>
              <div>
                <h3 className="text-gray-900 font-bold">通知を追加</h3>
                {currentUserRole !== 'admin' && <p className="text-gray-500 text-xs">管理者の承認後に公開されます</p>}
              </div>
            </div>
            <div className="space-y-4">
              <div>
                <label className="block text-gray-700 text-sm mb-2">通知の色</label>
                <div className="flex flex-wrap gap-2">
                  {colorOptions.map(color => (
                    <button key={color.value} onClick={() => setNewAnnouncementColor(color.value)}
                      className={`w-8 h-8 ${color.bg} rounded-full transition-all ${newAnnouncementColor === color.value ? 'ring-2 ring-offset-2 ring-blue-500 scale-110' : 'hover:scale-105'}`}
                      title={color.label} />
                  ))}
                </div>
              </div>
              <div>
                <label className="block text-gray-700 text-sm mb-2">タイトル <span className="text-red-500">*</span></label>
                <input type="text" value={newAnnouncementTitle} onChange={(e) => setNewAnnouncementTitle(e.target.value)}
                  className="w-full p-3 border-2 border-gray-200 rounded-lg focus:border-blue-500 focus:outline-none" placeholder="通知のタイトルを入力" maxLength={100} />
              </div>
              <div>
                <label className="block text-gray-700 text-sm mb-2">説明</label>
                <textarea value={newAnnouncementDescription} onChange={(e) => setNewAnnouncementDescription(e.target.value)}
                  className="w-full p-3 border-2 border-gray-200 rounded-lg focus:border-blue-500 focus:outline-none resize-none" placeholder="詳細な説明を入力（任意）" rows={4} maxLength={1000} />
              </div>
              <div className="flex gap-3 pt-2">
                <button onClick={() => { setShowAddAnnouncementModal(false); setNewAnnouncementTitle(''); setNewAnnouncementDescription(''); setNewAnnouncementColor('blue'); }}
                  className="flex-1 px-4 py-2.5 border-2 border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors font-medium">キャンセル</button>
                <button onClick={handleCreateAnnouncement} disabled={!newAnnouncementTitle.trim() || creatingAnnouncement}
                  className="flex-1 px-4 py-2.5 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all disabled:opacity-50 font-medium flex items-center justify-center gap-2">
                  {creatingAnnouncement ? (<><Loader2 className="w-4 h-4 animate-spin" />送信中...</>) : currentUserRole === 'admin' ? '追加' : '申請'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 通知詳細モーダル */}
      {showAnnouncementDetail && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black bg-opacity-50" onClick={() => setShowAnnouncementDetail(null)} />
          <div className="bg-white rounded-2xl shadow-2xl max-w-lg w-full relative z-10 overflow-hidden flex flex-col max-h-[90vh]">
            <div className={`${getColorClass(showAnnouncementDetail.color)} p-6 flex-shrink-0`}>
              <div className="flex items-start justify-between">
                <div className="flex items-center gap-3">
                  <Megaphone className="w-8 h-8 text-white" />
                  <div>
                    <h3 className="text-white font-bold text-lg">{showAnnouncementDetail.title}</h3>
                    {!showAnnouncementDetail.is_approved && <span className="inline-block mt-1 px-2 py-0.5 bg-white bg-opacity-30 text-white rounded text-xs">承認待ち</span>}
                  </div>
                </div>
                <button onClick={() => setShowAnnouncementDetail(null)} className="p-1 text-white hover:bg-white hover:bg-opacity-20 rounded"><X className="w-5 h-5" /></button>
              </div>
            </div>
            <div className="p-6 overflow-y-auto flex-1 min-h-0">
              <div className="mb-4"><p className="text-gray-500 text-sm mb-1">通知者</p><p className="text-gray-900">{showAnnouncementDetail.created_by_name}</p></div>
              <div className="mb-4"><p className="text-gray-500 text-sm mb-1">投稿日時</p><p className="text-gray-900">{new Date(showAnnouncementDetail.created_at).toLocaleString('ja-JP', { year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</p></div>
              {showAnnouncementDetail.description && <div><p className="text-gray-500 text-sm mb-1">説明</p><p className="text-gray-900 whitespace-pre-wrap break-words">{showAnnouncementDetail.description}</p></div>}

              {/* 絵文字リアクション（記名）— 承認済みの通知のみ */}
              {showAnnouncementDetail.is_approved && (
              <div className="mt-4 pt-4" style={{ borderTop: '1px solid #e5e7eb' }}>
                <p className="text-gray-500 text-sm mb-2">リアクション</p>
                <div className="flex items-center flex-wrap" style={{ gap: '8px' }}>
                  {ANNOUNCEMENT_REACTION_EMOJIS.map(emoji => {
                    const entry = reactionSummary.get(showAnnouncementDetail.id)?.get(emoji);
                    const count = entry?.count || 0;
                    const mine = entry?.mine === true;
                    return (
                      <button
                        key={emoji}
                        onClick={() => toggleAnnouncementReaction(showAnnouncementDetail.id, emoji)}
                        disabled={!!reactingKey}
                        aria-pressed={mine}
                        className="flex items-center rounded-full"
                        style={{
                          gap: '5px',
                          padding: '4px 12px',
                          border: mine ? '2px solid var(--color-blue-500)' : '2px solid #e5e7eb',
                          backgroundColor: mine ? 'var(--color-blue-50)' : '#ffffff',
                          opacity: reactingKey ? 0.6 : 1,
                          transition: 'background-color 0.15s ease, border-color 0.15s ease',
                        }}
                      >
                        <span style={{ fontSize: '18px', lineHeight: 1.3 }}>{emoji}</span>
                        <span style={{ fontSize: '13px', lineHeight: 1.3, fontWeight: 700, color: mine ? 'var(--color-blue-600)' : '#9ca3af' }}>{count}</span>
                      </button>
                    );
                  })}
                </div>
                {getReactionChips(showAnnouncementDetail.id).length > 0 && (
                  <div className="mt-2 space-y-1">
                    {getReactionChips(showAnnouncementDetail.id).map(chip => (
                      <p key={chip.emoji} className="text-gray-500 break-words" style={{ fontSize: '12px', lineHeight: 1.6 }}>
                        <span style={{ fontSize: '14px' }}>{chip.emoji}</span> {chip.names.join('、')}
                      </p>
                    ))}
                  </div>
                )}
              </div>
              )}

              {/* 既読状況（管理者のみ） */}
              {currentUserRole === 'admin' && showAnnouncementDetail.is_approved && (
                <div className="mt-4 pt-4" style={{ borderTop: '1px solid #e5e7eb' }}>
                  <div className="flex items-center justify-between mb-2">
                    <p className="text-gray-500 text-sm">既読状況</p>
                    {readStatus && readStatus.announcementId === showAnnouncementDetail.id && (
                      <p className="text-gray-900 text-sm">{readStatus.readCount} / {readStatus.totalMembers} 人</p>
                    )}
                  </div>
                  {readStatusLoading && !readStatus ? (
                    <div className="flex items-center justify-center py-4"><Loader2 className="w-5 h-5 animate-spin text-blue-500" /></div>
                  ) : !readStatus || readStatus.announcementId !== showAnnouncementDetail.id ? (
                    <div className="flex items-center justify-between">
                      <p className="text-gray-500 text-xs">既読状況を取得できませんでした</p>
                      <button onClick={() => fetchAnnouncementReadStatus(showAnnouncementDetail.id)} className="text-blue-600 text-xs">再読み込み</button>
                    </div>
                  ) : (
                    <>
                      <div className="rounded-full overflow-hidden" style={{ height: '6px', backgroundColor: '#e5e7eb' }}>
                        <div style={{
                          height: '100%',
                          width: `${readStatus.totalMembers > 0 ? Math.round((readStatus.readCount / readStatus.totalMembers) * 100) : 0}%`,
                          backgroundColor: 'var(--color-blue-500)',
                          borderRadius: '9999px',
                          transition: 'width 0.2s ease',
                        }} />
                      </div>
                      <div className="flex items-center mt-2" style={{ gap: '8px' }}>
                        <button
                          onClick={() => setReadStatusTab('read')}
                          className="rounded-full"
                          style={{
                            padding: '4px 12px', fontSize: '12px', lineHeight: 1.4,
                            backgroundColor: readStatusTab === 'read' ? 'var(--color-blue-500)' : '#f3f4f6',
                            color: readStatusTab === 'read' ? '#ffffff' : '#6b7280',
                          }}
                        >既読 {readStatus.readCount}</button>
                        <button
                          onClick={() => setReadStatusTab('unread')}
                          className="rounded-full"
                          style={{
                            padding: '4px 12px', fontSize: '12px', lineHeight: 1.4,
                            backgroundColor: readStatusTab === 'unread' ? 'var(--color-blue-500)' : '#f3f4f6',
                            color: readStatusTab === 'unread' ? '#ffffff' : '#6b7280',
                          }}
                        >未読 {readStatus.unread.length}</button>
                      </div>
                      <div className="mt-2 overflow-y-auto" style={{ maxHeight: '176px' }}>
                        {readStatusTab === 'read' ? (
                          readStatus.readers.length === 0 ? (
                            <p className="text-gray-500 text-xs py-2">まだ誰も読んでいません</p>
                          ) : (
                            <div className="space-y-1">
                              {readStatus.readers.map(r => (
                                <div key={r.userId} className="flex items-center justify-between bg-gray-50 rounded-lg px-3" style={{ paddingTop: '6px', paddingBottom: '6px', gap: '8px' }}>
                                  <span className="text-gray-900 text-sm truncate min-w-0">{r.name}</span>
                                  <span className="text-gray-400 text-xs flex-shrink-0">{formatAnnouncementTime(r.readAt)}</span>
                                </div>
                              ))}
                            </div>
                          )
                        ) : (
                          readStatus.unread.length === 0 ? (
                            <p className="text-gray-500 text-xs py-2">全員が既読です</p>
                          ) : (
                            <div className="space-y-1">
                              {readStatus.unread.map(u => (
                                <div key={u.userId} className="flex items-center bg-gray-50 rounded-lg px-3" style={{ paddingTop: '6px', paddingBottom: '6px', gap: '8px' }}>
                                  <span className="w-2 h-2 bg-red-500 rounded-full flex-shrink-0"></span>
                                  <span className="text-gray-900 text-sm truncate min-w-0">{u.name}</span>
                                </div>
                              ))}
                            </div>
                          )
                        )}
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
            <div className="flex gap-2 p-6 pt-4 border-t border-gray-200 flex-shrink-0" style={{ paddingBottom: 'calc(1.5rem + env(safe-area-inset-bottom, 0px))' }}>
              {!showAnnouncementDetail.is_approved && currentUserRole === 'admin' && (
                <>
                  <button onClick={() => { handleApproveAnnouncement(showAnnouncementDetail.id); setShowAnnouncementDetail(null); }}
                    className="flex-1 px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg flex items-center justify-center gap-2"><Check className="w-4 h-4" />承認</button>
                  <button onClick={() => { handleRejectAnnouncement(showAnnouncementDetail.id); setShowAnnouncementDetail(null); }}
                    className="flex-1 px-4 py-2 bg-red-500 text-white rounded-lg flex items-center justify-center gap-2"><X className="w-4 h-4" />却下</button>
                </>
              )}
              {showAnnouncementDetail.is_approved && (currentUserRole === 'admin' || showAnnouncementDetail.created_by === userId) && (
                <button onClick={() => handleDeleteAnnouncement(showAnnouncementDetail.id)} className="px-4 py-2 text-red-600 hover:bg-red-50 rounded-lg flex items-center gap-2"><Trash2 className="w-4 h-4" />削除</button>
              )}
              <button onClick={() => setShowAnnouncementDetail(null)} className="flex-1 px-4 py-2 border-2 border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50">閉じる</button>
            </div>
          </div>
        </div>
      )}

      {/* ===== その他タブの各機能画面（ルート直下のフルスクリーンオーバーレイ） =====
          iOS Safari では will-change/overflow を持つ祖先の内側の position:fixed が
          ビューポート基準にならずヘッダーが残るため、議事録/部門メンバーと同階層
          （ルート直下）で描画する。上余白は全機能で「safe-area + 16px」に統一。 */}
      {activeTab === 'more' && moreSubView === 'accounting' && (
        <div className="fixed inset-0 z-40 bg-gray-50 overflow-y-auto animate-view-enter" style={{ paddingTop: 'calc(env(safe-area-inset-top, 0px) + 16px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)', overscrollBehavior: 'contain' }}>
          <AccountingManagement
            organizationName={organizationName}
            organizationId={organizationId}
            currentUserId={userId}
            currentUserName={userName}
            currentUserRole={currentUserRole}
            onBack={() => window.history.back()}
            initialExpenseId={initialExpenseId}
            onInitialExpenseHandled={() => setInitialExpenseId(null)}
          />
        </div>
      )}
      {activeTab === 'more' && moreSubView === 'survey' && (
        <div className="fixed inset-0 z-40 bg-gray-50 overflow-y-auto animate-view-enter" style={{ paddingTop: 'calc(env(safe-area-inset-top, 0px) + 16px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)', overscrollBehavior: 'contain' }}>
          <Survey
            organizationName={organizationName}
            organizationId={organizationId}
            currentUserId={userId}
            currentUserName={userName}
            onBack={() => window.history.back()}
            onSurveyResponded={(surveyId) => {
              const surveyNotifications = notifications.filter(n => !n.read && n.type === 'survey' && n.relatedId === surveyId);
              if (surveyNotifications.length > 0) markNotificationsByIdsAsRead(surveyNotifications.map(n => n.id));
            }}
            onSurveyClosed={(surveyId) => {
              // 締め切られたアンケートを「未回答アンケート」カードや
              // バッジから即座に消すため、関連通知を既読化する
              const surveyNotifications = notifications.filter(n => !n.read && n.type === 'survey' && n.relatedId === surveyId);
              if (surveyNotifications.length > 0) markNotificationsByIdsAsRead(surveyNotifications.map(n => n.id));
            }}
            currentUserRole={currentUserRole}
            initialSurveyId={initialSurveyId}
            initialSurveyView={initialSurveyView}
            onInitialSurveyHandled={() => { setInitialSurveyId(null); setInitialSurveyView(null); }}
            organizationMembers={members.map(m => ({ id: m.id, name: m.name }))}
            crossOrgMemberGroups={crossOrgMemberGroups}
          />
        </div>
      )}
      {activeTab === 'more' && moreSubView === 'equipment' && (
        <div className="fixed inset-0 z-40 bg-gray-50 overflow-y-auto animate-view-enter" style={{ paddingTop: 'calc(env(safe-area-inset-top, 0px) + 16px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)', overscrollBehavior: 'contain' }}>
          <EquipmentManagement
            organizationName={organizationName}
            organizationId={organizationId}
            currentUserRole={currentUserRole}
            onBack={() => window.history.back()}
            onModalOpenChange={setInEquipmentModal}
          />
        </div>
      )}
      {activeTab === 'more' && moreSubView === 'manual' && (
        <div className="fixed inset-0 z-40 bg-gray-50 overflow-y-auto animate-view-enter" style={{ paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)', overscrollBehavior: 'contain' }}>
          <div className="px-4 py-4">
            <button onClick={() => window.history.back()} className="mb-3 flex items-center text-gray-600 hover:text-gray-900 text-sm">
              <ArrowLeft className="w-4 h-4 mr-1" />戻る
            </button>
            <ManualManagement
              organizationName={organizationName}
              organizationId={organizationId}
              organizationMembers={members}
              currentUserId={userId}
              currentUserRole={currentUserRole}
              onModalOpenChange={setInManualModal}
            />
          </div>
        </div>
      )}
      {activeTab === 'more' && moreSubView === 'schedule' && (
        <div className="fixed inset-0 z-40 bg-gray-50 overflow-y-auto animate-view-enter" style={{ paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)', overscrollBehavior: 'contain' }}>
          <div className="px-4 py-4">
            <button onClick={() => window.history.back()} className="mb-3 flex items-center text-gray-600 hover:text-gray-900 text-sm">
              <ArrowLeft className="w-4 h-4 mr-1" />戻る
            </button>
            <ScheduleAdjustment
              organizationName={organizationName}
              organizationId={organizationId}
              currentUserId={userId}
              currentUserName={userName}
              currentUserRole={currentUserRole}
              onBack={() => window.history.back()}
            />
          </div>
        </div>
      )}
      {activeTab === 'more' && moreSubView === 'drive' && (
        <div className="fixed inset-0 z-40 bg-gray-50 overflow-y-auto animate-view-enter" style={{ paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)', overscrollBehavior: 'contain' }}>
          <div className="px-4 py-4">
            <GoogleDriveSettings
              organizationId={organizationId}
              organizationName={organizationName}
              currentUserRole={currentUserRole}
              initialFolder={driveInitialFolder}
              onBack={() => {
                setDriveInitialFolder(null);
                window.history.back();
              }}
            />
          </div>
        </div>
      )}
      {activeTab === 'more' && moreSubView === 'gmail' && (
        <div className="fixed inset-0 z-40 bg-gray-50 overflow-y-auto animate-view-enter" style={{ paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)', overscrollBehavior: 'contain' }}>
          <div className="px-4 py-4">
            <GmailSettings
              organizationId={organizationId}
              organizationName={organizationName}
              currentUserId={userId}
              currentUserName={userName}
              currentUserRole={currentUserRole}
              onBack={() => window.history.back()}
            />
          </div>
        </div>
      )}
      {activeTab === 'more' && moreSubView === 'members' && (
        <div className="fixed inset-0 z-40 bg-gray-50 overflow-y-auto animate-view-enter" style={{ paddingTop: 'calc(env(safe-area-inset-top, 0px) + 16px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)', overscrollBehavior: 'contain' }}>
          <MemberManagement
            organizationName={organizationName}
            organizationId={organizationId}
            currentUser={userName}
            currentUserId={userId}
            currentUserRole={currentUserRole}
            onBack={() => window.history.back()}
            onModalOpenChange={setInMembersDetailView}
          />
        </div>
      )}
      {activeTab === 'more' && moreSubView === 'settings' && (
        <div className="fixed inset-0 z-40 bg-gray-50 overflow-y-auto animate-view-enter" style={{ paddingTop: 'calc(env(safe-area-inset-top, 0px) + 16px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)', overscrollBehavior: 'contain' }}>
          <SettingsComponent
            organizationName={organizationName}
            organizationId={organizationId}
            currentUser={userName}
            currentUserId={userId}
            currentUserRole={currentUserRole}
            onBack={() => window.history.back()}
            onOrganizationJoined={onOrganizationJoined}
            onOrganizationDeleted={onBackToOrganizationSelector}
            onModalOpenChange={setInSettingsModal}
          />
        </div>
      )}
      {activeTab === 'more' && moreSubView === 'adminSettings' && currentUserRole === 'admin' && (
        <div className="fixed inset-0 z-40 bg-gray-50 overflow-y-auto animate-view-enter" style={{ paddingTop: 'calc(env(safe-area-inset-top, 0px) + 16px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)', overscrollBehavior: 'contain' }}>
          <SettingsComponent
            mode="admin"
            organizationName={organizationName}
            organizationId={organizationId}
            currentUser={userName}
            currentUserId={userId}
            currentUserRole={currentUserRole}
            onBack={() => window.history.back()}
            onOrganizationJoined={onOrganizationJoined}
            onOrganizationDeleted={onBackToOrganizationSelector}
            onModalOpenChange={setInSettingsModal}
          />
        </div>
      )}

      {/* 議事録機能（全団体共通、フルスクリーンオーバーレイ） */}
      {showMeetingMinutes && (
        <div className="fixed inset-0 z-40 bg-gray-50 overflow-y-auto animate-view-enter" style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)', overscrollBehavior: 'contain' }}>
          <div className="px-4 py-4">
            <MeetingMinutes
              organizationId={organizationId}
              organizationName={organizationName}
              currentUserId={userId}
              currentUserRole={currentUserRole}
              onBack={() => window.history.back()}
              onModalOpenChange={setInMeetingMinutesModal}
            />
          </div>
        </div>
      )}

      {/* 部門別メンバー一覧（部門が1つ以上登録されている団体、フルスクリーンオーバーレイ） */}
      {showDeptMembers && (
        <div className="fixed inset-0 z-40 bg-gray-50 overflow-y-auto animate-view-enter" style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)', overscrollBehavior: 'contain' }}>
          <div className="px-4 py-4">
            <DepartmentMembers
              organizationId={organizationId}
              onBack={() => window.history.back()}
              onModalOpenChange={setInDeptMembersSubView}
            />
          </div>
        </div>
      )}
    </div>
  );
}
