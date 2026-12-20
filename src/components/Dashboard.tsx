import React, { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from 'react';
import { Calendar, ChevronDown, ChevronRight, Bell, LayoutGrid, Newspaper, Users, Settings, LogOut, ArrowLeft, Plus, Folder, BookOpen, Megaphone, X, Check, Trash2, Clock, Loader2, Package, ClipboardList, Building2, Wallet, Home, Menu, FileText, RefreshCw, HardDrive, ShieldCheck, Eye, KeyRound, SmilePlus } from 'lucide-react';
import { OrgIcon } from './OrgIcon';
import { OrgSwitchDropdown } from './OrgSwitchDropdown';
import { createPortal } from 'react-dom';
import { ConfirmDialog } from './ConfirmDialog';
import { useFiscalYears, FiscalYearScreen } from './FiscalYear';
import { FiscalYearNotice } from './FiscalYearNotice';
import { SharedCalendar } from './SharedCalendar';
import { Settings as SettingsComponent } from './Settings';
import { MemberManagement } from './MemberManagement';
import { resolveNotificationLink, takeNotificationTapFor, NOTIFICATION_TAP_EVENT, type NotificationTap } from '../utils/notificationTarget';
import { Board } from './Board';
import { Notifications, NotificationBadge, type Notification } from './Notifications';
import { ProjectManagement } from './ProjectManagement';
import { ManualManagement } from './ManualManagement';
import { ScheduleAdjustment } from './ScheduleAdjustment';
import { SCHEDULE_RETURN_KEY } from './ScheduleResponse';
import { EquipmentManagement } from './EquipmentManagement';
import { Survey } from './Survey';
import { AccountingManagement } from './AccountingManagement';
import { AttendanceSection } from './AttendanceSection';
import { MeetingMinutes } from './MeetingMinutes';
import { DepartmentMembers } from './DepartmentMembers';
import { GoogleDriveSettings } from './GoogleDriveSettings';
import { requestDriveNewFilesCheck } from '../utils/driveApi';
import { isNativeApp } from '../utils/nativePushNotification';
import { GoogleAuth, type GoogleAuthTab } from './GoogleAuth';
import { LineHub, type LineHubPage } from './LineHub';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { MemberSearchInput, useMemberSearch } from './MemberSearchInput';
import { useIOSPWA } from '../hooks/useIOSPWA';
import { usePcLayout } from '../hooks/usePcLayout';
import { PcSidebar, PcTopbar, type PcNavKey } from './PcShell';
import { usePullToRefresh } from '../hooks/usePullToRefresh';
import {
  prefetchDashboardData,
  fetchSWR,
  endpoints,
  getCached,
  writeCache,
  subscribeToCacheUpdate,
  MEMBERS_CHANGED_EVENT,
} from '../utils/dataCache';
import { profileEndpoint, lineStatusEndpoint, profileSetupMissing, pendingGradePromotion, type ProfileSetupItem, type GradePromotion } from '../utils/profileSetup';
import { useDashboardRealtime } from '../hooks/useDashboardRealtime';
import { useBackButtonClose } from '../hooks/useBackButtonClose';
import { EmojiPickerSheet } from './EmojiPickerSheet';
import { MAX_REACTIONS_PER_USER, isReactionEmoji, orderReactionEmojis, rememberEmoji } from '../utils/emoji';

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
  /** 所属している団体 (PC 版の左上のメニューに並べる) */
  organizations?: Organization[];
  /** 団体選択の画面を経ずに、その場で別の団体へ切り替える */
  onSwitchOrganization?: (organizationId: string) => void;
  onLogout: () => void;
  onPasswordReset: () => void;
  onOrganizationJoined?: (org: Organization) => void;
  /** 団体を退出した / 団体を削除した後に呼ぶ (団体一覧から外して団体選択へ戻る) */
  onLeftOrganization?: (organizationId: string) => void;
  /** 管理者設定で団体名を変えたあとに呼ぶ */
  onOrganizationRenamed?: (organizationId: string, name: string) => void;
}

// 全体通知の絵文字リアクション（記名）。
// 好きな絵文字を選べる。よく使う6つ(utils/emoji の QUICK_REACTION_EMOJIS)は常に並べる。

// Drive ピンのリンクは DB (とその localStorage キャッシュ) の値なので、Google ドキュメント / Drive の URL のときだけ開く。
// GoogleDriveSettings の isGoogleDriveWebLink と同じ判定。
// 議事録・部門別メンバー(タブの上に重ねて出す画面)を URL に書くときの名前
const HOME_OVERLAY_PARAM = 'overlay';
function readHomeOverlayParam(): 'meetingMinutes' | 'deptMembers' | null {
  try {
    const v = new URLSearchParams(window.location.search).get(HOME_OVERLAY_PARAM);
    return v === 'meetingMinutes' || v === 'deptMembers' ? v : null;
  } catch { return null; }
}

const isGoogleDriveWebLink = (url?: string | null): url is string =>
  typeof url === 'string' && (url.startsWith('https://docs.google.com/') || url.startsWith('https://drive.google.com/'));

type TabType = 'home' | 'board' | 'calendar' | 'projects' | 'more';
type MoreSubView = null | 'accounting' | 'survey' | 'equipment' | 'manual' | 'members' | 'settings' | 'adminSettings' | 'drive' | 'googleAuth' | 'schedule' | 'line';

export function Dashboard({
  organizationName,
  organizationId,
  userName,
  userId,
  onBackToOrganizationSelector,
  organizations,
  onSwitchOrganization,
  onLogout,
  onPasswordReset,
  onOrganizationJoined,
  onLeftOrganization,
  onOrganizationRenamed,
}: DashboardProps) {
  // 退出・削除した団体を一覧から外して団体選択へ戻る (古い呼び出し元では従来どおり画面だけ戻す)
  const handleLeftOrganization = () => {
    if (onLeftOrganization) onLeftOrganization(organizationId);
    else onBackToOrganizationSelector();
  };
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
  // タスクナビゲーション用のstate
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [showTasksOnCalendar, setShowTasksOnCalendar] = useState(false);
  // プッシュ通知からのチャットナビゲーション用
  const [boardInitialPostId, setBoardInitialPostId] = useState<string | null>(null);
  // チャット会話中（相手選択済み）かどうか
  const [inBoardDetail, setInBoardDetail] = useState(false);
  // 年度（会計・案件・議事録で共通の「いま見ている年度」）
  const fiscal = useFiscalYears(organizationId);
  // スケジュール・案件の作り直し用の key。今の年度を見ている間は、年度の読み込み完了(null→数字)で
  // key を変えない(変えると開いていた画面や入力途中の内容が消える)。過去の年度へ切り替えたときと、
  // ほかの管理者が新しい年度を始めて今の年度が進んだときだけ作り直す。
  const baseCurrentYearRef = useRef<{ org: string; year: number } | null>(null);
  if (fiscal.currentYear !== null && baseCurrentYearRef.current?.org !== organizationId) {
    baseCurrentYearRef.current = { org: organizationId, year: fiscal.currentYear };
  }
  const yearViewKey = fiscal.isPast && fiscal.viewYear !== null
    ? `y${fiscal.viewYear}`
    : (fiscal.currentYear === null || fiscal.currentYear === baseCurrentYearRef.current?.year ? 'now' : `now${fiscal.currentYear}`);
  const reloadFiscal = fiscal.reload;
  const [showFiscalYear, setShowFiscalYear] = useState(false);
  const openFiscalYear = () => setShowFiscalYear(true);
  // メンバー管理の「メンバーを招待」から管理者設定を開くときに、最初に出すページ
  const [adminStartPage, setAdminStartPage] = useState<'invite' | null>(null);
  // ホームの「やること」の「プロフィール」から設定を開くときは、最初にプロフィール設定を出す
  const [settingsStartPage, setSettingsStartPage] = useState<'profile' | null>(null);
  // メニューの「LINE連携」を開いたときに出すページ (ホームの「LINE連携 未連携」からは連携のページ)
  const [lineStartPage, setLineStartPage] = useState<LineHubPage | null>(null);
  const [inAccountingSub, setInAccountingSub] = useState(false); // 会計で一覧以外の画面を表示中
  const [inCalendarModal, setInCalendarModal] = useState(false); // スケジュール系モーダル表示中
  const [inProjectModal, setInProjectModal] = useState(false); // プロジェクト系モーダル表示中
  const [inEquipmentModal, setInEquipmentModal] = useState(false); // 備品管理系モーダル表示中
  const [inManualModal, setInManualModal] = useState(false); // マニュアル系モーダル表示中
  const [inMembersDetailView, setInMembersDetailView] = useState(false); // メンバー管理の詳細画面表示中
  const [inSettingsModal, setInSettingsModal] = useState(false); // 設定画面内のモーダル (時間割など) 表示中
  // 議事録・部門別メンバーは URL の overlay にも書いておき、読み込み直されても同じ画面を出す
  // (別のアプリや外部のビューアから戻ったときにページが読み込み直されると、以前はホームに戻っていた)
  const [showMeetingMinutes, setShowMeetingMinutes] = useState(() => readHomeOverlayParam() === 'meetingMinutes'); // 議事録機能表示中
  const [inMeetingMinutesModal, setInMeetingMinutesModal] = useState(false); // 議事録系モーダル表示中
  const [showDeptMembers, setShowDeptMembers] = useState(() => readHomeOverlayParam() === 'deptMembers'); // 部門別メンバー一覧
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

  const _initialDrivePins = readDrivePinsCache();
  const [drivePins, setDrivePins] = useState<DrivePinHome[]>(_initialDrivePins);
  // ホームのピンや通知から Drive 画面を開くときの、開くファイル・フォルダ
  const [driveInitialItem, setDriveInitialItem] = useState<string | null>(null);

  // 議事録/部門メンバーのオーバーレイの開閉は openHomeOverlay の実 history エントリ
  // ＋ handlePopState で管理する（modalHistory マーカーには載せない）。
  // プッシュ通知からの支出伺い詳細ナビゲーション用
  const [initialExpenseId, setInitialExpenseId] = useState<string | null>(null);
  // チャットからのアンケートナビゲーション用
  const [initialSurveyId, setInitialSurveyId] = useState<string | null>(null);
  // 通知から開く日程調整
  const [initialSchedulePollId, setInitialSchedulePollId] = useState<string | null>(null);
  // 通知から開くメンバーのプロフィール・予定・案件・マニュアル・予算項目・収入報告・全体通知
  const [initialMember, setInitialMember] = useState<{ id: string; name: string } | null>(null);
  const [initialEventId, setInitialEventId] = useState<string | null>(null);
  const [initialProjectId, setInitialProjectId] = useState<string | null>(null);
  const [initialManualId, setInitialManualId] = useState<string | null>(null);
  const [initialBudgetId, setInitialBudgetId] = useState<string | null>(null);
  const [initialIncomeId, setInitialIncomeId] = useState<string | null>(null);
  const [pendingAnnouncementId, setPendingAnnouncementId] = useState<string | null>(null);
  // Google認証: 通知から開いたときの最初のタブ
  const [googleAuthTab, setGoogleAuthTab] = useState<GoogleAuthTab | undefined>(undefined);
  // Google認証が設定済みか (管理者以外は、未設定ならホーム・メニューに出さない)。端末に覚えて最初の表示に使う
  const googleAuthKey = `kw-google-auth-on:${organizationId}`;
  const [googleAuthOn, setGoogleAuthOn] = useState<boolean>(() => {
    try { return localStorage.getItem(`kw-google-auth-on:${organizationId}`) === '1'; } catch { return false; }
  });
  const rememberGoogleAuthOn = useCallback((on: boolean) => {
    setGoogleAuthOn(on);
    try { localStorage.setItem(googleAuthKey, on ? '1' : '0'); } catch { /* 保存できない環境では毎回確かめる */ }
  }, [googleAuthKey]);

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
    // 年度情報も読み直す
    reloadFiscal().catch(() => {});
    // 視覚的フィードバック (アイコン回転) は 1 秒で停止
    setTimeout(() => setIsRefreshing(false), 1000);
  }, [isRefreshing, reloadFiscal]);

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
    if (sub && ['accounting', 'survey', 'equipment', 'manual', 'members', 'settings', 'drive', 'googleAuth', 'schedule', 'line'].includes(sub)) {
      return sub as MoreSubView;
    }
    return null;
  });

  const [currentUserRole, setCurrentUserRole] = useState<'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager'>('member');
  const showGoogleAuth = currentUserRole === 'admin' || googleAuthOn;
  const { isIOSPWA, layoutHeight, isMobile, keyboardOpen } = useIOSPWA();
  // 幅 1024px 以上は PC 版の外枠(左メニューと上のバー)に切り替える
  const isPc = usePcLayout();
  // 画面全体に重ねて出す詳細・登録フォーム(.kw-full)を、PC では中央の窓として出すための目印
  useEffect(() => {
    document.documentElement.classList.toggle('pc-layout', isPc);
    return () => document.documentElement.classList.remove('pc-layout');
  }, [isPc]);

  // タブ変更時にURL更新
  const setActiveTab = useCallback((tab: TabType) => {
    setActiveTabState(tab);
    if (tab !== 'more') {
      setMoreSubViewState(null);
    }
    const url = new URL(window.location.href);
    url.searchParams.set('tab', tab);
    url.searchParams.delete('sub');
    url.searchParams.delete(HOME_OVERLAY_PARAM);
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
    url.searchParams.delete(HOME_OVERLAY_PARAM);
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
      const url = new URL(window.location.href);
      url.searchParams.set(HOME_OVERLAY_PARAM, which);
      window.history.pushState({ ...(window.history.state || {}), homeOverlay: which }, '', url.toString());
    } catch { /* ignore */ }
  }, []);
  // 議事録・部門別メンバーを閉じて別の画面へ行くとき (URL の overlay も消す)
  const closeHomeOverlays = useCallback(() => {
    setShowMeetingMinutes(false);
    setShowDeptMembers(false);
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has(HOME_OVERLAY_PARAM)) {
        url.searchParams.delete(HOME_OVERLAY_PARAM);
        const { homeOverlay: _drop, ...rest } = (window.history.state || {}) as Record<string, unknown>;
        window.history.replaceState(rest, '', url.toString());
      }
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
      const overlay = (event.state as { homeOverlay?: string } | null)?.homeOverlay
        ?? (event.state?.tab ? undefined : readHomeOverlayParam());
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
    const homeOverlay = readHomeOverlayParam();
    window.history.replaceState(homeOverlay ? { tab, sub, homeOverlay } : { tab, sub }, '', window.location.href);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  // 通知をタップしたとき (通知一覧・アプリの通知・ブラウザの通知・LINE のリンク) の画面遷移。
  // link は utils/notificationTarget.ts の resolveNotificationLink が決めた行き先
  const membersRef = useRef<{ id: string; name: string }[]>([]);
  const handleNotificationNavigation = useCallback((link: string, tap?: NotificationTap) => {
    // PC で重ねて出している議事録・部門別メンバーを閉じる(行き先が隠れないように)
    closeHomeOverlays();
    const colon = link.indexOf(':');
    const kind = colon >= 0 ? link.slice(0, colon) : link;
    const arg = colon >= 0 ? link.slice(colon + 1) : '';
    const openSub = (sub: MoreSubView) => { setActiveTabState('more'); setMoreSubView(sub); };
    switch (kind) {
      case 'home':
        setActiveTab('home');
        break;
      case 'board':
        if (arg) setBoardInitialPostId(arg);
        setActiveTab('board');
        break;
      case 'calendar':
        setActiveTab('calendar');
        break;
      case 'event':
        if (arg) setInitialEventId(arg);
        setActiveTab('calendar');
        break;
      case 'projects':
      case 'todo':
        setActiveTab('projects');
        break;
      case 'project':
        if (arg) setInitialProjectId(arg);
        setActiveTab('projects');
        break;
      case 'task':
        // タスクの詳細は案件の画面の上に開く (取得済みなら即、無ければタスク1件だけ取って開く)
        if (arg) { setSelectedTaskId(arg); setSelectedProjectId(null); }
        setActiveTab('projects');
        break;
      case 'members':
        openSub('members');
        break;
      case 'member': {
        const id = arg === 'me' || !arg ? userId : arg;
        const known = membersRef.current.find(m => m.id === id);
        const name = known?.name || (id === userId ? userName : (tap?.senderName || ''));
        setInitialMember({ id, name });
        openSub('members');
        break;
      }
      case 'accounting':
        if (arg) setInitialExpenseId(arg);
        openSub('accounting');
        break;
      case 'budget':
        if (arg) setInitialBudgetId(arg);
        openSub('accounting');
        break;
      case 'income':
        if (arg) setInitialIncomeId(arg);
        openSub('accounting');
        break;
      case 'survey':
        if (arg) setInitialSurveyId(arg);
        openSub('survey');
        break;
      case 'schedulePoll':
      case 'schedule':
        if (arg) setInitialSchedulePollId(arg);
        openSub('schedule');
        break;
      case 'manual':
        if (arg) setInitialManualId(arg);
        openSub('manual');
        break;
      case 'drive':
        // Drive の新着ファイルの通知。アプリ版では Drive を出さない
        if (!isNativeApp()) {
          setDriveInitialItem(arg || null);
          openSub('drive');
        }
        break;
      case 'googleAuth':
        setGoogleAuthTab(arg === 'records' || arg === 'roster' ? arg : undefined);
        openSub('googleAuth');
        break;
      case 'settings':
        if (arg === 'profile') setSettingsStartPage('profile');
        openSub('settings');
        break;
      case 'minutes':
        openHomeOverlay('meetingMinutes');
        break;
      case 'announcement':
        // 全体通知はホームの一覧から詳細を開く (一覧に無ければ取り直してから開く)
        setActiveTab('home');
        if (arg) setPendingAnnouncementId(arg);
        break;
      default:
        break;
    }
  }, [setActiveTab, setMoreSubView, closeHomeOverlays, openHomeOverlay, userId, userName]);

  // 預けられた通知のタップ (utils/notificationTarget.ts) を開く。
  // 団体の画面が出来た最初の描画の前 (useLayoutEffect) に開き、ホームを一度出してから移る遅れをなくす
  const openQueuedNotificationTap = useCallback(() => {
    const tap = takeNotificationTapFor(organizationId);
    if (!tap) return;
    const link = resolveNotificationLink(tap);
    if (link) handleNotificationNavigation(link, tap);
  }, [organizationId, handleNotificationNavigation]);
  useLayoutEffect(() => {
    openQueuedNotificationTap();
    window.addEventListener(NOTIFICATION_TAP_EVENT, openQueuedNotificationTap);
    return () => window.removeEventListener(NOTIFICATION_TAP_EVENT, openQueuedNotificationTap);
  }, [openQueuedNotificationTap]);

  // Google認証を離れたら、通知から開いたときのタブを忘れる (次に普通に開いたら「ログイン」から)
  useEffect(() => {
    if (moreSubView !== 'googleAuth') setGoogleAuthTab(undefined);
  }, [moreSubView]);

  // Google認証が設定済みかを確かめる (管理者以外。未設定ならホーム・メニューに出さない)
  useEffect(() => {
    if (currentUserRole === 'admin') return;
    let cancelled = false;
    (async () => {
      try {
        const supabase = createClient();
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) return;
        const r = await fetch(`https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/google-login/status`, {
          headers: { 'Authorization': `Bearer ${session.access_token}` },
        });
        if (!r.ok || cancelled) return;
        const j = await r.json().catch(() => null);
        if (j && typeof j.configured === 'boolean' && !cancelled) rememberGoogleAuthOn(j.configured);
      } catch { /* 確かめられないときは前回の結果のまま */ }
    })();
    return () => { cancelled = true; };
  }, [organizationId, currentUserRole, rememberGoogleAuthOn]);

  // 日程調整の回答ページで「ログイン」を押した人は、ログイン後にその回答ページへ戻す
  useEffect(() => {
    try {
      const t = sessionStorage.getItem(SCHEDULE_RETURN_KEY);
      if (t && /^[0-9a-f-]{36}$/i.test(t)) {
        sessionStorage.removeItem(SCHEDULE_RETURN_KEY);
        window.location.replace(`/s/${t}`);
      }
    } catch { /* 保存できない環境では何もしない */ }
  }, []);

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
  const [members, setMembers] = useState<Member[]>([]);
  membersRef.current = members;

  // メンバー一覧は団体を開いたときに一度取るだけだったため、新しいメンバーが加入しても
  // アプリを開き直すまでスケジュールの参加者などに出なかった。次のときにも取り直す:
  //  - 更新ボタン / 下に引いて更新 (appRefresh)
  //  - アプリに戻ってきたとき (前回から30秒以上たっていれば)
  //  - 「新メンバーが加入しました」の通知が届いたとき (通知は30秒ごとに確認している)
  //  - メンバー画面などが同じ一覧を取り直して端末の控えが書き換わったとき
  const applyMembersResult = useCallback((result: any) => {
    if (result?.currentUserRole) setCurrentUserRole(result.currentUserRole);
    if (Array.isArray(result?.members)) {
      setMembers(result.members.map((m: { id: string; name: string; role?: string; position?: string }) => ({
        id: m.id,
        name: m.name,
        role: m.role,
        position: m.position,
      })));
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const membersFetchedAtRef = useRef(0);
  const reloadMembers = useCallback(async () => {
    try {
      const { data: { session } } = await createClient().auth.getSession();
      if (!session?.access_token) return;
      membersFetchedAtRef.current = Date.now();
      await fetchSWR<any>(
        endpoints.organizationMembers(organizationId),
        { headers: { 'Authorization': `Bearer ${session.access_token}` } },
      ).then(applyMembersResult).catch(() => {});
    } catch (error) {
      console.error('Failed to fetch members:', error);
    }
  }, [organizationId, applyMembersResult]);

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
        membersFetchedAtRef.current = Date.now();
        await fetchSWR<any>(
          endpoints.organizationMembers(organizationId),
          init,
          {
            onCached: applyMembersResult,
            onFresh: applyMembersResult,
          }
        ).then(applyMembersResult).catch(() => {});

      } catch (error) {
        console.error('Failed to fetch members:', error);
      }
    };
    fetchMembersAndRole();
  }, [organizationId, applyMembersResult]);

  useEffect(() => {
    // 端末の控えが書き換わったら (この画面や他の画面が取り直したとき) すぐ反映する
    const unsub = subscribeToCacheUpdate<any>(endpoints.organizationMembers(organizationId), applyMembersResult);
    const onRefresh = () => { reloadMembers(); };
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - membersFetchedAtRef.current < 30000) return;
      reloadMembers();
    };
    window.addEventListener('appRefresh', onRefresh);
    window.addEventListener(MEMBERS_CHANGED_EVENT, onRefresh);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      unsub();
      window.removeEventListener('appRefresh', onRefresh);
      window.removeEventListener(MEMBERS_CHANGED_EVENT, onRefresh);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [organizationId, applyMembersResult, reloadMembers]);

  // 通知
  const [showNotifications, setShowNotifications] = useState(false);
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [notificationsLoading, setNotificationsLoading] = useState(false);

  const unreadBoardCount = notifications.filter(n => !n.read && (n.type === 'board_post' || n.type === 'board_comment')).length;
  const unreadTaskCount = notifications.filter(n => !n.read && (n.type === 'task_assigned' || n.type === 'task_comment')).length;
  const unreadSurveyCount = notifications.filter(n => !n.read && n.type === 'survey').length;

  const [accountingBadgeCount, setAccountingBadgeCount] = useState(0);

  // プロフィールの登録で済んでいない項目 (ふりがな・学科・学年・LINE連携)。
  // 設定で保存・連携すると端末の控えが書き換わり、すぐ消える
  const [profileData, setProfileData] = useState<any>(() => getCached<any>(profileEndpoint())?.data ?? null);
  const [lineStatus, setLineStatus] = useState<any>(() => getCached<any>(lineStatusEndpoint())?.data ?? null);
  const setupMissing: ProfileSetupItem[] = useMemo(() => profileSetupMissing(profileData, lineStatus), [profileData, lineStatus]);
  // 「プロフィールの登録」(ふりがな・学科・学年) と「LINE連携」は別々の項目として出す
  const profileMissing = useMemo(() => setupMissing.filter(i => i.page === 'profile'), [setupMissing]);
  const lineMissing = setupMissing.some(i => i.key === 'line');
  // 学年が繰り上がったお知らせ (アカウントごとに1回。閉じるとサーバーに「見た」を残す)
  const [gradePromotion, setGradePromotion] = useState<GradePromotion | null>(null);
  const gradeSeenRef = useRef<number>(0);
  useEffect(() => {
    const g = pendingGradePromotion(profileData);
    setGradePromotion(g && g.year !== gradeSeenRef.current ? g : null);
  }, [profileData]);
  const closeGradePromotion = (openProfile: boolean) => {
    const g = gradePromotion;
    setGradePromotion(null);
    if (!g) return;
    gradeSeenRef.current = g.year;
    // 端末の控えからも消す (次に開いたときに出し直さない)
    const cur = getCached<any>(profileEndpoint())?.data;
    if (cur && typeof cur === 'object') writeCache(profileEndpoint(), { ...cur, gradePromotion: null });
    (async () => {
      try {
        const { data: { session } } = await createClient().auth.getSession();
        if (!session) return;
        await fetch(endpoints.gradePromotionSeen(), {
          method: 'POST', headers: { Authorization: `Bearer ${session.access_token}` },
        });
      } catch { /* 次に開いたときにもう一度出る */ }
    })();
    if (openProfile) { setSettingsStartPage('profile'); setMoreSubView('settings'); }
  };
  const inSettings = activeTab === 'more' && moreSubView === 'settings';
  useEffect(() => {
    if (inSettings) return;
    const urls = [profileEndpoint(), lineStatusEndpoint()];
    const setters = [setProfileData, setLineStatus];
    const unsubs = urls.map((u, i) => subscribeToCacheUpdate<any>(u, (d) => setters[i](d)));
    (async () => {
      try {
        const { data: { session } } = await createClient().auth.getSession();
        if (!session) return;
        const init = { headers: { Authorization: `Bearer ${session.access_token}` } };
        await Promise.all(urls.map((u, i) => fetchSWR<any>(u, init).then((d) => { if (d?.success) setters[i](d); }).catch(() => {})));
      } catch { /* 取れないときは出さない */ }
    })();
    return () => unsubs.forEach((f) => f());
    // 設定を閉じたときにも取り直す (LINE連携などを済ませた直後)
  }, [userId, inSettings]);

  // 会計のバッジ件数。以前はタブを切り替えるたびに取り直していた (1日に数百回) ので、
  // 団体が変わったとき・会計の画面から出たとき (承認や決算をした直後) ・前回から1分以上たったときだけ取り直す。
  // 支出伺いの新しい通知 (expense_*) が届いたら 1 分を待たずに取り直す (通知は 30 秒ごとに確認している)
  const accountingCountsFetchedRef = useRef<{ org: string; at: number } | null>(null);
  const wasInAccountingRef = useRef(false);
  const [accountingCountsRefreshKey, setAccountingCountsRefreshKey] = useState(0);
  const lastAccountingRefreshKeyRef = useRef(0);
  const viewingAccounting = activeTab === 'more' && moreSubView === 'accounting';
  useEffect(() => {
    const leftAccounting = wasInAccountingRef.current && !viewingAccounting;
    wasInAccountingRef.current = viewingAccounting;
    const newExpenseNotification = lastAccountingRefreshKeyRef.current !== accountingCountsRefreshKey;
    lastAccountingRefreshKeyRef.current = accountingCountsRefreshKey;
    const last = accountingCountsFetchedRef.current;
    const fresh = !!last && last.org === organizationId && Date.now() - last.at < 60_000;
    if (fresh && !leftAccounting && !newExpenseNotification) return;
    accountingCountsFetchedRef.current = { org: organizationId, at: Date.now() };
    const fetchAccountingCounts = async () => {
      try {
        const supabase = createClient();
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) { accountingCountsFetchedRef.current = null; return; }
        const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/accounting/${organizationId}`;
        const response = await fetch(`${apiBase}/expense-counts`, {
          headers: { 'Authorization': `Bearer ${session.access_token}` },
        });
        if (response.ok) {
          const data = await response.json();
          setAccountingBadgeCount((data.mySettlementPendingCount || 0) + (data.pendingApprovalCount || 0));
        } else {
          accountingCountsFetchedRef.current = null; // 失敗したら次の切り替えでもう一度取る
        }
      } catch (error) {
        accountingCountsFetchedRef.current = null;
        console.error('Fetch accounting counts error:', error);
      }
    };
    fetchAccountingCounts();
  }, [organizationId, activeTab, viewingAccounting, accountingCountsRefreshKey]);

  // アンケートはリンク回答に統一したため、未回答バッジは表示しない
  const moreBadgeCount = accountingBadgeCount;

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
      // 前回の確認のあとに届いた未読の支出伺いの通知があれば、会計のバッジ件数を取り直す
      // (最初の取得では比べる相手がないので何もしない。バッジは別に取得している)
      const seen = seenNotificationIdsRef.current;
      if (seen && (data || []).some((n: any) => !seen.has(n.id) && !n.is_read && typeof n.type === 'string' && n.type.startsWith('expense_'))) {
        setAccountingCountsRefreshKey((k) => k + 1);
      }
      // 新しいメンバーが加入した通知が届いたら、メンバー一覧と予定 (全員参加の予定の参加者が増えている) を取り直す
      if (seen && (data || []).some((n: any) => !seen.has(n.id) && n.type === 'new_member')) {
        try { window.dispatchEvent(new CustomEvent(MEMBERS_CHANGED_EVENT)); } catch { /* noop */ }
      }
      seenNotificationIdsRef.current = new Set((data || []).map((n: any) => n.id));
      setNotifications((data || []).map((n: any) => ({
        id: n.id, type: n.type, title: n.title, description: n.message,
        timestamp: new Date(n.created_at), read: n.is_read, sender: n.sender_name,
        link: n.link, relatedId: n.related_id, senderId: n.sender_id,
      })));
    } catch (error) {
      console.error('Failed to fetch notifications:', error);
    } finally {
      setNotificationsLoading(false);
    }
  };

  const seenNotificationIdsRef = useRef<Set<string> | null>(null);
  useEffect(() => {
    seenNotificationIdsRef.current = null; // 団体が変わったら比べ直さない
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
  // リアクションは匿名。件数は集計 RPC から、自分が押したかは自分の行だけを取得して判定する。
  // announcementId ごとの { emoji: 件数 }
  const [reactionCounts, setReactionCounts] = useState<Record<string, Record<string, number>>>({});
  // 自分が押したリアクション（`${announcementId}:${emoji}` の集合）
  const [myReactionKeys, setMyReactionKeys] = useState<Set<string>>(new Set());
  const [reactionsLoading, setReactionsLoading] = useState(false);
  const [reactingKey, setReactingKey] = useState<string | null>(null);
  // 通知ごとの絵文字の並び（開いたときに件数順で決め、押しても位置が動かないようにする）
  const [reactionOrder, setReactionOrder] = useState<Record<string, string[]>>({});
  const [showReactionPicker, setShowReactionPicker] = useState(false);
  // 管理者向け既読状況（詳細モーダル内）
  const [readStatus, setReadStatus] = useState<AnnouncementReadStatus | null>(null);
  const [readStatusLoading, setReadStatusLoading] = useState(false);
  const [readStatusTab, setReadStatusTab] = useState<'read' | 'unread'>('read');
  const readSearch = useMemberSearch(organizationId);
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

  // silent: Realtime 起因の裏更新。表示中の一覧をスピナーや古いキャッシュで置き換えず、
  //         取得結果だけを差し替える (通知が動くたびに一覧が点滅しないようにする)。
  const fetchAnnouncements = async (includePending = false, opts?: { silent?: boolean }) => {
    try {
      if (!opts?.silent) {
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
    readSearch.setQuery('');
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
  // リアクションはホーム一覧に出さないので、ここでは取得しない（詳細を開いたときだけ取る）。
  const fetchAnnouncementReads = useCallback(async () => {
    const ids = announcementIdsKey ? announcementIdsKey.split(',') : [];
    if (ids.length === 0) {
      setAnnouncementReadRows([]);
      return;
    }
    try {
      const supabase = createClient();
      const readsRes = await supabase.from('announcement_reads')
        .select('announcement_id, user_id')
        .eq('organization_id', organizationId)
        .in('announcement_id', ids);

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

    } catch (error) {
      console.error('Failed to fetch announcement reads:', error);
    }
  }, [announcementIdsKey, organizationId, userId, markAnnouncementsReadOnServer]);

  useEffect(() => { fetchAnnouncementReads(); }, [fetchAnnouncementReads]);

  // 詳細モーダル用のリアクション取得。件数は集計 RPC、自分が押したかは自分の行から判定する。
  const fetchAnnouncementReactions = useCallback(async (announcementId: string) => {
    setReactionsLoading(true);
    try {
      const supabase = createClient();
      const [countsRes, mineRes] = await Promise.all([
        // 件数だけを返す SECURITY DEFINER RPC（誰が押したかは返らない）
        supabase.rpc('announcement_reaction_counts', { p_announcement_ids: [announcementId] }),
        // 自分が押した分だけ（RLS でも自分の行しか見えない）
        supabase.from('announcement_reactions')
          .select('emoji')
          .eq('announcement_id', announcementId)
          .eq('user_id', userId),
      ]);

      if (countsRes.error) {
        console.error('Failed to fetch announcement reaction counts:', countsRes.error);
      } else {
        const byEmoji: Record<string, number> = {};
        (countsRes.data || []).forEach((row: { emoji: string; cnt: number }) => {
          byEmoji[row.emoji] = Number(row.cnt);
        });
        setReactionCounts(prev => ({ ...prev, [announcementId]: byEmoji }));
        const mineForOrder = new Set<string>((mineRes.data || []).map((row: { emoji: string }) => row.emoji));
        setReactionOrder(prev => ({ ...prev, [announcementId]: orderReactionEmojis(byEmoji, mineForOrder, { alwaysQuick: true }) }));
      }

      if (mineRes.error) {
        console.error('Failed to fetch my announcement reactions:', mineRes.error);
      } else {
        const mine = new Set((mineRes.data || []).map((row: { emoji: string }) => row.emoji));
        setMyReactionKeys(prev => {
          const next = new Set([...prev].filter(k => !k.startsWith(`${announcementId}:`)));
          mine.forEach(emoji => next.add(`${announcementId}:${emoji}`));
          return next;
        });
      }
    } catch (error) {
      console.error('Failed to fetch announcement reactions:', error);
    } finally {
      setReactionsLoading(false);
    }
  }, [userId]);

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
  const fetchAnnouncementReadsRef = useRef(fetchAnnouncementReads);
  fetchAnnouncementReadsRef.current = fetchAnnouncementReads;
  // Realtime からの再取得はデバウンスする（自分の楽観的更新を巻き戻さないための猶予も兼ねる）
  const metaRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleAnnouncementReadsRefresh = useCallback(() => {
    if (metaRefreshTimerRef.current) clearTimeout(metaRefreshTimerRef.current);
    metaRefreshTimerRef.current = setTimeout(() => {
      metaRefreshTimerRef.current = null;
      fetchAnnouncementReadsRef.current();
    }, 600);
  }, []);
  // 全体通知本体の Realtime 再取得も少し散らす。Realtime チャンネルが正しく動くように
  // なった (useDashboardRealtime のチャンネル名衝突修正) ため、通知の投稿/承認時に
  // 団体全員が同時に /announcements を叩いて Edge Function を詰まらせないようにする。
  const fetchAnnouncementsRef = useRef(fetchAnnouncements);
  fetchAnnouncementsRef.current = fetchAnnouncements;
  const announcementsRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleAnnouncementsRefresh = useCallback((includePending: boolean) => {
    if (announcementsRefreshTimerRef.current) return; // 予約済み
    announcementsRefreshTimerRef.current = setTimeout(() => {
      announcementsRefreshTimerRef.current = null;
      fetchAnnouncementsRef.current(includePending, { silent: true });
    }, 300 + Math.random() * 1500);
  }, []);
  useEffect(() => () => {
    if (metaRefreshTimerRef.current) clearTimeout(metaRefreshTimerRef.current);
    if (announcementsRefreshTimerRef.current) clearTimeout(announcementsRefreshTimerRef.current);
  }, []);

  // 通知ID+絵文字 → 件数 / 自分が押したか（誰が押したかは持たない = 匿名）
  const getReactionEntry = useCallback((announcementId: string, emoji: string) => ({
    count: reactionCounts[announcementId]?.[emoji] || 0,
    mine: myReactionKeys.has(`${announcementId}:${emoji}`),
  }), [reactionCounts, myReactionKeys]);

  // 件数の楽観的更新（delta は +1 / -1）
  const bumpReactionCount = useCallback((announcementId: string, emoji: string, delta: number) => {
    setReactionCounts(prev => ({
      ...prev,
      [announcementId]: { ...(prev[announcementId] || {}), [emoji]: Math.max(0, (prev[announcementId]?.[emoji] || 0) + delta) },
    }));
  }, []);

  const toggleAnnouncementReaction = async (announcementId: string, emoji: string) => {
    if (reactingKey || !isReactionEmoji(emoji)) return;
    const key = `${announcementId}:${emoji}`;
    const willReact = !myReactionKeys.has(key);
    if (willReact && [...myReactionKeys].filter(k => k.startsWith(`${announcementId}:`)).length >= MAX_REACTIONS_PER_USER) {
      alert(`1つの通知に付けられるリアクションは${MAX_REACTIONS_PER_USER}種類までです`);
      return;
    }
    if (willReact) rememberEmoji(emoji);
    setReactingKey(key);
    // 楽観的更新
    setMyReactionKeys(prev => {
      const next = new Set(prev);
      if (willReact) next.add(key); else next.delete(key);
      return next;
    });
    bumpReactionCount(announcementId, emoji, willReact ? 1 : -1);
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
      setMyReactionKeys(prev => {
        const next = new Set(prev);
        if (willReact) next.delete(key); else next.add(key);
        return next;
      });
      bumpReactionCount(announcementId, emoji, willReact ? -1 : 1);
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
      fetchAnnouncementReadsRef.current();
      fetchDrivePins();
    };
    window.addEventListener('appRefresh', onRefresh);
    return () => window.removeEventListener('appRefresh', onRefresh);
  }, [currentUserRole]);

  // Gmail 機能は廃止した。以前の版が端末に残したメールの件名・冒頭文を消しておく
  useEffect(() => {
    try {
      const stale: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && (k.startsWith('kw-gmail-') || k.startsWith('kw-home-gmail-today:'))) stale.push(k);
      }
      stale.forEach(k => localStorage.removeItem(k));
    } catch { /* ignore */ }
  }, []);

  // Drive ピン留め一覧 (ホーム画面のカード用。ピンは自分だけのもの)。アプリ版では Drive を出さない
  const fetchDrivePins = useCallback(async () => {
    if (isNativeApp()) return;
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
      // 連携している団体では、Drive で直接追加された新着ファイルの確認も頼む (サーバー側で 10 分に 1 回まで)
      if (json.configured) requestDriveNewFilesCheck(organizationId);
    } catch (e) {
      // 連携未設定や Drive 設定なしの団体では呼んでも害がないが
      // ネットワーク例外も握り潰す (ホーム表示の補助機能なので)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [organizationId]);

  useEffect(() => {
    fetchDrivePins();
    const onChanged = () => { fetchDrivePins(); };
    window.addEventListener('kw-drive-pins-changed', onChanged);
    return () => window.removeEventListener('kw-drive-pins-changed', onChanged);
  }, [fetchDrivePins]);

  // Realtime: 全体通知の即時反映
  // 新規 INSERT / UPDATE / DELETE が発生したらフルリストを再取得
  // (承認状態や所属チェックの判定をサーバー側に委ねるため fetch は維持)
  useDashboardRealtime({
    enabled: !!userId,
    userId,
    organizationId,
    onAnnouncementChange: () => {
      scheduleAnnouncementsRefresh(currentUserRole === 'admin');
    },
    onAnnouncementMetaChange: () => {
      // 他メンバーのリアクション/既読を反映（RLS が効くので届く行だけが対象）。
      // 連打や複数人の同時操作でクエリが飽和しないよう少しまとめてから取りに行く。
      scheduleAnnouncementReadsRefresh();
    },
  });

  const handleOpenAnnouncementDetail = (announcement: Announcement) => {
    setShowAnnouncementDetail(announcement);
    setReadStatusTab('read');
    // リアクションは詳細でしか使わないので、開いたときに取得する
    if (announcement.is_approved) fetchAnnouncementReactions(announcement.id);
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

  // 通知から開く全体通知: 一覧にあればすぐ開く。無ければ (届いたばかり・承認待ち) 1回だけ取り直して開く
  const announcementRetryRef = useRef<string | null>(null);
  useEffect(() => {
    if (!pendingAnnouncementId) return;
    const found = announcements.find(a => a.id === pendingAnnouncementId);
    if (found) {
      setPendingAnnouncementId(null);
      announcementRetryRef.current = null;
      handleOpenAnnouncementDetail(found);
      return;
    }
    if (announcementsLoading) return;
    if (announcementRetryRef.current === pendingAnnouncementId) {
      // 取り直しても無い (取り消された・見る権限が無い) ときは、ホームのままにする
      setPendingAnnouncementId(null);
      announcementRetryRef.current = null;
      return;
    }
    announcementRetryRef.current = pendingAnnouncementId;
    setAnnouncementsLoading(true);
    fetchAnnouncements(currentUserRole === 'admin', { silent: true });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingAnnouncementId, announcements, announcementsLoading]);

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

  const handleDeleteNotification = async (id: string) => {
    // 失敗時に戻せるよう、先に画面から消してから サーバーへ反映する
    const previous = notifications;
    setNotifications(prev => prev.filter(n => n.id !== id));
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) throw new Error('no session');
      const res = await fetch(`https://${projectId}.supabase.co/functions/v1/make-server-04680042/notifications/${id}`, {
        method: 'DELETE', headers: { 'Authorization': `Bearer ${session.access_token}` },
      });
      if (!res.ok) throw new Error(`status ${res.status}`);
    } catch (error) {
      console.error('Failed to delete notification:', error);
      setNotifications(previous);
      alert('通知の削除に失敗しました。通信状況を確認してもう一度お試しください。');
    }
  };

  const handleNotificationClick = (notification: Notification) => {
    const link = resolveNotificationLink({
      link: notification.link, type: notification.type, relatedId: notification.relatedId,
      senderId: notification.senderId, senderName: notification.sender,
    });
    if (link) handleNotificationNavigation(link, { senderName: notification.sender });
    setShowNotifications(false);
  };

  const unreadCount = notifications.filter(n => !n.read).length;

  // タブ定義(新デザイン: ホーム / ボード / スケジュール / 会計 / メニュー)。
  // 会計は「メニュー内の機能(moreSubView)」のまま、下タブから直接開けるようにしている。
  // 案件(旧プロジェクトタブ)はホームとメニューの「機能」から開く
  type NavKey = 'home' | 'board' | 'calendar' | 'accounting' | 'more';
  const inAccounting = activeTab === 'more' && moreSubView === 'accounting';
  const currentNav: NavKey | null = inAccounting ? 'accounting' : activeTab === 'projects' ? null : activeTab;
  const tabs: { id: NavKey; label: string; icon: typeof Home; badge: number }[] = [
    { id: 'home', label: 'ホーム', icon: Home, badge: 0 },
    { id: 'board', label: 'ボード', icon: Newspaper, badge: unreadBoardCount },
    { id: 'calendar', label: 'スケジュール', icon: Calendar, badge: 0 },
    { id: 'accounting', label: '会計', icon: Wallet, badge: accountingBadgeCount },
    { id: 'more', label: 'メニュー', icon: LayoutGrid, badge: unreadTaskCount },
  ];

  // ホームとメニューに並べる機能の入口
  const featureTiles = [
    { key: 'accounting', label: '会計', icon: Wallet, badge: accountingBadgeCount, onClick: () => setMoreSubView('accounting') },
    { key: 'projects', label: '案件', icon: Folder, badge: unreadTaskCount, onClick: () => setActiveTab('projects') },
    { key: 'minutes', label: '議事録', icon: FileText, badge: 0, onClick: () => openHomeOverlay('meetingMinutes') },
    { key: 'survey', label: 'アンケート', icon: ClipboardList, badge: 0, onClick: () => setMoreSubView('survey') },
    { key: 'schedule', label: '日程調整', icon: Clock, badge: 0, onClick: () => setMoreSubView('schedule') },
    { key: 'equipment', label: '備品', icon: Package, badge: 0, onClick: () => setMoreSubView('equipment') },
    { key: 'manual', label: 'マニュアル', icon: BookOpen, badge: 0, onClick: () => setMoreSubView('manual') },
    // 部門が1つ以上登録されている団体だけ
    ...(hasDepartments ? [{ key: 'deptMembers', label: '部門別メンバー', icon: Users, badge: 0, onClick: () => openHomeOverlay('deptMembers') }] : []),
  ];

  const handleTabChange = (tab: NavKey) => {
    if (tab === 'accounting') {
      if (!inAccounting) setMoreSubView('accounting');
      return;
    }
    if (tab === 'more' && activeTab === 'more') {
      // 既に「メニュー」タブの場合、サブビューをクリアしてメニューに戻る
      setMoreSubView(null);
      return;
    }
    // 会計を開いたまま別のタブへ移るときは、会計を閉じてから切り替える
    if (moreSubView) setMoreSubViewState(null);
    setActiveTab(tab);
  };

  // PC 版の左メニューの行き先を、今の画面の状態(タブ・機能・重ねて出す画面)に読み替える
  const pcActive: PcNavKey | null =
    showMeetingMinutes ? 'minutes'
    : showDeptMembers ? 'deptMembers'
    : activeTab === 'more' ? (moreSubView as PcNavKey | null)
    : activeTab;
  const pcGo = (key: PcNavKey) => {
    if (key === pcActive) {
      // 開いている機能をもう一度押したら、その機能の一覧へ戻す (対応している機能だけが受け取る)
      window.dispatchEvent(new CustomEvent('kw-nav-reselect', { detail: key }));
      return;
    }
    if (key === 'minutes') { openHomeOverlay('meetingMinutes'); return; }
    if (key === 'deptMembers') { openHomeOverlay('deptMembers'); return; }
    closeHomeOverlays();
    if (key === 'home' || key === 'board' || key === 'calendar' || key === 'projects') {
      if (moreSubView) setMoreSubViewState(null);
      setActiveTab(key);
      return;
    }
    setMoreSubView(key);
  };

  // 共通ヘッダーの部品(会計の一覧でも同じものを使う)
  // 団体名を押すと、すぐ下に所属団体の一覧が開いてその場で切り替わる (PC 版の左上と同じ中身)
  const orgSwitchButton = (
    <>
            <OrgSwitchDropdown
              organizationName={organizationName}
              organizationId={organizationId}
              organizations={organizations ?? []}
              onSwitchOrganization={(id) => { if (onSwitchOrganization) onSwitchOrganization(id); else onBackToOrganizationSelector(); }}
              onOpenOrganizationSelector={onBackToOrganizationSelector}
            />
            <span style={{ flex: 1 }} />
    </>
  );
  const headerActions = (
    <>
          {/* 年度 (どの画面からでも切り替えられる。サーバーが年度に対応しているときだけ出す) */}
          {fiscal.available && fiscal.viewYear !== null && (
            <button
              className={`kw-chip${fiscal.isPast ? ' is-on' : ''}`}
              style={{ height: 36, padding: '0 12px', background: fiscal.isPast ? undefined : 'var(--kw-surface)' }}
              onClick={openFiscalYear}
              aria-label={`年度を切り替える（いまは${fiscal.viewYear}年度）`}
            >
              {fiscal.viewYear}年度
            </button>
          )}
          <button className="kw-icon-btn" onClick={handleRefresh} disabled={isRefreshing} aria-label="最新の状態に更新">
            <RefreshCw className={isRefreshing ? 'animate-spin' : ''} />
          </button>
          <button className="kw-icon-btn" onClick={() => setShowNotifications(true)} aria-label={unreadCount > 0 ? `通知 ${unreadCount}件` : '通知'}>
            <Bell />
            {unreadCount > 0 && <span className="kw-dot" />}
          </button>
    </>
  );

  // ホームの部品。スマホは縦に1列、PC は左に出席・やること・全体通知、右にメールと Drive を並べる
  const homeTodo = (unreadTaskCount > 0 || accountingBadgeCount > 0 || profileMissing.length > 0 || lineMissing) && (
                <div className="kw" style={{ background: 'transparent', overflow: 'visible' }}>
                  <section className="kw-sec">
                    <div className="kw-sec-h"><h2>やること</h2></div>
                    <div className="kw-stats">
                      {unreadTaskCount > 0 && (
                        <button className="kw-stat" style={{ textAlign: 'left', background: 'var(--kw-surface)', padding: '16px 18px' }} onClick={() => setActiveTab('projects')}>
                          <span>タスク</span><b>{unreadTaskCount}<small>件</small></b>
                        </button>
                      )}
                      {accountingBadgeCount > 0 && (
                        <button className="kw-stat" style={{ textAlign: 'left', background: 'var(--kw-surface)', padding: '16px 18px' }} onClick={() => setMoreSubView('accounting')}>
                          <span>支出伺い</span><b>{accountingBadgeCount}<small>件</small></b>
                        </button>
                      )}
                      {profileMissing.length > 0 && (
                        <button
                          className="kw-stat"
                          style={{ textAlign: 'left', background: 'var(--kw-surface)', padding: '16px 18px' }}
                          onClick={() => { setSettingsStartPage('profile'); setMoreSubView('settings'); }}
                          aria-label={`プロフィールの登録 ${profileMissing.length}件（${profileMissing.map(i => i.label).join('、')}）`}
                        >
                          <span>プロフィールの登録</span><b>{profileMissing.length}<small>件</small></b>
                        </button>
                      )}
                      {lineMissing && (
                        <button
                          className="kw-stat"
                          style={{ textAlign: 'left', background: 'var(--kw-surface)', padding: '16px 18px' }}
                          onClick={() => { setLineStartPage('link'); setMoreSubView('line'); }}
                          aria-label="LINE連携がまだです"
                        >
                          <span>LINE連携</span><b style={{ fontSize: 22 }}>未連携</b>
                        </button>
                      )}
                    </div>
                  </section>
                </div>
              );
  const homeDrive = !isNativeApp() && drivePins.length > 0 && (
                <section className="kw-sec">
                  <div className="kw-sec-h">
                    <h2>Google Drive</h2>
                    <button className="kw-btn is-text" style={{ margin: '-8px -4px -8px 0' }} onClick={() => { setDriveInitialItem(null); setMoreSubView('drive'); }}>
                      Drive を開く
                    </button>
                  </div>
                  <div className="kw-group">
                    {drivePins.map((p) => {
                      const isFolder = p.mimeType === 'application/vnd.google-apps.folder';
                      return (
                        <button
                          key={p.id}
                          className="kw-row"
                          style={{ width: '100%', textAlign: 'left' }}
                          onClick={() => { setDriveInitialItem(p.id); setMoreSubView('drive'); }}
                        >
                          <span className={`kw-ic${isFolder ? ' is-p' : ''}`}>{isFolder ? <Folder /> : <FileText />}</span>
                          <span className="kw-row-main">
                            <b className="kw-ellip">{p.name}</b>
                            <span>{isFolder ? 'フォルダ' : 'ファイル'}</span>
                          </span>
                          <ChevronRight className="kw-chev" />
                        </button>
                      );
                    })}
                  </div>
                </section>
              );
  const homeAnnouncements = (
                <section className="kw-sec">
                  <div className="kw-sec-h">
                    <h2>全体通知</h2>
                    <button className="kw-btn is-text" style={{ margin: '-8px -4px -8px 0' }} onClick={() => setShowAddAnnouncementModal(true)}>
                      <Plus />追加
                    </button>
                  </div>
                  {announcementsLoading ? (
                    <div className="kw-card" style={{ alignItems: 'center' }}>
                      <Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} />
                    </div>
                  ) : (
                    <div className="kw-group">
                      {announcements.filter(a => a.is_approved).length === 0 && (
                        <div className="kw-row"><span className="kw-row-main"><span>通知はありません</span></span></div>
                      )}
                      {announcements.filter(a => a.is_approved).map(announcement => {
                        const readCount = announcementReadCounts[announcement.id] || 0;
                        return (
                          <button key={announcement.id} className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => handleOpenAnnouncementDetail(announcement)}>
                            {/* 通知の色は左の細い線で出す (丸だと右の未読の印と見分けにくいため)。未読だけ件名を太字にする */}
                            <span className={`kw-color-bar ${getColorClass(announcement.color)}`} />
                            <span className="kw-row-main">
                              <b className="kw-ellip" style={readAnnouncementIds.has(announcement.id) ? { fontWeight: 500 } : { fontWeight: 700 }}>{announcement.title}</b>
                              <span>
                                {formatAnnouncementTime(announcement.created_at)}
                                {/* 既読人数は管理者のみ */}
                                {currentUserRole === 'admin' && ` ・ 既読 ${readCount}`}
                              </span>
                            </span>
                            {!readAnnouncementIds.has(announcement.id) && <span className="kw-unread" aria-label="未読" />}
                          </button>
                        );
                      })}
                      {currentUserRole === 'admin' && pendingCount > 0 && (
                        <button className="kw-row" style={{ width: '100%', textAlign: 'left', minHeight: 52 }} onClick={() => setShowPendingAnnouncements(!showPendingAnnouncements)}>
                          <span className="kw-row-main"><b style={{ color: 'var(--kw-wait)' }}>承認待ち</b></span>
                          <span className="kw-badge">{pendingCount}</span>
                          <ChevronRight className="kw-chev" style={showPendingAnnouncements ? { transform: 'rotate(90deg)' } : undefined} />
                        </button>
                      )}
                      {showPendingAnnouncements && currentUserRole === 'admin' && announcements.filter(a => !a.is_approved).map(announcement => (
                        <div key={announcement.id} className="kw-row">
                          <span className={`kw-color-bar ${getColorClass(announcement.color)}`} />
                          <button className="kw-row-main" style={{ textAlign: 'left' }} onClick={() => handleOpenAnnouncementDetail(announcement)}>
                            <b className="kw-ellip">{announcement.title}</b>
                            <span>{announcement.created_by_name}</span>
                          </button>
                          <button className="kw-btn is-secondary is-sm" onClick={() => handleRejectAnnouncement(announcement.id)}>却下</button>
                          <button className="kw-btn is-tonal is-sm" onClick={() => handleApproveAnnouncement(announcement.id)}>承認</button>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
  );
  const homeFeatures = (
                <section className="kw-sec">
                  <div className="kw-sec-h">
                    <h2>機能</h2>
                    <button className="kw-more" onClick={() => setActiveTab('more')}>すべて見る<ChevronRight /></button>
                  </div>
                  <div className="kw-card">
                    <div className="kw-grid">
                      {/* メニューでは「Google連携」の欄にあるので、Google認証はホームの一覧にだけ足す */}
                      {[...featureTiles.filter(t => t.key !== 'accounting'), ...(showGoogleAuth ? [{ key: 'googleAuth', label: 'Google認証', icon: KeyRound, badge: 0, onClick: () => setMoreSubView('googleAuth') }] : [])].map(t => (
                        <button key={t.key} className="kw-tile" onClick={t.onClick}>
                          <span className="kw-tile-ic"><t.icon /></span>
                          {t.label}
                          {t.badge > 0 && <span className="kw-badge">{t.badge > 99 ? '99+' : t.badge}</span>}
                        </button>
                      ))}
                    </div>
                  </div>
                </section>
  );

  return (
    <>
    {isPc && (
      <>
        <PcSidebar
          organizationName={organizationName}
          organizationId={organizationId}
          organizations={organizations ?? []}
          active={pcActive}
          onNavigate={pcGo}
          onSwitchOrganization={(id) => { if (onSwitchOrganization) onSwitchOrganization(id); else onBackToOrganizationSelector(); }}
          onOpenOrganizationSelector={onBackToOrganizationSelector}
          badges={{ board: unreadBoardCount, accounting: accountingBadgeCount, projects: unreadTaskCount }}
          isAdmin={currentUserRole === 'admin'}
          hasDepartments={hasDepartments}
          showGoogleAuth={showGoogleAuth}
        />
        <PcTopbar
          userName={userName}
          fiscalYear={fiscal.available && fiscal.viewYear !== null ? { year: fiscal.viewYear, isPast: fiscal.isPast } : null}
          onOpenFiscalYear={openFiscalYear}
          onRefresh={handleRefresh}
          isRefreshing={isRefreshing}
          unreadCount={unreadCount}
          onOpenNotifications={() => setShowNotifications(true)}
          onOpenSettings={() => pcGo('settings')}
          onLogout={handleLogoutClick}
        />
      </>
    )}
    {/* PC 版では左メニューと上のバーの分だけ内側に寄せる。transform を付けると、この中の
        「画面いっぱい(fixed inset-0)」の各機能が、この枠の中だけに広がるようになる */}
    <div
      data-app-shell="dashboard"
      data-tab={activeTab}
      className="fixed inset-0 flex flex-col"
      style={isPc
        ? { top: 72, left: 272, transform: 'translateZ(0)', backgroundColor: 'var(--t-bg, #F3F4F6)' }
        : { height: isMobile ? `${layoutHeight}px` : '100dvh', backgroundColor: 'var(--t-bg, #F3F4F6)' }}
    >
      {/* 共通ヘッダー(新デザイン)。メニューでは画面名、それ以外は団体名(押すと団体の切り替え) */}
      {/* 団体名のメニューがヘッダーの下へ開くので、はみ出しを切らずに本文より手前に置く */}
      <div className="kw flex-shrink-0" style={isPc ? { display: 'none' } : { overflow: 'visible', zIndex: 20 }}>
        <header className="kw-top">
          {activeTab === 'more' ? (
            <h1>メニュー</h1>
          ) : orgSwitchButton}
          {headerActions}
        </header>
      </div>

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
            {isPc ? (
              <div className="pc-home">
                <h1 className="pc-home-title">ホーム</h1>
                <div className="pc-home-cols">
                  <div className="pc-home-main">
                    <AttendanceSection organizationId={organizationId} currentUserId={userId} userRole={currentUserRole} />
                    {homeTodo}
                    <div className="kw" style={{ background: 'transparent', overflow: 'visible' }}>{homeAnnouncements}</div>
                  </div>
                  {homeDrive && (
                    <aside className="pc-home-side">
                      {homeDrive}
                    </aside>
                  )}
                </div>
              </div>
            ) : (
            <div className="px-4 py-4 space-y-4">
              {/* 出席機能（全団体共通） */}
              <AttendanceSection organizationId={organizationId} currentUserId={userId} userRole={currentUserRole} />
              {/* 機能の入口は出席のすぐ下(開催中のイベントが無いときは一番上) */}
              <div className="kw" style={{ background: 'transparent', overflow: 'visible' }}>
                {homeFeatures}
              </div>
              {homeTodo}
              {homeDrive}
              <div className="kw" style={{ background: 'transparent', overflow: 'visible' }}>
                {homeAnnouncements}
              </div>
            </div>
            )}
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
            isActive={activeTab === 'board' && !showMeetingMinutes && !showDeptMembers}
            fiscal={fiscal}
            onOpenFiscalYear={openFiscalYear}
          />
        </div>

        {/* スケジュール */}
        <div style={{ display: activeTab === 'calendar' ? 'flex' : 'none' }} className="h-full flex-col overflow-y-auto animate-view-fade">
          <div className="px-4 py-4">
            <SharedCalendar
              key={`calendar-${yearViewKey}`}
              fiscal={fiscal}
              onOpenFiscalYear={openFiscalYear}
              organizationName={organizationName}
              organizationId={organizationId}
              organizationMembers={members}
              currentUserId={userId}
              userRole={currentUserRole}
              onNavigateToTask={handleNavigateToTask}
              initialShowTasks={showTasksOnCalendar}
              onShowTasksChange={setShowTasksOnCalendar}
              onModalOpenChange={setInCalendarModal}
              initialEventId={initialEventId}
              onInitialEventHandled={() => setInitialEventId(null)}
              isActive={activeTab === 'calendar' && !showMeetingMinutes && !showDeptMembers}
            />
          </div>
        </div>

        {/* プロジェクト */}
        <div style={{ display: activeTab === 'projects' ? 'flex' : 'none' }} className="h-full flex-col overflow-y-auto animate-view-fade">
          <div className="px-4 py-4">
            <ProjectManagement
              key={`projects-${yearViewKey}`}
              fiscal={fiscal}
              onOpenFiscalYear={openFiscalYear}
              organizationName={organizationName}
              organizationId={organizationId}
              organizationMembers={members.map(m => ({ id: m.id, name: m.name }))}
              currentUserId={userId}
              currentUserRole={currentUserRole}
              initialSelectedTaskId={selectedTaskId || undefined}
              initialSelectedProjectId={selectedProjectId || undefined}
              onClearSelection={handleClearTaskSelection}
              initialOpenProjectId={initialProjectId}
              onInitialOpenProjectHandled={() => setInitialProjectId(null)}
              unreadTaskNotifications={notifications
                .filter(n => !n.read && (n.type === 'task_assigned' || n.type === 'task_comment') && n.relatedId)
                .map(n => ({ notificationId: n.id, relatedId: n.relatedId! }))}
              onTaskNotificationsRead={(ids) => markNotificationsByIdsAsRead(ids)}
              onModalOpenChange={setInProjectModal}
              isActive={activeTab === 'projects' && !showMeetingMinutes && !showDeptMembers}
            />
          </div>
        </div>

        {/* その他 */}
        <div style={{ display: activeTab === 'more' ? 'flex' : 'none' }} className="h-full flex-col animate-view-fade">
          {/* サブビューがない場合、グリッドメニュー */}
          {!moreSubView && (
            <div className="flex-1 overflow-y-auto animate-view-enter">
              <div className="kw" style={{ overflow: 'visible', minHeight: '100%' }}>
                <main className="kw-body">
                  <button className="kw-group" style={{ textAlign: 'left' }} onClick={onBackToOrganizationSelector}>
                    <span className="kw-row">
                      <OrgIcon organizationId={organizationId} organizationName={organizationName} style={{ width: 48, height: 48, fontSize: 18 }} />
                      <span className="kw-row-main"><b style={{ fontSize: 17 }}>{organizationName}</b><span>団体を切り替える</span></span>
                      <ChevronRight className="kw-chev" />
                    </span>
                  </button>

                  <div className="kw-card">
                    <div className="kw-grid" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '22px 0' }}>
                      {[...featureTiles, { key: 'members', label: 'メンバー管理', icon: Users, badge: 0, onClick: () => setMoreSubView('members') }].map(t => (
                        <button key={t.key} className="kw-tile" onClick={t.onClick}>
                          <span className="kw-tile-ic"><t.icon /></span>
                          {t.key === 'accounting' ? '会計管理' : t.key === 'equipment' ? '備品管理' : t.label}
                          {t.badge > 0 && <span className="kw-badge">{t.badge > 99 ? '99+' : t.badge}</span>}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* 年度（サーバーが年度に対応しているときだけ出す） */}
                  {fiscal.available && fiscal.viewYear !== null && (
                    <div className="kw-group">
                      <button className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={openFiscalYear}>
                        <span className="kw-row-main"><b>年度</b></span>
                        <span className="kw-sub" style={{ flex: 'none' }}>{fiscal.viewYear}年度{fiscal.isPast ? '（見るだけ）' : ''}</span>
                        <ChevronRight className="kw-chev" />
                      </button>
                    </div>
                  )}

                  <section className="kw-sec">
                    <div className="kw-label">LINE</div>
                    <div className="kw-group">
                      <button className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => setMoreSubView('line')}>
                        <span className="kw-row-main"><b>LINE連携</b><span>連携・LINEグループ・ノート</span></span>
                        <ChevronRight className="kw-chev" />
                      </button>
                    </div>
                  </section>

                  <section className="kw-sec">
                    <div className="kw-label">Google連携</div>
                    <div className="kw-group">
                      {([['drive', 'Google Drive'], ['googleAuth', 'Google認証']] as [MoreSubView, string][]).filter(([id]) => (id !== 'drive' || !isNativeApp()) && (id !== 'googleAuth' || showGoogleAuth)).map(([id, label]) => (
                        <button key={id} className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => setMoreSubView(id)}>
                          <span className="kw-row-main"><b>{label}</b></span>
                          <ChevronRight className="kw-chev" />
                        </button>
                      ))}
                    </div>
                  </section>

                  <section className="kw-sec">
                    <div className="kw-label">アカウント</div>
                    <div className="kw-group">
                      <button className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => setMoreSubView('settings')}>
                        <span className="kw-row-main"><b>設定</b></span>
                        <ChevronRight className="kw-chev" />
                      </button>
                      {/* 管理者のみ表示（招待コード・団体削除などの管理機能） */}
                      {currentUserRole === 'admin' && (
                        <button className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => setMoreSubView('adminSettings')}>
                          <span className="kw-row-main"><b>管理者設定</b></span>
                          <ChevronRight className="kw-chev" />
                        </button>
                      )}
                      <button className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={handleLogoutClick}>
                        <span className="kw-row-main"><b style={{ color: 'var(--kw-ng)' }}>ログアウト</b></span>
                      </button>
                    </div>
                  </section>
                </main>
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
      {/* 注意: このタブバーは、これまで効いていなかった Tailwind クラス(h-14 / justify-around /
          アイコン18px / 文字5px など)を外して従来の表示サイズに揃えてある。サイズの再設計はデザイン改修で行う。 */}
      <div style={isPc ? { display: 'none' } : undefined} className={`kw flex-shrink-0 ${
        keyboardOpen ||
        (activeTab === 'board' && inBoardDetail) ||
        (activeTab === 'calendar' && inCalendarModal) ||
        inProjectModal ||
        (activeTab === 'more' && moreSubView !== null && !inAccounting) ||
        (inAccounting && inAccountingSub) ||
        showMeetingMinutes ||
        showDeptMembers
        ? 'hidden' : ''
      }`}>
        <nav className="kw-tabbar" aria-label="メインメニュー" style={{ paddingBottom: 'calc(8px + env(safe-area-inset-bottom, 0px))' }}>
          {/* 選んでいるタブの上をすべるしるし(案件を開いている間はどのタブでもないので隠す) */}
          <span
            className="kw-tab-ind"
            aria-hidden="true"
            style={{
              transform: `translateX(${Math.max(0, tabs.findIndex(t => t.id === currentNav)) * 100}%)`,
              opacity: currentNav ? 1 : 0,
            }}
          />
          {tabs.map(tab => (
            <button
              key={tab.id}
              className={`kw-tab${currentNav === tab.id ? ' is-on' : ''}`}
              aria-current={currentNav === tab.id ? 'page' : undefined}
              onClick={() => handleTabChange(tab.id)}
            >
              <tab.icon />
              {tab.label}
              {tab.badge > 0 && <span className="kw-badge">{tab.badge > 9 ? '9+' : tab.badge}</span>}
            </button>
          ))}
        </nav>
      </div>

      {/* モーダル類 */}
      <ConfirmDialog
        isOpen={!!gradePromotion}
        title="学年が繰り上がりました"
        message={gradePromotion ? `${gradePromotion.year}年度になりました。学年が${gradePromotion.from ? `${gradePromotion.from}年から` : ''}${gradePromotion.to}年に繰り上がります。` : ''}
        confirmText="プロフィールを見る"
        cancelText="閉じる"
        danger={false}
        onConfirm={() => closeGradePromotion(true)}
        onCancel={() => closeGradePromotion(false)}
      />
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

      <FiscalYearScreen isOpen={showFiscalYear} onClose={() => setShowFiscalYear(false)} fiscal={fiscal} />
      <FiscalYearNotice organizationId={organizationId} fiscal={fiscal} isPc={isPc} onOpenFiscalYear={openFiscalYear} />

      {/* 全体通知追加モーダル */}
      {showAddAnnouncementModal && createPortal(
        <div className="kw" style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={() => { setShowAddAnnouncementModal(false); setNewAnnouncementTitle(''); setNewAnnouncementDescription(''); setNewAnnouncementColor('blue'); }} />
          <div className="kw-sheet" style={{ gap: 16, maxHeight: '90%', paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <h2 style={{ flex: 1 }}>通知を追加</h2>
              <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={() => { setShowAddAnnouncementModal(false); setNewAnnouncementTitle(''); setNewAnnouncementDescription(''); setNewAnnouncementColor('blue'); }}><X /></button>
            </div>
            <div className="kw-scroll" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              {currentUserRole !== 'admin' && <div className="kw-sub">管理者の承認後に公開されます</div>}
              <div className="kw-field">
                <div className="kw-label">タイトル</div>
                <input type="text" className="kw-input" style={{ background: 'var(--kw-soft)' }} value={newAnnouncementTitle} onChange={(e) => setNewAnnouncementTitle(e.target.value)} placeholder="通知のタイトルを入力" maxLength={100} />
              </div>
              <div className="kw-field">
                <div className="kw-label">説明</div>
                <textarea className="kw-input" style={{ background: 'var(--kw-soft)', resize: 'none', minHeight: 110, height: 'auto', paddingTop: 12, paddingBottom: 12 }} value={newAnnouncementDescription} onChange={(e) => setNewAnnouncementDescription(e.target.value)} placeholder="詳細な説明を入力（任意）" rows={4} maxLength={1000} />
              </div>
              <div className="kw-field">
                <div className="kw-label">通知の色</div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
                  {colorOptions.map(color => (
                    <button key={color.value} type="button" onClick={() => setNewAnnouncementColor(color.value)} title={color.label} aria-label={color.label} aria-pressed={newAnnouncementColor === color.value}
                      style={{ width: 40, height: 40, borderRadius: 999, display: 'grid', placeItems: 'center', boxShadow: newAnnouncementColor === color.value ? '0 0 0 2px var(--kw-p)' : 'none' }}>
                      <span className={color.bg} style={{ width: 30, height: 30, borderRadius: 999, display: 'block' }} />
                    </button>
                  ))}
                </div>
              </div>
            </div>
            <button className="kw-btn is-primary is-block" onClick={handleCreateAnnouncement} disabled={!newAnnouncementTitle.trim() || creatingAnnouncement}>
              {creatingAnnouncement ? (<><Loader2 className="animate-spin" style={{ width: 18, height: 18 }} />送信中...</>) : currentUserRole === 'admin' ? '追加' : '申請'}
            </button>
          </div>
        </div>, document.body)}

      {/* 通知詳細モーダル */}
      {showAnnouncementDetail && createPortal(
        <div className="kw" style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={() => setShowAnnouncementDetail(null)} />
          <div className={`kw-sheet${currentUserRole === 'admin' && showAnnouncementDetail.is_approved ? ' is-wide' : ''}`} style={{ gap: 16, maxHeight: '90%', paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <span className={`kw-color-bar ${getColorClass(showAnnouncementDetail.color)}`} style={{ height: 24, alignSelf: 'center' }} />
              <h2 style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{showAnnouncementDetail.title}</h2>
              <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={() => setShowAnnouncementDetail(null)}><X /></button>
            </div>
            <div className="kw-scroll" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              <div className="kw-cols">
              <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                {!showAnnouncementDetail.is_approved && <span className="kw-pill is-wait">承認待ち</span>}
                <span className="kw-sub">{showAnnouncementDetail.created_by_name}・{new Date(showAnnouncementDetail.created_at).toLocaleString('ja-JP', { year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
              </div>
              {showAnnouncementDetail.description && <p style={{ margin: 0, fontSize: 16, lineHeight: 1.7, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{showAnnouncementDetail.description}</p>}

              {/* 絵文字リアクション（匿名）— 承認済みの通知のみ */}
              {showAnnouncementDetail.is_approved && (
                <div className="kw-field">
                  <div className="kw-label">リアクション（匿名）</div>
                  {reactionsLoading && !reactionCounts[showAnnouncementDetail.id] ? (
                    <div style={{ display: 'grid', placeItems: 'center', padding: 12 }}><Loader2 className="animate-spin" style={{ width: 20, height: 20, color: 'var(--kw-p)' }} /></div>
                  ) : (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                      {orderReactionEmojis(
                        reactionCounts[showAnnouncementDetail.id] || {},
                        new Set([...myReactionKeys].filter(k => k.startsWith(`${showAnnouncementDetail.id}:`)).map(k => k.slice(showAnnouncementDetail.id.length + 1))),
                        { alwaysQuick: true, prevOrder: reactionOrder[showAnnouncementDetail.id] },
                      ).map(emoji => {
                        const { count, mine } = getReactionEntry(showAnnouncementDetail.id, emoji);
                        return (
                          <button
                            key={emoji}
                            className="kw-reaction"
                            onClick={() => toggleAnnouncementReaction(showAnnouncementDetail.id, emoji)}
                            disabled={!!reactingKey}
                            aria-pressed={mine}
                            style={{
                              display: 'flex', alignItems: 'center', gap: 6, height: 40, padding: '0 14px', borderRadius: 999,
                              background: mine ? 'var(--kw-p-soft)' : 'var(--kw-soft)',
                              boxShadow: mine ? 'inset 0 0 0 1.5px var(--kw-p)' : 'none',
                              opacity: reactingKey ? 0.6 : 1,
                            }}
                          >
                            <span style={{ fontSize: 18, lineHeight: 1.3 }}>{emoji}</span>
                            <span className="kw-num" style={{ fontSize: 13, fontWeight: 700, color: mine ? 'var(--kw-p)' : 'var(--kw-sub)' }}>{count}</span>
                          </button>
                        );
                      })}
                      <button
                        type="button"
                        aria-label="ほかの絵文字でリアクション"
                        onClick={() => setShowReactionPicker(true)}
                        style={{ display: 'flex', alignItems: 'center', gap: 6, height: 40, padding: '0 14px', borderRadius: 999, background: 'var(--kw-soft)', color: 'var(--kw-sub)', fontSize: 14, fontWeight: 600 }}
                      >
                        <SmilePlus style={{ width: 20, height: 20 }} />追加
                      </button>
                      <EmojiPickerSheet
                        open={showReactionPicker}
                        onClose={() => setShowReactionPicker(false)}
                        onPick={emoji => toggleAnnouncementReaction(showAnnouncementDetail.id, emoji)}
                        selected={new Set([...myReactionKeys].filter(k => k.startsWith(`${showAnnouncementDetail.id}:`)).map(k => k.slice(showAnnouncementDetail.id.length + 1)))}
                      />
                    </div>
                  )}
                </div>
              )}

              </div>
              {currentUserRole === 'admin' && showAnnouncementDetail.is_approved && (
              <div>
              {/* 既読状況（管理者のみ） */}
              {(
                <div className="kw-field">
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <div className="kw-label">既読状況</div>
                    {readStatus && readStatus.announcementId === showAnnouncementDetail.id && (
                      <span className="kw-sub kw-num">{readStatus.readCount} / {readStatus.totalMembers} 人</span>
                    )}
                  </div>
                  {readStatusLoading && !readStatus ? (
                    <div style={{ display: 'grid', placeItems: 'center', padding: 12 }}><Loader2 className="animate-spin" style={{ width: 20, height: 20, color: 'var(--kw-p)' }} /></div>
                  ) : !readStatus || readStatus.announcementId !== showAnnouncementDetail.id ? (
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                      <span className="kw-sub">既読状況を取得できませんでした</span>
                      <button className="kw-btn is-text is-sm" onClick={() => fetchAnnouncementReadStatus(showAnnouncementDetail.id)}>再読み込み</button>
                    </div>
                  ) : (
                    <>
                      <MemberSearchInput value={readSearch.query} onChange={readSearch.setQuery} />
                      <div className="kw-seg">
                        <button className={readStatusTab === 'read' ? 'is-on' : ''} onClick={() => setReadStatusTab('read')}>既読 {readStatus.readCount}</button>
                        <button className={readStatusTab === 'unread' ? 'is-on' : ''} onClick={() => setReadStatusTab('unread')}>未読 {readStatus.unread.length}</button>
                      </div>
                      <div key={readStatusTab} className="kw-swap">
                        {readStatusTab === 'read' ? (
                          readStatus.readers.length === 0 ? (
                            <div className="kw-sub" style={{ padding: '8px 0' }}>まだ誰も読んでいません</div>
                          ) : readStatus.readers.filter(r => readSearch.matches({ id: r.userId, name: r.name })).length === 0 ? (
                            <div className="kw-group" style={{ background: 'var(--kw-soft)' }}>
                              <div className="kw-row"><span className="kw-row-main"><span>該当するメンバーがいません</span></span></div>
                            </div>
                          ) : (
                            <div className="kw-group" style={{ background: 'var(--kw-soft)' }}>
                              {readStatus.readers.filter(r => readSearch.matches({ id: r.userId, name: r.name })).map(r => (
                                <div key={r.userId} className="kw-row">
                                  <div className="kw-row-main"><b className="kw-ellip">{r.name}</b></div>
                                  <span className="kw-sub" style={{ flex: 'none' }}>{formatAnnouncementTime(r.readAt)}</span>
                                </div>
                              ))}
                            </div>
                          )
                        ) : (
                          readStatus.unread.length === 0 ? (
                            <div className="kw-sub" style={{ padding: '8px 0' }}>全員が既読です</div>
                          ) : readStatus.unread.filter(u => readSearch.matches({ id: u.userId, name: u.name })).length === 0 ? (
                            <div className="kw-group" style={{ background: 'var(--kw-soft)' }}>
                              <div className="kw-row"><span className="kw-row-main"><span>該当するメンバーがいません</span></span></div>
                            </div>
                          ) : (
                            <div className="kw-group" style={{ background: 'var(--kw-soft)' }}>
                              {readStatus.unread.filter(u => readSearch.matches({ id: u.userId, name: u.name })).map(u => (
                                <div key={u.userId} className="kw-row">
                                  <div className="kw-row-main"><b className="kw-ellip">{u.name}</b></div>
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
              )}
              </div>
            </div>
            {!showAnnouncementDetail.is_approved && currentUserRole === 'admin' && (
              <div style={{ display: 'flex', gap: 10 }}>
                <button className="kw-btn is-danger" style={{ flex: 1 }} onClick={() => { handleRejectAnnouncement(showAnnouncementDetail.id); setShowAnnouncementDetail(null); }}>却下</button>
                <button className="kw-btn is-primary" style={{ flex: 1 }} onClick={() => { handleApproveAnnouncement(showAnnouncementDetail.id); setShowAnnouncementDetail(null); }}>承認</button>
              </div>
            )}
            {showAnnouncementDetail.is_approved && (currentUserRole === 'admin' || showAnnouncementDetail.created_by === userId) && (
              <button className="kw-btn is-text is-block" style={{ color: 'var(--kw-ng)' }} onClick={() => handleDeleteAnnouncement(showAnnouncementDetail.id)}><Trash2 style={{ width: 18, height: 18 }} />削除</button>
            )}
          </div>
        </div>, document.body)}

      {/* ===== その他タブの各機能画面（ルート直下のフルスクリーンオーバーレイ） =====
          iOS Safari では will-change/overflow を持つ祖先の内側の position:fixed が
          ビューポート基準にならずヘッダーが残るため、議事録/部門メンバーと同階層
          （ルート直下）で描画する。上余白は全機能で「safe-area + 16px」に統一。 */}
      {activeTab === 'more' && moreSubView === 'accounting' && (
        <div data-app-shell="screen" className="fixed inset-0 z-40 overflow-y-auto" style={{ backgroundColor: 'var(--t-bg, #F3F4F6)', paddingTop: 'env(safe-area-inset-top, 0px)', bottom: isPc || keyboardOpen || inAccountingSub ? 0 : 'calc(66px + env(safe-area-inset-bottom, 0px))', paddingBottom: isPc || keyboardOpen || inAccountingSub ? 'env(safe-area-inset-bottom, 0px)' : 0, overscrollBehavior: 'contain' }}>
          {/* 年度が決まるまでは会計を描かない。描いてから年度が決まると key が変わって作り直しになり、
              通知から開いた支出伺いの詳細や入力途中のフォームが消えるため。年度が決まった後は、
              年度を切り替えたときだけ作り直す（取り直しの一時的な失敗では key を変えない: useFiscalYears） */}
          {fiscal.loading && !fiscal.available ? (
            <div style={{ display: 'grid', placeItems: 'center', minHeight: '50vh' }}>
              <Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} aria-label="読み込み中" />
            </div>
          ) : (
          <AccountingManagement
            key={`accounting-${fiscal.available && fiscal.viewYear !== null ? fiscal.viewYear : 'now'}`}
            fiscal={fiscal}
            onOpenFiscalYear={openFiscalYear}
            organizationName={organizationName}
            organizationId={organizationId}
            currentUserId={userId}
            currentUserName={userName}
            currentUserRole={currentUserRole}
            onBack={() => window.history.back()}
            headerLeft={isPc ? <h1>会計</h1> : orgSwitchButton}
            headerRight={isPc ? null : headerActions}
            onModalOpenChange={setInAccountingSub}
            initialExpenseId={initialExpenseId}
            onInitialExpenseHandled={() => setInitialExpenseId(null)}
            initialBudgetId={initialBudgetId}
            onInitialBudgetHandled={() => setInitialBudgetId(null)}
            initialIncomeId={initialIncomeId}
            onInitialIncomeHandled={() => setInitialIncomeId(null)}
          />
          )}
        </div>
      )}
      {activeTab === 'more' && moreSubView === 'survey' && (
        <div data-app-shell="screen" className="fixed inset-0 z-40 overflow-y-auto" style={{ backgroundColor: 'var(--t-bg, #F3F4F6)', paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)', overscrollBehavior: 'contain' }}>
          <Survey
            organizationName={organizationName}
            organizationId={organizationId}
            currentUserId={userId}
            currentUserName={userName}
            onBack={() => window.history.back()}
            isActive={!showMeetingMinutes && !showDeptMembers}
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
            initialSurveyId={initialSurveyId}
            onInitialSurveyHandled={() => setInitialSurveyId(null)}
            organizationMembers={members.map(m => ({ id: m.id, name: m.name }))}
          />
        </div>
      )}
      {activeTab === 'more' && moreSubView === 'equipment' && (
        <div data-app-shell="screen" className="fixed inset-0 z-40 overflow-y-auto" style={{ backgroundColor: 'var(--t-bg, #F3F4F6)', paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)', overscrollBehavior: 'contain' }}>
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
        <div data-app-shell="screen" className="fixed inset-0 z-40 overflow-y-auto" style={{ backgroundColor: 'var(--t-bg, #F3F4F6)', paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)', overscrollBehavior: 'contain' }}>
          <ManualManagement
              organizationName={organizationName}
              organizationId={organizationId}
              organizationMembers={members}
              currentUserId={userId}
              currentUserRole={currentUserRole}
              onModalOpenChange={setInManualModal}
              initialManualId={initialManualId}
              onInitialManualHandled={() => setInitialManualId(null)}
            />
        </div>
      )}
      {activeTab === 'more' && moreSubView === 'schedule' && (
        <div data-app-shell="screen" className="fixed inset-0 z-40 overflow-y-auto" style={{ backgroundColor: 'var(--t-bg, #F3F4F6)', paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)', overscrollBehavior: 'contain' }}>
          <ScheduleAdjustment
              organizationName={organizationName}
              organizationId={organizationId}
              currentUserId={userId}
              currentUserName={userName}
              currentUserRole={currentUserRole}
              organizationMembers={members}
              initialPollId={initialSchedulePollId}
              onInitialPollHandled={() => setInitialSchedulePollId(null)}
              onBack={() => window.history.back()}
            />
        </div>
      )}
      {activeTab === 'more' && moreSubView === 'drive' && !isNativeApp() && (
        <div data-app-shell="screen" className="fixed inset-0 z-40 overflow-y-auto" style={{ backgroundColor: 'var(--t-bg, #F3F4F6)', paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)', overscrollBehavior: 'contain' }}>
          <div>
            <GoogleDriveSettings
              organizationId={organizationId}
              organizationName={organizationName}
              currentUserRole={currentUserRole}
              initialItemId={driveInitialItem}
              onInitialItemHandled={() => setDriveInitialItem(null)}
              onBack={() => {
                setDriveInitialItem(null);
                window.history.back();
              }}
            />
          </div>
        </div>
      )}
      {activeTab === 'more' && moreSubView === 'googleAuth' && (
        <div data-app-shell="screen" className="fixed inset-0 z-40 overflow-y-auto animate-view-enter" style={{ backgroundColor: 'var(--t-bg, #F3F4F6)', paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)', overscrollBehavior: 'contain' }}>
          <GoogleAuth
            key={`${organizationId}-${googleAuthTab || ''}`}
            organizationId={organizationId}
            organizationName={organizationName}
            currentUserRole={currentUserRole}
            initialTab={googleAuthTab}
            onConfiguredChange={rememberGoogleAuthOn}
            onBack={() => { setGoogleAuthTab(undefined); window.history.back(); }}
          />
        </div>
      )}
      {activeTab === 'more' && moreSubView === 'line' && (
        <div data-app-shell="screen" className="fixed inset-0 z-40 overflow-y-auto animate-view-enter" style={{ backgroundColor: 'var(--t-bg, #F3F4F6)', paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)', overscrollBehavior: 'contain' }}>
          <LineHub
            key={`${organizationId}-${lineStartPage || ''}`}
            organizationId={organizationId}
            initialPage={lineStartPage}
            onBack={() => { setLineStartPage(null); window.history.back(); }}
          />
        </div>
      )}
      {activeTab === 'more' && moreSubView === 'members' && (
        <div data-app-shell="screen" className="fixed inset-0 z-40 overflow-y-auto" style={{ backgroundColor: 'var(--t-bg, #F3F4F6)', paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)', overscrollBehavior: 'contain' }}>
          <MemberManagement
            organizationName={organizationName}
            organizationId={organizationId}
            currentUser={userName}
            currentUserId={userId}
            currentUserRole={currentUserRole}
            onBack={() => window.history.back()}
            onLeftOrganization={handleLeftOrganization}
            onModalOpenChange={setInMembersDetailView}
            isActive={!showMeetingMinutes && !showDeptMembers}
            fiscal={fiscal}
            onOpenInvite={() => { setAdminStartPage('invite'); setMoreSubView('adminSettings'); }}
            initialMember={initialMember}
            onInitialMemberHandled={() => setInitialMember(null)}
          />
        </div>
      )}
      {activeTab === 'more' && moreSubView === 'settings' && (
        <div data-app-shell="screen" className="fixed inset-0 z-40 overflow-y-auto" style={{ backgroundColor: 'var(--t-bg, #F3F4F6)', paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)', overscrollBehavior: 'contain' }}>
          <SettingsComponent
            organizationName={organizationName}
            organizationId={organizationId}
            currentUser={userName}
            currentUserId={userId}
            currentUserRole={currentUserRole}
            onBack={() => window.history.back()}
            onOrganizationJoined={onOrganizationJoined}
            onOrganizationDeleted={handleLeftOrganization}
            onModalOpenChange={setInSettingsModal}
            initialPage={settingsStartPage}
            onInitialPageUsed={() => setSettingsStartPage(null)}
          />
        </div>
      )}
      {activeTab === 'more' && moreSubView === 'adminSettings' && currentUserRole === 'admin' && (
        <div data-app-shell="screen" className="fixed inset-0 z-40 overflow-y-auto" style={{ backgroundColor: 'var(--t-bg, #F3F4F6)', paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)', overscrollBehavior: 'contain' }}>
          <SettingsComponent
            mode="admin"
            organizationName={organizationName}
            organizationId={organizationId}
            currentUser={userName}
            currentUserId={userId}
            currentUserRole={currentUserRole}
            onBack={() => window.history.back()}
            onOrganizationJoined={onOrganizationJoined}
            onOrganizationDeleted={handleLeftOrganization}
            onModalOpenChange={setInSettingsModal}
            onOrganizationRenamed={(name) => onOrganizationRenamed?.(organizationId, name)}
            initialPage={adminStartPage}
            onInitialPageUsed={() => setAdminStartPage(null)}
            onOpenFiscalYear={fiscal.available ? openFiscalYear : undefined}
            fiscalLabel={fiscal.available && fiscal.viewYear != null ? `${fiscal.viewYear}年度${fiscal.isPast ? '（見るだけ）' : ''}` : undefined}
          />
        </div>
      )}

      {/* 議事録機能（全団体共通、フルスクリーンオーバーレイ） */}
      {showMeetingMinutes && (
        <div data-app-shell="screen" className="fixed inset-0 z-40 overflow-y-auto" style={{ backgroundColor: 'var(--t-bg, #F3F4F6)', paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)', overscrollBehavior: 'contain' }}>
          <MeetingMinutes
              fiscal={fiscal}
              onOpenFiscalYear={openFiscalYear}
              organizationId={organizationId}
              organizationName={organizationName}
              currentUserId={userId}
              currentUserRole={currentUserRole}
              onBack={() => window.history.back()}
              onModalOpenChange={setInMeetingMinutesModal}
            />
        </div>
      )}

      {/* 部門別メンバー一覧（部門が1つ以上登録されている団体、フルスクリーンオーバーレイ） */}
      {showDeptMembers && (
        <div data-app-shell="screen" className="fixed inset-0 z-40 overflow-y-auto" style={{ backgroundColor: 'var(--t-bg, #F3F4F6)', paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)', overscrollBehavior: 'contain' }}>
          <DepartmentMembers
              fiscal={fiscal}
              onOpenFiscalYear={openFiscalYear}
              organizationId={organizationId}
              onBack={() => window.history.back()}
              onModalOpenChange={setInDeptMembersSubView}
            />
        </div>
      )}
    </div>
    </>
  );
}
