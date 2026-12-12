import React, { useState, useEffect, useRef } from 'react';
import { buildInviteUrl } from '../utils/inviteLink';
import { User, Bell, Lock, ArrowLeft, Camera, Activity, Key, Copy, CheckCircle2, Clock, UserPlus, Loader2, Smartphone, Building2, Plus, X, Target, Calendar, Trash2, AlertTriangle, Link, Palette, Check, ChevronLeft, ChevronRight, FileText, FileUp, Shield, RefreshCw, Download, CalendarPlus, LayoutGrid, Share, SquarePlus, MoreVertical, MoreHorizontal, Share2, MessageCircle, Users } from 'lucide-react';
import { APP_URL, APP_SHARE_TEXT, canShareApp, shareApp, openLineShare } from '../utils/shareApp';
import { useInstallPrompt, promptInstall } from '../utils/installPrompt';
import { compressImage, AVATAR_OPTIONS } from '../utils/imageCompress';
import { createPortal } from 'react-dom';
import { ThemeId, applyTheme, getAppliedTheme, saveUserTheme, getAvailableThemes, subscribeTheme, markThemeChosen } from '../utils/theme';
import {
  isPushNotificationSupported,
  getNotificationPermission,
  registerServiceWorker,
  requestNotificationPermission,
  subscribeToPushNotificationsForAllOrganizations,
  unsubscribeFromPushNotificationsForAllOrganizations,
  isPushNotificationEnabled,
  cleanupWebPushOnLogout,
  discardWebPushPendingLogout
} from '../utils/pushNotification';
import { isNativeApp, initializeNativePushNotifications, removeFCMTokenFromServer } from '../utils/nativePushNotification';
import { projectId, publicAnonKey } from '../utils/supabase/info';
import { createClient } from '../utils/supabase/client';
import { LegalDocumentModal, LegalDocType } from './LegalDocumentModal';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { useBackButtonClose } from '../hooks/useBackButtonClose';
import { usePcLayout } from '../hooks/usePcLayout';
import { PcPageHead, pcWide } from './PcPageHead';
import { OrgIcon } from './OrgIcon';
import { ConfirmDialog } from './ConfirmDialog';
import { kwToast } from '../utils/kwToast';
import { normalizeNameKana, profileEndpoint } from '../utils/profileSetup';
import { getCached, writeCache } from '../utils/dataCache';
import { readTimetablePdf, TimetablePdfError, type TimetablePdfPage } from '../utils/timetablePdf';
import { CalendarFeedSettings } from './CalendarFeedSettings';
import { LineGroupSettings, LineLinkSettings } from './LineSettings';
import { AppleLinkSettings } from './AppleSettings';
import { canUseAppleSignIn } from '../utils/nativeLogin';
import { JoinApprovalSetting } from './JoinApprovalSetting';
import { DepartmentManagement } from './DepartmentManagement';
import { makeOrgIconDataUrl, uploadOrgIcon, deleteOrgIcon, useOrgIcon } from '../utils/orgIcon';

interface Organization {
  id: string;
  name: string;
  role?: 'admin' | 'member';
}

interface DeleteRequest {
  organizationId: string;
  organizationName: string;
  requestedBy: string;
  requestedAt: string;
  expiresAt?: string;
  requiredApprovals: string[];
  approvals: string[];
  status: 'pending' | 'ready';
}

type SettingsPage = 'profile' | 'theme' | 'timetable' | 'orgs' | 'goal' | 'busy' | 'notify' | 'line' | 'apple' | 'join' | 'calendar' | 'orgInfo' | 'invite' | 'lineGroups' | 'install' | 'share';

interface SettingsProps {
  organizationName: string;
  organizationId: string;
  currentUser: string;
  currentUserId: string;
  currentUserRole: 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager';
  // 'user' = 通常の設定 / 'admin' = 管理者設定（招待コード・団体削除など、管理者のみ）
  mode?: 'user' | 'admin';
  onBack: () => void;
  onOrganizationJoined?: (org: Organization) => void;
  onProfileUpdated?: (name: string, profileImageUrl?: string) => void;
  onOrganizationDeleted?: () => void;
  // Settings 内のモーダル (時間割など) が開閉した際に親へ通知 (タブバー非表示など)
  onModalOpenChange?: (open: boolean) => void;
  /** 管理者設定: 団体名を変えたあとに呼ぶ (端末に覚えている団体名も直す) */
  onOrganizationRenamed?: (name: string) => void;
  /** 管理者設定: 年度の画面を開く。fiscalLabel は行の右に出す「2026年度」など */
  onOpenFiscalYear?: () => void;
  fiscalLabel?: string;
  /** 開いたときに最初に出すページ（管理者設定: メンバー管理の「メンバーを招待」から /
   *  通常の設定: ホームの「やること」の「プロフィール」から） */
  initialPage?: 'invite' | 'profile' | 'line' | null;
  onInitialPageUsed?: () => void;
}

export function Settings({
  organizationName,
  organizationId,
  currentUser,
  currentUserId,
  currentUserRole,
  mode = 'user',
  onBack,
  onOrganizationJoined,
  onProfileUpdated,
  onOrganizationDeleted,
  onModalOpenChange,
  onOrganizationRenamed,
  onOpenFiscalYear,
  fiscalLabel,
  initialPage,
  onInitialPageUsed,
}: SettingsProps) {
  const [userName, setUserName] = useState(currentUser);
  // 氏名のふりがな (任意。メンバー一覧の並び順と検索に使う)
  const [nameKana, setNameKana] = useState('');
  // 団体アイコン (管理者設定)
  const orgIcon = useOrgIcon(organizationId);
  const [orgIconBusy, setOrgIconBusy] = useState(false);
  const [orgIconMessage, setOrgIconMessage] = useState<{ type: 'ok' | 'ng'; text: string } | null>(null);
  const [showOrgIconDelete, setShowOrgIconDelete] = useState(false);
  // 利用規約・プライバシーポリシーの表示
  const [openLegalDoc, setOpenLegalDoc] = useState<LegalDocType | null>(null);
  const [profileImage, setProfileImage] = useState<string>('');
  const [profileImageFile, setProfileImageFile] = useState<File | null>(null);
  const [faculty, setFaculty] = useState<string>('');
  const [department, setDepartment] = useState<string>('');
  const [course, setCourse] = useState<string>('');
  const [grade, setGrade] = useState<string>('');
  const [livingSituation, setLivingSituation] = useState<string>('');
  // 誕生日 (YYYY-MM-DD。任意。メンバー詳細画面に表示される)
  const [birthday, setBirthday] = useState<string>('');
  const [busynessLevel, setBusynessLevel] = useState(3);

  // 学部・学科データ
  const facultyDepartments: { [key: string]: string[] } = {
    '健康福祉学部': ['医療情報学科', '社会福祉学科', '健康栄養学科'],
    '人間発達学部': ['子ども教育学科', '心理学科'],
    '農学部': ['生物生産学科'],
    '薬学部': ['薬学科'],
    '保健医療学部': ['看護学科', '理学療法学科'],
  };

  const faculties = Object.keys(facultyDepartments);
  const [inviteCodes, setInviteCodes] = useState<any[]>([]);
  const [isGeneratingCode, setIsGeneratingCode] = useState(false);
  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  // 無期限(永続)招待コード
  const [permanentCodeInput, setPermanentCodeInput] = useState('');
  const [settingPermanent, setSettingPermanent] = useState(false);
  const [joinInviteCode, setJoinInviteCode] = useState('');
  const [isJoining, setIsJoining] = useState(false);
  const [isSavingProfile, setIsSavingProfile] = useState(false);
  const [isSavingBusyness, setIsSavingBusyness] = useState(false);
  const [isResettingPassword, setIsResettingPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [pushNotificationEnabled, setPushNotificationEnabled] = useState(false);
  const [pushNotificationSupported, setPushNotificationSupported] = useState(false);
  const [isTogglingPush, setIsTogglingPush] = useState(false);

  // 機能別の通知オン/オフ設定
  const NOTIF_FEATURES: { key: string; label: string }[] = [
    { key: 'board', label: 'ボード（投稿・コメント）' },
    { key: 'schedule', label: 'スケジュール（予定への参加）' },
    { key: 'task', label: 'タスク（割り当て・コメント）' },
    { key: 'project', label: '案件（割り当て・コメント）' },
    { key: 'accounting', label: '会計（申請・承認・精算）' },
    { key: 'manual', label: 'マニュアル' },
    { key: 'member', label: 'メンバー（加入・権限変更）' },
    { key: 'survey', label: 'アンケート' },
    { key: 'schedule_poll', label: '日程調整（回答の依頼）' },
    { key: 'drive', label: 'Google Drive（新しいファイル）' },
    { key: 'google_auth', label: 'Google認証（ログインの知らせ・管理者だけに届きます）' },
  ];
  const [notifPrefs, setNotifPrefs] = useState<Record<string, boolean>>(
    () => Object.fromEntries(['board', 'schedule', 'task', 'project', 'accounting', 'manual', 'member', 'survey', 'schedule_poll', 'drive', 'google_auth'].map(k => [k, true]))
  );
  const [savingNotifKey, setSavingNotifKey] = useState<string | null>(null);

  // 着せ替えテーマ (この団体を開いているときの、ユーザー本人の表示だけが変わる。
  // 団体ごとに別のテーマを選べる設定で、団体の他のメンバーには影響しない)
  const [selectedTheme, setSelectedTheme] = useState<ThemeId>(() => getAppliedTheme());
  const [savingTheme, setSavingTheme] = useState<ThemeId | null>(null);
  const [themeMessage, setThemeMessage] = useState<{ type: 'ok' | 'warn'; text: string } | null>(null);

  // 設定画面を開いた直後に App 側がサーバー保存値を適用した場合など、
  // 画面に適用中のテーマとチェック表示がずれないように同期する
  useEffect(() => subscribeTheme(setSelectedTheme), []);

  // 設定画面を開いたまま団体が切り替わった場合 (通知のディープリンク等) に、
  // 前の団体名が入った保存メッセージが残らないようにする。
  // ref には最新の団体IDを持たせる (保存完了時のクロージャは古い値を見るため)
  const organizationIdRef = useRef(organizationId);
  useEffect(() => {
    organizationIdRef.current = organizationId;
    setThemeMessage(null);
    setSavingTheme(null);
  }, [organizationId]);

  const handleSelectTheme = async (id: ThemeId) => {
    if (id === selectedTheme || savingTheme) return;
    // 即座に画面へ反映 (クロスフェード付き。この団体の端末キャッシュにも保存) → サーバーへ保存
    // markThemeChosen: 取得中だったサーバー値が後から届いても、この選択を上書きしないようにする
    markThemeChosen();
    applyTheme(id, { animate: true });
    setSelectedTheme(id);
    setSavingTheme(id);
    setThemeMessage(null);
    const orgAtStart = organizationId;
    const result = await saveUserTheme(id, orgAtStart);
    setSavingTheme(null);
    // 保存中に団体が切り替わった場合 (通知のディープリンク等) は、前の団体のメッセージを出さない
    if (orgAtStart !== organizationIdRef.current) return;
    if (result.ok) {
      setThemeMessage({ type: 'ok', text: `「${organizationName}」のテーマを保存しました。他の端末でも、この団体を開くと同じテーマになります。` });
    } else {
      // サーバーが理由を返した場合 (所属していない団体・選択できないテーマ) はそのまま伝える
      setThemeMessage({
        type: 'warn',
        text: result.error
          ? `${result.error}（この端末の表示だけ変更しました）`
          : 'この端末には反映しましたが、サーバーへの保存に失敗しました。通信環境を確認して再度お試しください。',
      });
    }
  };

  // アカウント削除
  const [showDeleteAccountModal, setShowDeleteAccountModal] = useState(false);
  const [deleteAccountConfirmText, setDeleteAccountConfirmText] = useState('');
  const [isDeletingAccount, setIsDeletingAccount] = useState(false);
  useBackButtonClose(showDeleteAccountModal, () => { if (!isDeletingAccount) setShowDeleteAccountModal(false); });

  // 機能別通知設定を取得
  useEffect(() => {
    (async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) return;
        const res = await fetch(
          `https://${projectId}.supabase.co/functions/v1/make-server-04680042/notification-preferences`,
          { headers: { 'Authorization': `Bearer ${session.access_token}` } }
        );
        const result = await res.json();
        if (res.ok && result.success && result.preferences) {
          setNotifPrefs(prev => ({ ...prev, ...result.preferences }));
        }
      } catch (e) {
        console.error('Failed to fetch notification preferences:', e);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 機能別通知のオン/オフを切り替え
  const handleToggleNotifPref = async (key: string) => {
    const previous = notifPrefs;
    const next = { ...notifPrefs, [key]: !notifPrefs[key] };
    setNotifPrefs(next);
    setSavingNotifKey(key);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) { setNotifPrefs(previous); return; }
      const res = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/notification-preferences`,
        {
          method: 'PUT',
          headers: { 'Authorization': `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ preferences: { [key]: next[key] } }),
        }
      );
      if (!res.ok) setNotifPrefs(previous);
    } catch (e) {
      console.error('Failed to update notification preference:', e);
      setNotifPrefs(previous);
    } finally {
      setSavingNotifKey(null);
    }
  };

  // アカウント削除を実行
  const handleDeleteAccount = async () => {
    setIsDeletingAccount(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) { setIsDeletingAccount(false); return; }
      const res = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/users/account/delete`,
        { method: 'POST', headers: { 'Authorization': `Bearer ${session.access_token}` } }
      );
      const result = await res.json().catch(() => ({}));
      if (!res.ok) {
        kwToast(result.error || 'アカウントの削除に失敗しました', 'error');
        setIsDeletingAccount(false);
        return;
      }
      kwToast('アカウントを削除しました。ご利用ありがとうございました。');
      await supabase.auth.signOut().catch(() => {});
      try { localStorage.clear(); } catch {}
      window.location.href = '/';
    } catch (e) {
      console.error('Failed to delete account:', e);
      kwToast('アカウント削除中にエラーが発生しました', 'error');
      setIsDeletingAccount(false);
    }
  };

  // 所属団体関連
  const [userOrganizations, setUserOrganizations] = useState<{ id: string; name: string }[]>([]);
  const [externalOrganizations, setExternalOrganizations] = useState<string[]>([]);
  const [newExternalOrg, setNewExternalOrg] = useState('');

  // 目標・やりたいこと
  const [goals, setGoals] = useState<string>('');
  const [isSavingGoals, setIsSavingGoals] = useState(false);

  // 時間割機能
  // 設定の各ページ。スマホは全画面のページ、PC は右側に出す (pcPage)
  const [page, setPage] = useState<SettingsPage | null>(null);
  const lastPageRef = useRef<SettingsPage | null>(null);
  const [pcPage, setPcPage] = useState<SettingsPage>(mode === 'admin' ? 'orgInfo' : 'profile');
  // 管理者設定: 部門管理を開いているか・団体名の変更
  const [showDepartments, setShowDepartments] = useState(false);
  useBackButtonClose(showDepartments, () => setShowDepartments(false));
  const [orgNameInput, setOrgNameInput] = useState(organizationName);
  const [isSavingOrgName, setIsSavingOrgName] = useState(false);
  useEffect(() => { setOrgNameInput(organizationName); }, [organizationName]);
  // メンバー管理の「メンバーを招待」から開いたときは、最初から「参加と招待」を出す
  useEffect(() => {
    if (!initialPage || (mode === 'admin') !== (initialPage === 'invite')) return;
    setPcPage(initialPage);
    if (!window.matchMedia('(min-width: 1024px)').matches) { lastPageRef.current = initialPage; setPage(initialPage); }
    onInitialPageUsed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // パスワード変更の確認窓と、送り先のメールアドレス
  const [showPwConfirm, setShowPwConfirm] = useState(false);
  const [accountEmail, setAccountEmail] = useState('');
  const showTimetable = page === 'timetable';
  const [timetable, setTimetable] = useState<{ [key: string]: string }>({});
  const [isSavingTimetable, setIsSavingTimetable] = useState(false);
  const [editingCell, setEditingCell] = useState<string | null>(null);
  const [editValue, setEditValue] = useState('');
  // 保存済みの時間割 (保存せずに閉じたら、これに戻す)
  const [savedTimetable, setSavedTimetable] = useState<{ [key: string]: string }>({});
  // PDF から読み取った結果 (保存するまで「読み取り結果」として案内を出す)
  const [ttImport, setTtImport] = useState<{ pages: TimetablePdfPage[]; index: number; before: { [key: string]: string } } | null>(null);
  const [isReadingPdf, setIsReadingPdf] = useState(false);
  const ttFileRef = useRef<HTMLInputElement | null>(null);

  // 時間割モーダル開閉を親 (Dashboard) へ通知してタブバーを隠す。
  // これがないとモバイルでキーボードが上がった際にタブバーが
  // モーダルの上に被さって入力欄が見えなくなる。
  useEffect(() => {
    onModalOpenChange?.(showTimetable);
  }, [showTimetable, onModalOpenChange]);
  useEffect(() => {
    return () => onModalOpenChange?.(false);
  }, [onModalOpenChange]);

  // 団体削除機能
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  // モーダル開閉アニメーション
  // 新デザイン: 設定の各ページ（全画面）。戻るボタンでも閉じる
  const pageModal = useAnimatedModal(page !== null, () => setPage(null));
  const deleteOrgModal = useAnimatedModal(showDeleteModal, () => setShowDeleteModal(false));
  const [deleteRequest, setDeleteRequest] = useState<DeleteRequest | null>(null);
  const [isLoadingDeleteStatus, setIsLoadingDeleteStatus] = useState(false);
  const [isRequestingDelete, setIsRequestingDelete] = useState(false);
  const [isApprovingDelete, setIsApprovingDelete] = useState(false);
  const [isExecutingDelete, setIsExecutingDelete] = useState(false);
  const [isCancellingDelete, setIsCancellingDelete] = useState(false);
  const [hasUserApproved, setHasUserApproved] = useState(false);
  const [approverNames, setApproverNames] = useState<string[]>([]);
  const [pendingApproverNames, setPendingApproverNames] = useState<string[]>([]);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  // 団体削除前に会計データの控えを保存したことの確認 (未チェックでは削除ボタンを有効にしない)
  const [accountingBackupConfirmed, setAccountingBackupConfirmed] = useState(false);
  // 全年度の会計の控え（Excel）の書き出し中の進み具合と、書き出した年度
  const [archiveProgress, setArchiveProgress] = useState<{ done: number; total: number } | null>(null);
  const [archivedYears, setArchivedYears] = useState<number[] | null>(null);
  const handleDownloadAccountingArchive = async () => {
    if (archiveProgress) return;
    setArchiveProgress({ done: 0, total: 0 });
    try {
      const { downloadAccountingArchive } = await import('../utils/accountingArchive');
      const years = await downloadAccountingArchive(organizationId, organizationName, setArchiveProgress);
      setArchivedYears(years);
    } catch (error) {
      console.error('Accounting archive export error:', error);
      kwToast('会計の控えを書き出せませんでした。通信の状態を確かめて、もう一度お試しください', 'error');
    } finally {
      setArchiveProgress(null);
    }
  };
  // 団体削除の前に、全年度の会計の控えを書き出すボタン（会計画面は選んだ年度しか出さないため）
  const accountingArchiveBlock = (
    <div className="kw-card" style={{ background: 'var(--kw-soft)', gap: 10 }}>
      <b style={{ fontSize: 15 }}>会計の控え（すべての年度）</b>
      <span className="kw-sub">予算項目・支出伺い・収入を、年度ごとのシートに分けて 1 つの Excel に書き出します。支出伺い票などの様式と領収書の画像は、会計画面の各詳細から保存してください</span>
      <button type="button" className="kw-btn is-secondary is-block" style={{ background: 'var(--kw-surface)' }} onClick={handleDownloadAccountingArchive} disabled={!!archiveProgress || isExecutingDelete}>
        {archiveProgress
          ? <><Loader2 className="animate-spin" />{archiveProgress.total > 0 ? `書き出し中 ${archiveProgress.done}/${archiveProgress.total}年度` : '書き出し中...'}</>
          : <><Download />全年度の会計を Excel に書き出す</>}
      </button>
      {archivedYears && (
        <span className="kw-sub kw-num" style={{ color: 'var(--kw-ok)' }}>
          {archivedYears.length > 0 ? `${archivedYears.join('・')}年度を書き出しました` : '書き出しました'}
        </span>
      )}
    </div>
  );

  // 招待リンク関連
  const [inviteLinks, setInviteLinks] = useState<any[]>([]);
  const [isGeneratingLink, setIsGeneratingLink] = useState(false);
  const [isGeneratingPermanentLink, setIsGeneratingPermanentLink] = useState(false);
  const [copiedLink, setCopiedLink] = useState<string | null>(null);

  const days = ['月', '火', '水', '木', '金'];
  const periods = [1, 2, 3, 4, 5, 6];

  const isAdmin = currentUserRole === 'admin';
  const supabase = createClient();


  // プロフィール情報を取得
  useEffect(() => {
    const fetchProfile = async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) return;

        const response = await fetch(
          `https://${projectId}.supabase.co/functions/v1/make-server-04680042/users/profile`,
          {
            headers: {
              'Authorization': `Bearer ${session.access_token}`,
            },
          }
        );

        const result = await response.json();
        if (response.ok && result.success) {
          setUserName(result.name || currentUser);
          setNameKana(result.nameKana || '');
          // ホームの「やること」(ふりがな未入力など) が同じ結果を使えるよう端末に覚えておく
          writeCache(profileEndpoint(), result);
          setProfileImage(result.profileImageUrl || '');
          setBusynessLevel(result.busynessLevel || 3);
          setFaculty(result.faculty || '');
          setDepartment(result.department || '');
          setCourse(result.course || '');
          setGrade(result.grade || '');
          setLivingSituation(result.livingSituation || '');
          setBirthday(result.birthday || '');
          setExternalOrganizations(result.externalOrganizations || []);
          setGoals(result.goals || '');
          setTimetable(result.timetable || {});
          setSavedTimetable(result.timetable || {});
        }
      } catch (error) {
        console.error('Failed to fetch profile:', error);
      } finally {
        setIsLoading(false);
      }
    };

    fetchProfile();
  }, [currentUser]);

  // 管理者の場合、招待リンク・招待コード一覧を取得
  useEffect(() => {
    if (isAdmin) {
      fetchInviteLinks();
      fetchInviteCodes();
    }
  }, [isAdmin, organizationId]);

  // ユーザーが参加しているアプリ内団体を取得
  useEffect(() => {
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
          setUserOrganizations(result.organizations || []);
        }
      } catch (error) {
        console.error('Failed to fetch user organizations:', error);
      }
    };

    fetchUserOrganizations();
  }, []);

  // プッシュ通知の状態を初期化
  useEffect(() => {
    const initPushNotification = async () => {
      // ネイティブアプリ(Capacitor)の場合は常にサポートあり扱い
      if (isNativeApp()) {
        setPushNotificationSupported(true);
        // ネイティブの通知許可状態を確認
        try {
          const { PushNotifications } = await import('@capacitor/push-notifications');
          const status = await PushNotifications.checkPermissions();
          setPushNotificationEnabled(status.receive === 'granted');
        } catch (e) {
          console.error('Native push status check failed:', e);
        }
        return;
      }

      // ブラウザがプッシュ通知をサポートしているか確認
      const supported = isPushNotificationSupported();
      setPushNotificationSupported(supported);

      if (supported) {
        // Service Workerを登録
        await registerServiceWorker();
        // 現在の購読状態を確認（この端末の購読の持ち主が自分でなければ OFF 表示）
        const enabled = await isPushNotificationEnabled(currentUserId);
        setPushNotificationEnabled(enabled);
      }
    };

    initPushNotification();
  }, []);

  // プッシュ通知の有効/無効を切り替え（全団体共通）
  const handleTogglePushNotification = async () => {
    setIsTogglingPush(true);
    try {
      // ネイティブアプリ（Capacitor）の場合は FCM 経由で処理
      if (isNativeApp()) {
        if (pushNotificationEnabled) {
          // 無効化
          await removeFCMTokenFromServer();
          setPushNotificationEnabled(false);
          kwToast('プッシュ通知をオフにしました');
        } else {
          // 有効化
          const ok = await initializeNativePushNotifications(currentUserId);
          if (ok) {
            setPushNotificationEnabled(true);
            kwToast('プッシュ通知をオンにしました');
          } else {
            kwToast('プッシュ通知の設定に失敗しました。端末の設定で通知が許可されているか確認してください。', 'error');
          }
        }
        return;
      }

      // ブラウザの場合は従来通り Web Push (VAPID)
      if (pushNotificationEnabled) {
        // 無効化（全団体から）
        const success = await unsubscribeFromPushNotificationsForAllOrganizations(currentUserId);
        if (success) {
          setPushNotificationEnabled(false);
          kwToast('プッシュ通知をオフにしました');
        }
      } else {
        // 有効化（全団体に対して）
        const permission = await requestNotificationPermission();

        if (permission === 'denied') {
          kwToast('通知がブロックされています。ブラウザの設定から通知を許可してください。', 'error');
          return;
        }

        if (permission === 'granted') {
          const subscription = await subscribeToPushNotificationsForAllOrganizations(currentUserId);
          if (subscription) {
            setPushNotificationEnabled(true);
            kwToast('プッシュ通知をオンにしました');
          } else {
            kwToast('プッシュ通知の設定に失敗しました', 'error');
          }
        }
      }
    } catch (error) {
      console.error('Push notification toggle error:', error);
      kwToast('プッシュ通知の設定に失敗しました', 'error');
    } finally {
      setIsTogglingPush(false);
    }
  };

  const handleImageUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      setProfileImageFile(file);
      const reader = new FileReader();
      reader.onloadend = () => {
        setProfileImage(reader.result as string);
      };
      reader.readAsDataURL(file);
    }
  };

  const handleSaveProfile = async () => {
    if (!userName.trim()) {
      kwToast('名前を入力してください', 'error');
      return;
    }

    const kana = normalizeNameKana(nameKana);
    if (kana === null) {
      kwToast('ふりがなは ひらがな か カタカナ で入力してください', 'error');
      return;
    }

    setIsSavingProfile(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        kwToast('ログインセッションが切れています。再度ログインしてください。', 'error');
        return;
      }

      const formData = new FormData();
      formData.append('name', userName.trim());
      formData.append('nameKana', kana);
      formData.append('faculty', faculty);
      formData.append('department', department);
      formData.append('course', course.trim());
      formData.append('grade', grade);
      formData.append('livingSituation', livingSituation);
      formData.append('birthday', birthday);
      if (profileImageFile) {
        // アイコンの大きさ (512px) まで端末の中で縮めてから送る。数 MB の写真のままだと、
        // メンバー一覧やチャットでアイコンが出るまで時間がかかる
        const avatar = await compressImage(profileImageFile, AVATAR_OPTIONS);
        formData.append('profileImage', avatar, avatar.name);
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/users/profile`,
        {
          method: 'PUT',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
          body: formData,
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        kwToast('プロフィールを保存しました');
        setProfileImageFile(null);
        const savedKana = typeof result.nameKana === 'string' ? result.nameKana : kana;
        setNameKana(savedKana);
        // ホームの「やること」からふりがな未入力をすぐ消す
        const cur = getCached<any>(profileEndpoint())?.data;
        writeCache(profileEndpoint(), { ...(cur && typeof cur === 'object' ? cur : {}), name: result.name || userName.trim(), nameKana: savedKana, faculty, department, grade });
        if (onProfileUpdated) {
          onProfileUpdated(result.name, result.profileImageUrl);
        }
      } else {
        kwToast(result.error || 'プロフィールの保存に失敗しました', 'error');
      }
    } catch (error) {
      console.error('Profile save error:', error);
      kwToast('プロフィールの保存に失敗しました', 'error');
    } finally {
      setIsSavingProfile(false);
    }
  };

  const handleSaveBusyness = async (level: number) => {
    setBusynessLevel(level);
    setIsSavingBusyness(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/users/busyness`,
        {
          method: 'PUT',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ level }),
        }
      );

      const result = await response.json();
      if (!response.ok || !result.success) {
        console.error('Failed to save busyness:', result.error);
      }
    } catch (error) {
      console.error('Busyness save error:', error);
    } finally {
      setIsSavingBusyness(false);
    }
  };

  const openPasswordReset = () => {
    if (isResettingPassword) return;
    setShowPwConfirm(true);
    supabase.auth.getSession().then(({ data }) => setAccountEmail(data.session?.user?.email || '')).catch(() => {});
  };

  // 団体名の変更（管理者のみ）。メンバー全員の団体名・招待コードに入っている団体名もサーバーで直す
  const handleRenameOrganization = async () => {
    const name = orgNameInput.trim();
    if (!name || name === organizationName || isSavingOrgName) return;
    setIsSavingOrgName(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        kwToast('ログインセッションが切れています。再度ログインしてください。', 'error');
        return;
      }
      const res = await fetch(`https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${encodeURIComponent(organizationId)}/name`, {
        method: 'PUT',
        headers: { 'Authorization': `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const result = await res.json().catch(() => ({}));
      if (!res.ok || !result.success) {
        kwToast(result.error || '団体名を変えられませんでした', 'error');
        return;
      }
      onOrganizationRenamed?.(result.name || name);
      kwToast('団体名を変えました');
    } catch (e) {
      console.error('Rename organization error:', e);
      kwToast('団体名を変えられませんでした', 'error');
    } finally {
      setIsSavingOrgName(false);
    }
  };

  const handlePasswordReset = async () => {
    setIsResettingPassword(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        kwToast('ログインセッションが切れています。再度ログインしてください。', 'error');
        return;
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/auth/password-reset`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        kwToast('パスワード変更のメールを送りました。メールのリンクから新しいパスワードを決めてください', 'info', 7000);
        // セキュリティのためログアウト（onAuthStateChangeでログイン画面に遷移）
        // この端末の Web Push 購読から自分の分を外してからサインアウトする（失敗してもログアウトは続ける）
        await cleanupWebPushOnLogout(3000, currentUserId);
        const { error: signOutError } = await supabase.auth.signOut();
        if (signOutError) discardWebPushPendingLogout();
      } else {
        kwToast(result.error || 'メールを送れませんでした。時間をおいてお試しください', 'error');
      }
    } catch (error) {
      console.error('Password reset error:', error);
      kwToast('メールを送れませんでした。時間をおいてお試しください', 'error');
    } finally {
      setIsResettingPassword(false);
    }
  };

  const handleGenerateInviteCode = async () => {
    setIsGeneratingCode(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();

      if (!session) {
        kwToast('ログインセッションが切れています。再度ログインしてください。', 'error');
        return;
      }

      const response = await fetch(`https://${projectId}.supabase.co/functions/v1/make-server-04680042/invite-codes/generate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          organizationId: organizationId,
          organizationName: organizationName,
        }),
      });

      const result = await response.json();

      if (!response.ok) {
        kwToast(result.error || 'うまくいきませんでした', 'error');
        return;
      }

      // 招待コードを一覧に追加
      setInviteCodes([
        {
          code: result.inviteCode,
          expiresAt: result.expiresAt,
          createdAt: new Date().toISOString(),
          used: false,
        },
        ...inviteCodes
      ]);

      kwToast(`招待コード ${result.inviteCode} を作りました`);
    } catch (error) {
      console.error('Invite code generation error:', error);
      kwToast('招待コードの生成に失敗しました', 'error');
    } finally {
      setIsGeneratingCode(false);
    }
  };

  // 既存の招待コード一覧を取得（無期限コードの表示用）
  const fetchInviteCodes = async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/invite-codes/${organizationId}`,
        { headers: { 'Authorization': `Bearer ${session.access_token}` } }
      );
      const result = await response.json();
      if (response.ok && Array.isArray(result.inviteCodes)) {
        setInviteCodes(result.inviteCodes);
      }
    } catch (error) {
      console.error('Fetch invite codes error:', error);
    }
  };

  // 無期限(永続)招待コードを登録
  const handleSetPermanentCode = async () => {
    const code = permanentCodeInput.trim().toUpperCase();
    if (!/^[A-Z0-9]{4,12}$/.test(code)) {
      kwToast('招待コードは英数字4〜12文字で入力してください', 'error');
      return;
    }
    setSettingPermanent(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        kwToast('ログインセッションが切れています。再度ログインしてください。', 'error');
        return;
      }
      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/invite-codes/set-permanent`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${session.access_token}`,
          },
          body: JSON.stringify({ organizationId, organizationName, code }),
        }
      );
      const result = await response.json();
      if (response.ok && result.success) {
        setPermanentCodeInput('');
        await fetchInviteCodes();
        kwToast(`無期限の招待コードを「${result.inviteCode}」に設定しました`);
      } else {
        kwToast(result.error || '招待コードの設定に失敗しました', 'error');
      }
    } catch (error) {
      console.error('Set permanent invite code error:', error);
      kwToast('招待コードの設定に失敗しました', 'error');
    } finally {
      setSettingPermanent(false);
    }
  };

  // クリップボードコピー（フォールバック付き）
  const copyToClipboard = async (text: string): Promise<boolean> => {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch { /* fallback */ }
    // フォールバック: textarea経由でコピー
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.left = '-9999px';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      const success = document.execCommand('copy');
      document.body.removeChild(textarea);
      return success;
    } catch {
      return false;
    }
  };

  const handleCopyCode = async (code: string) => {
    await copyToClipboard(code);
    setCopiedCode(code);
    setTimeout(() => setCopiedCode(null), 2000);
  };

  // 招待リンク生成
  const handleGenerateInviteLink = async () => {
    setIsGeneratingLink(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        kwToast('ログインセッションが切れています。再度ログインしてください。', 'error');
        return;
      }

      const response = await fetch(`https://${projectId}.supabase.co/functions/v1/make-server-04680042/invite-links/generate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          organizationId: organizationId,
          organizationName: organizationName,
        }),
      });

      const result = await response.json();
      if (!response.ok) {
        kwToast(result.error || 'うまくいきませんでした', 'error');
        return;
      }

      const linkUrl = buildInviteUrl(result.token);

      // リスト更新
      setInviteLinks([
        { token: result.token, expiresAt: result.expiresAt, createdAt: new Date().toISOString() },
        ...inviteLinks
      ]);

      const copied = await copyToClipboard(linkUrl);
      if (copied) {
        setCopiedLink(result.token);
        setTimeout(() => setCopiedLink(null), 3000);
        kwToast('招待リンクを作ってコピーしました');
      } else {
        kwToast('招待リンクを作りました。下の「コピー」で写せます');
      }
    } catch (error) {
      console.error('Invite link generation error:', error);
      kwToast('招待リンクの生成に失敗しました', 'error');
    } finally {
      setIsGeneratingLink(false);
    }
  };

  // 無期限(永続)招待リンクの生成（団体ごとに1つ・何度でも使用可）
  const [showRegenLinkConfirm, setShowRegenLinkConfirm] = useState(false);
  // 既存の無期限リンクがある場合は、作り直しの確認窓を出す（古いリンクは使えなくなる）
  const requestPermanentLink = () => {
    if (isGeneratingPermanentLink) return;
    if (inviteLinks.some((l: any) => l.permanent)) setShowRegenLinkConfirm(true);
    else handleGeneratePermanentLink();
  };
  const handleGeneratePermanentLink = async () => {
    setShowRegenLinkConfirm(false);
    if (isGeneratingPermanentLink) return;
    setIsGeneratingPermanentLink(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        kwToast('ログインセッションが切れています。再度ログインしてください。', 'error');
        return;
      }
      const response = await fetch(`https://${projectId}.supabase.co/functions/v1/make-server-04680042/invite-links/generate-permanent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ organizationId, organizationName }),
      });
      const result = await response.json();
      if (!response.ok || !result.success) {
        kwToast(result.error || '招待リンクの生成に失敗しました', 'error');
        return;
      }
      // 一覧を更新（既存の無期限リンクを差し替え、一時リンクは保持）
      setInviteLinks(prev => [
        { token: result.token, permanent: true, createdAt: new Date().toISOString() },
        ...prev.filter((l: any) => !l.permanent),
      ]);
      const linkUrl = buildInviteUrl(result.token);
      const copied = await copyToClipboard(linkUrl);
      if (copied) {
        setCopiedLink(result.token);
        setTimeout(() => setCopiedLink(null), 3000);
        kwToast('無期限の招待リンクを作ってコピーしました');
      } else {
        kwToast('無期限の招待リンクを作りました。下の「コピー」で写せます');
      }
    } catch (error) {
      console.error('Permanent invite link generation error:', error);
      kwToast('招待リンクの生成に失敗しました', 'error');
    } finally {
      setIsGeneratingPermanentLink(false);
    }
  };

  // 招待リンクのコピー
  const handleCopyLink = async (token: string) => {
    const linkUrl = buildInviteUrl(token);
    const copied = await copyToClipboard(linkUrl);
    if (copied) {
      setCopiedLink(token);
      setTimeout(() => setCopiedLink(null), 2000);
    }
  };

  // 招待リンク一覧取得
  const fetchInviteLinks = async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/invite-links/${organizationId}`,
        {
          headers: { 'Authorization': `Bearer ${session.access_token}` },
        }
      );

      if (response.ok) {
        const result = await response.json();
        // サーバーは inviteLinks で返す（以前は result.links を読んでいて常に空になっていた）
        if (Array.isArray(result.inviteLinks)) {
          setInviteLinks(result.inviteLinks);
        }
      }
    } catch (error) {
      console.error('Fetch invite links error:', error);
    }
  };

  const handleJoinOrganization = async () => {
    if (!joinInviteCode.trim()) {
      kwToast('招待コードを入力してください', 'error');
      return;
    }

    setIsJoining(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();

      if (!session) {
        kwToast('ログインセッションが切れています。再度ログインしてください。', 'error');
        return;
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/join`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${session.access_token}`,
          },
          body: JSON.stringify({ inviteCode: joinInviteCode.trim().toUpperCase() }),
        }
      );

      const result = await response.json();

      if (!response.ok) {
        kwToast(result.error || 'うまくいきませんでした', 'error');
        return;
      }

      kwToast(result.message);
      setJoinInviteCode('');

      // 親コンポーネントに通知
      if (onOrganizationJoined && result.organization) {
        onOrganizationJoined({
          id: result.organization.id,
          name: result.organization.name,
          role: 'member',
        });
      }
    } catch (error) {
      console.error('Join organization error:', error);
      kwToast('団体への参加に失敗しました', 'error');
    } finally {
      setIsJoining(false);
    }
  };

  // 団体削除関連の関数
  const fetchDeleteStatus = async () => {
    setIsLoadingDeleteStatus(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/delete-request`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        setDeleteRequest(result.deleteRequest);
        setHasUserApproved(result.hasUserApproved);
        setApproverNames(result.approverNames || []);
        setPendingApproverNames(result.pendingApproverNames || []);
      }
    } catch (error) {
      console.error('Fetch delete status error:', error);
    } finally {
      setIsLoadingDeleteStatus(false);
    }
  };

  const handleRequestDelete = async () => {
    setIsRequestingDelete(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/delete-request`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        kwToast(result.message);
        await fetchDeleteStatus();
      } else {
        kwToast(result.error || '削除リクエストに失敗しました', 'error');
      }
    } catch (error) {
      console.error('Request delete error:', error);
      kwToast('削除リクエストに失敗しました', 'error');
    } finally {
      setIsRequestingDelete(false);
    }
  };

  const handleApproveDelete = async () => {
    setIsApprovingDelete(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/delete-approve`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        kwToast(result.message);
        await fetchDeleteStatus();
      } else {
        kwToast(result.error || '承認に失敗しました', 'error');
      }
    } catch (error) {
      console.error('Approve delete error:', error);
      kwToast('承認に失敗しました', 'error');
    } finally {
      setIsApprovingDelete(false);
    }
  };

  const handleCancelDelete = async () => {
    setIsCancellingDelete(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/delete-request`,
        {
          method: 'DELETE',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        kwToast(result.message);
        setDeleteRequest(null);
        setShowDeleteModal(false);
      } else {
        kwToast(result.error || 'キャンセルに失敗しました', 'error');
      }
    } catch (error) {
      console.error('Cancel delete error:', error);
      kwToast('キャンセルに失敗しました', 'error');
    } finally {
      setIsCancellingDelete(false);
    }
  };

  const handleExecuteDelete = async () => {
    if (deleteConfirmText !== organizationName) {
      kwToast('団体名が一致しません', 'error');
      return;
    }
    if (!accountingBackupConfirmed) {
      kwToast('会計データの控えを保存したことを確認してください', 'error');
      return;
    }

    setIsExecutingDelete(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/delete-execute`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        kwToast('団体を削除しました');
        setShowDeleteModal(false);
        if (onOrganizationDeleted) {
          onOrganizationDeleted();
        }
      } else {
        kwToast(result.error || '削除に失敗しました', 'error');
      }
    } catch (error) {
      console.error('Execute delete error:', error);
      kwToast('削除に失敗しました', 'error');
    } finally {
      setIsExecutingDelete(false);
    }
  };

  const handleAddExternalOrg = async () => {
    const trimmed = newExternalOrg.trim();
    if (!trimmed) return;
    if (externalOrganizations.includes(trimmed)) {
      kwToast('この団体は既に追加されています', 'error');
      return;
    }

    const newOrgs = [...externalOrganizations, trimmed];
    setExternalOrganizations(newOrgs);
    setNewExternalOrg('');

    // 即座に保存
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/users/external-organizations`,
        {
          method: 'PUT',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ externalOrganizations: newOrgs }),
        }
      );
    } catch (error) {
      console.error('Save external organizations error:', error);
    }
  };

  const handleRemoveExternalOrg = async (org: string) => {
    const newOrgs = externalOrganizations.filter(o => o !== org);
    setExternalOrganizations(newOrgs);

    // 即座に保存
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/users/external-organizations`,
        {
          method: 'PUT',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ externalOrganizations: newOrgs }),
        }
      );
    } catch (error) {
      console.error('Save external organizations error:', error);
    }
  };


  const handleSaveGoals = async () => {
    setIsSavingGoals(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        kwToast('ログインセッションが切れています。再度ログインしてください。', 'error');
        return;
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/users/goals`,
        {
          method: 'PUT',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ goals: goals.trim() }),
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        kwToast('目標を保存しました');
      } else {
        kwToast(result.error || '目標の保存に失敗しました', 'error');
      }
    } catch (error) {
      console.error('Save goals error:', error);
      kwToast('目標の保存に失敗しました', 'error');
    } finally {
      setIsSavingGoals(false);
    }
  };

  // 時間割を保存
  const handleSaveTimetable = async (): Promise<boolean> => {
    setIsSavingTimetable(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        kwToast('ログインセッションが切れています。再度ログインしてください。', 'error');
        return false;
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/users/timetable`,
        {
          method: 'PUT',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ timetable }),
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        kwToast('時間割を保存しました');
        setSavedTimetable(timetable);
        setTtImport(null);
        return true;
      }
      kwToast(result.error || '時間割の保存に失敗しました', 'error');
      return false;
    } catch (error) {
      console.error('Save timetable error:', error);
      kwToast('時間割の保存に失敗しました', 'error');
      return false;
    } finally {
      setIsSavingTimetable(false);
    }
  };

  // 読み取ったページの授業名を、表にそのまま入れる (表の中身は置き換わる。保存はまだしない)
  const applyTtPage = (page: TimetablePdfPage) => {
    const next: { [key: string]: string } = {};
    for (const [k, c] of Object.entries(page.cells)) next[k] = c.name;
    setTimetable(next);
    setEditingCell(null);
  };

  // 教務システムの時間割 PDF を端末の中で読み取る
  const handleTimetablePdf = async (file: File | undefined) => {
    if (!file) return;
    setIsReadingPdf(true);
    try {
      const pages = await readTimetablePdf(file);
      // 授業が入っているページを優先 (前期・後期が別ページのときは最初のもの)
      const index = Math.max(0, pages.findIndex((pg) => Object.keys(pg.cells).length > 0));
      setTtImport((prev) => ({ pages, index, before: prev ? prev.before : timetable }));
      applyTtPage(pages[index]);
      const n = Object.keys(pages[index].cells).length;
      if (n === 0) kwToast('授業が見つかりませんでした。手で入力してください', 'error');
    } catch (e) {
      console.error('Read timetable PDF error:', e);
      const msg = e instanceof TimetablePdfError ? e.message : 'PDF を読み取れませんでした';
      kwToast(`${msg}。手で入力してください`, 'error');
    } finally {
      setIsReadingPdf(false);
    }
  };

  const undoTtImport = () => {
    if (!ttImport) return;
    setTimetable(ttImport.before);
    setTtImport(null);
    setEditingCell(null);
  };

  // 時間割セルの編集開始
  const handleCellClick = (day: string, period: number) => {
    const key = `${day}-${period}`;
    setEditingCell(key);
    setEditValue(timetable[key] || '');
  };

  // 時間割セルの編集確定
  const handleCellBlur = () => {
    if (editingCell) {
      setTimetable(prev => ({
        ...prev,
        [editingCell]: editValue.trim()
      }));
      setEditingCell(null);
      setEditValue('');
    }
  };

  // Enter キーで確定
  const handleCellKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      handleCellBlur();
    } else if (e.key === 'Escape') {
      e.preventDefault(); // 窓を閉じる Esc(modalHistory)と二重に動かさない
      setEditingCell(null);
      setEditValue('');
    }
  };

  const formatDate = (dateString: string) => {
    const date = new Date(dateString);
    return date.toLocaleDateString('ja-JP', {
      year: 'numeric',
      month: 'long',
      day: 'numeric'
    });
  };

  const getBusynessLabel = (level: number) => {
    const labels = ['とても余裕', '余裕', '普通', '忙しい', 'とても忙しい'];
    return labels[level - 1];
  };

  const isPc = usePcLayout();
  const install = useInstallPrompt();
  // 時間割を保存せずに閉じたら、保存済みの内容に戻す (次に開いたとき保存済みに見えないように)
  const timetableOpen = isPc ? pcPage === 'timetable' : page === 'timetable';
  useEffect(() => {
    if (timetableOpen) return;
    setTimetable(savedTimetable);
    setTtImport(null);
    setEditingCell(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timetableOpen]);
  const setRootBase: React.CSSProperties = { overflow: 'visible', minHeight: '100%', maxWidth: 672, margin: '0 auto', background: 'transparent' };
  const setRoot = isPc ? pcWide(setRootBase) : setRootBase;

  if (isLoading) {
    return (
      <div className="kw" style={{ ...setRoot, display: 'grid', placeItems: 'center', color: 'var(--kw-sub)' }}>
        <Loader2 className="animate-spin" />
      </div>
    );
  }

  const shownPage = page ?? lastPageRef.current;
  const openPage = (p: SettingsPage) => { lastPageRef.current = p; setPage(p); };
  const pageTitles: Record<SettingsPage, string> = {
    profile: 'プロフィール設定', theme: 'テーマ・外観', orgs: '所属団体', goal: '目標・やりたいこと',
    busy: '忙しさメーター', notify: '通知', join: '他の団体に参加', calendar: 'カレンダーで購読',
    timetable: '時間割', orgInfo: '団体の情報', invite: '参加と招待', line: 'LINE連携', apple: 'Appleと連携', lineGroups: 'LINEグループ', install: 'ホーム画面に追加', share: 'KENDAI WORKSのリンクを共有',
  };
  // PC で右側に出している項目の行（薄い背景と左の色帯）
  const selStyle: React.CSSProperties = { background: 'var(--kw-p-soft)', boxShadow: 'inset 3px 0 0 var(--kw-p)' };
  const chev = <ChevronRight style={{ width: 18, height: 18, color: '#A3A9B5', flex: 'none' }} />;
  const navRow = (icon: React.ReactNode, label: string, onClick: () => void, value?: React.ReactNode, danger?: boolean, selected?: boolean) => (
    <button type="button" className="kw-row" aria-current={selected || undefined} style={{ width: '100%', textAlign: 'left', color: danger ? 'var(--kw-ng)' : undefined, ...(selected ? selStyle : null) }} onClick={onClick}>
      <span style={{ display: 'grid', placeItems: 'center', width: 24, flex: 'none', color: danger ? 'var(--kw-ng)' : 'var(--kw-sub)' }}>{icon}</span>
      <span className="kw-row-main"><b>{label}</b></span>
      {value != null && <span className="kw-sub kw-ellip" style={{ fontSize: 14, maxWidth: '45%' }}>{value}</span>}
      {!danger && chev}
    </button>
  );
  const ic = { width: 20, height: 20 };
  const stickyBar: React.CSSProperties = { position: 'sticky', bottom: 0, zIndex: 2, background: 'linear-gradient(to top, var(--kw-bg) 70%, transparent)', paddingBottom: 'calc(16px + env(safe-area-inset-bottom, 0px))' };
  const copyBtn = (label: string, onClick: () => void) => (
    <button type="button" className="kw-btn is-tonal is-sm" style={{ flex: 'none' }} onClick={onClick}><Copy />{label}</button>
  );

  // ページの本文と下のボタン置き場。PC は右側に左寄せで出す
  const pageBody: React.CSSProperties = isPc
    ? { gap: 16, overflowY: 'auto', minHeight: 0, maxWidth: 760, width: '100%', margin: 0 }
    : { gap: 16, overflowY: 'auto', minHeight: 0, maxWidth: 672, width: '100%', margin: '0 auto' };
  const pageBar: React.CSSProperties = isPc
    ? { maxWidth: 760, width: '100%', margin: 0, paddingBottom: 20 }
    : { maxWidth: 672, width: '100%', margin: '0 auto', paddingBottom: 'calc(16px + env(safe-area-inset-bottom, 0px))' };
  const barClass = `kw-actionbar${isPc ? ' pc-set-bar' : ''}`;

  // ===== 各設定ページの中身 =====
  const renderPage = (p: SettingsPage) => {
    if (p === 'profile') return (
      <>
        <main className="kw-body" style={pageBody}>
          {/* プロフィール画像 */}
          <div style={{ display: 'grid', placeItems: 'center', padding: '8px 0' }}>
            <div style={{ position: 'relative' }}>
              <div style={{ width: 96, height: 96, borderRadius: '50%', background: 'var(--kw-avatar-bg, #E3E7EE)', color: 'var(--kw-avatar-fg, #333A47)', display: 'grid', placeItems: 'center', overflow: 'hidden' }}>
                {profileImage ? <img src={profileImage} alt="プロフィール画像" style={{ width: '100%', height: '100%', objectFit: 'cover' }} /> : <User style={{ width: 44, height: 44 }} />}
              </div>
              <label aria-label="プロフィール画像を変更" style={{ position: 'absolute', right: -4, bottom: -4, width: 36, height: 36, borderRadius: '50%', background: 'var(--kw-p)', color: '#fff', display: 'grid', placeItems: 'center', border: '3px solid var(--kw-bg)', cursor: 'pointer' }}>
                <Camera style={{ width: 16, height: 16 }} />
                <input type="file" accept="image/*" onChange={handleImageUpload} hidden />
              </label>
            </div>
          </div>
          <div className="kw-form">
            <div className="kw-form-row">
              <label htmlFor="set-name">表示名</label>
              <input id="set-name" type="text" value={userName} onChange={(e) => setUserName(e.target.value)} placeholder="名前を入力" />
            </div>
            <div className="kw-form-row">
              <label htmlFor="set-kana">ふりがな</label>
              <input id="set-kana" type="text" value={nameKana} onChange={(e) => setNameKana(e.target.value)} placeholder="やまだ たろう" autoComplete="off" maxLength={40} />
            </div>
            <div className="kw-form-row">
              <label>現在の団体</label>
              <span className="kw-ellip" style={{ flex: 1, textAlign: 'right', color: 'var(--kw-sub)' }}>{organizationName}</span>
            </div>
          </div>
          <div className="kw-form">
            <div className="kw-form-row">
              <label htmlFor="set-faculty">学部</label>
              <select
                id="set-faculty"
                value={faculty}
                onChange={(e) => {
                  const newFaculty = e.target.value;
                  setFaculty(newFaculty);
                  setDepartment(''); // 学部変更時は学科をリセット
                  // 薬学部以外で5年・6年が選択されていた場合はリセット
                  if (newFaculty !== '薬学部' && (grade === '5' || grade === '6')) {
                    setGrade('');
                  }
                }}
              >
                <option value="">選択してください</option>
                {faculties.map((f) => (
                  <option key={f} value={f}>{f}</option>
                ))}
              </select>
              {chev}
            </div>
            <div className="kw-form-row">
              <label htmlFor="set-dept">学科</label>
              <select id="set-dept" value={department} onChange={(e) => setDepartment(e.target.value)} disabled={!faculty}>
                <option value="">選択してください</option>
                {faculty && facultyDepartments[faculty]?.map((d) => (
                  <option key={d} value={d}>{d}</option>
                ))}
              </select>
              {chev}
            </div>
            <div className="kw-form-row">
              <label htmlFor="set-course">コース</label>
              <input id="set-course" type="text" value={course} onChange={(e) => setCourse(e.target.value)} placeholder="任意" />
            </div>
            <div className="kw-form-row">
              <label htmlFor="set-grade">学年</label>
              <select id="set-grade" value={grade} onChange={(e) => setGrade(e.target.value)}>
                <option value="">選択してください</option>
                <option value="1">1年</option>
                <option value="2">2年</option>
                <option value="3">3年</option>
                <option value="4">4年</option>
                {faculty === '薬学部' && (
                  <>
                    <option value="5">5年</option>
                    <option value="6">6年</option>
                  </>
                )}
              </select>
              {chev}
            </div>
          </div>
          <div className="kw-form">
            <div className="kw-form-row">
              <label htmlFor="set-living">生活状況</label>
              <select id="set-living" value={livingSituation} onChange={(e) => setLivingSituation(e.target.value)}>
                <option value="">選択してください</option>
                <option value="一人暮らし">一人暮らし</option>
                <option value="実家暮らし">実家暮らし</option>
                <option value="寮生活">寮生活</option>
              </select>
              {chev}
            </div>
            <div className="kw-form-row">
              <label htmlFor="set-birthday">誕生日</label>
              {/* 日付入力は iOS Safari で大きく描画されがちなので、独自の見た目を外して他の入力欄と揃える */}
              <input id="set-birthday" type="date" value={birthday} onChange={(e) => setBirthday(e.target.value)} max="9999-12-31" style={{ WebkitAppearance: 'none', appearance: 'none', minWidth: 0, flex: '0 1 auto', marginLeft: 'auto', textAlign: 'right' }} />
            </div>
          </div>
        </main>
        <div className={barClass} style={pageBar}>
          <button className="kw-btn is-primary" onClick={handleSaveProfile} disabled={isSavingProfile}>
            {isSavingProfile ? <><Loader2 className="animate-spin" />保存中...</> : 'プロフィールを保存'}
          </button>
        </div>
      </>
    );

    if (p === 'theme') return (
      <main className="kw-body" style={pageBody}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 12 }}>
          {/* 団体専用テーマは、所属団体 (全団体) のいずれかが条件を満たす場合、
              またはプロフィール設定「団体を追加」で該当団体名を登録している場合のみ表示。
              公開保留 (hidden) のテーマは出さないが、適用中のものだけは選択状態が分かるよう残す */}
          {getAvailableThemes(userOrganizations.map(o => o.id), externalOrganizations, selectedTheme).map((t) => {
            const active = t.id === selectedTheme;
            const saving = savingTheme === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => handleSelectTheme(t.id)}
                disabled={!!savingTheme}
                aria-pressed={active}
                style={{ position: 'relative', textAlign: 'left', borderRadius: 20, overflow: 'hidden', padding: 0, background: '#ffffff', color: '#1F2430', boxShadow: active ? `inset 0 0 0 3px ${t.colors.primary}` : 'none', cursor: savingTheme ? 'default' : 'pointer' }}
              >
                {/* 配色プレビュー */}
                {/* キャラクター画像付きのテーマは下側に余白を足し、画像がバー/色見本に被らず「床」に立つように見せる */}
                <div style={{ position: 'relative', margin: 3, borderRadius: '17px 17px 0 0', padding: t.previewImage ? '12px 12px 26px' : '12px', background: `linear-gradient(135deg, ${t.colors.soft} 0%, #ffffff 100%)` }}>
                  <div style={{ height: 14, borderRadius: 7, marginBottom: 8, background: `linear-gradient(to right, ${t.colors.primary}, ${t.colors.secondary})` }} />
                  <div style={{ display: 'flex', gap: 6 }}>
                    <span style={{ width: 22, height: 22, borderRadius: 7, background: t.colors.primary }} />
                    <span style={{ width: 22, height: 22, borderRadius: 7, background: t.colors.secondary }} />
                    <span style={{ width: 22, height: 22, borderRadius: 7, background: t.colors.accent }} />
                    <span style={{ flex: 1, height: 22, borderRadius: 7, background: t.colors.soft }} />
                  </div>
                  {t.previewImage && (
                    <img src={t.previewImage} alt="" aria-hidden="true" style={{ position: 'absolute', right: 8, bottom: 0, height: 50, width: 'auto', pointerEvents: 'none' }} />
                  )}
                </div>
                <div style={{ padding: '10px 14px 14px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flexWrap: 'wrap' }}>
                    <b style={{ fontSize: 14 }}>{t.name}</b>
                    {t.restrictedLabel && (
                      <span style={{ fontSize: 10, fontWeight: 700, padding: '1px 7px', borderRadius: 999, background: t.colors.soft, color: t.colors.secondary, flex: 'none' }}>{t.restrictedLabel}</span>
                    )}
                  </span>
                  {active && (
                    saving ? (
                      <Loader2 className="animate-spin" style={{ width: 18, height: 18, color: t.colors.primary, flex: 'none' }} />
                    ) : (
                      <span style={{ width: 20, height: 20, borderRadius: '50%', background: t.colors.primary, color: '#fff', display: 'grid', placeItems: 'center', flex: 'none' }}>
                        <Check style={{ width: 13, height: 13, strokeWidth: 3 }} />
                      </span>
                    )
                  )}
                </div>
              </button>
            );
          })}
        </div>
        {themeMessage && (
          <div className={`kw-note${themeMessage.type === 'ok' ? ' is-info' : ''}`} style={{ overflowWrap: 'anywhere' }}>{themeMessage.text}</div>
        )}
      </main>
    );

    if (p === 'orgs') return (
      <main className="kw-body" style={pageBody}>
        <div className="kw-group">
          {userOrganizations.length === 0 && externalOrganizations.length === 0 && (
            <div className="kw-row"><span className="kw-row-main"><span>所属団体はありません</span></span></div>
          )}
          {/* アプリ内団体 */}
          {userOrganizations.map((org) => (
            <div key={`app-${org.id}`} className="kw-row">
              <OrgIcon organizationId={org.id} organizationName={org.name} style={{ width: 32, height: 32, fontSize: 13 }} />
              <span className="kw-row-main"><b style={{ overflowWrap: 'anywhere' }}>{org.name}</b></span>
            </div>
          ))}
          {/* 外部団体 */}
          {externalOrganizations.map((org) => (
            <div key={`ext-${org}`} className="kw-row" style={{ paddingRight: 8 }}>
              <Building2 style={{ ...ic, color: 'var(--kw-sub)', flex: 'none' }} />
              <span className="kw-row-main"><b style={{ overflowWrap: 'anywhere' }}>{org}</b></span>
              <button type="button" className="kw-icon-btn is-bare" aria-label={`${org}を削除`} onClick={() => handleRemoveExternalOrg(org)}><X /></button>
            </div>
          ))}
        </div>
        {/* 団体追加フォーム */}
        <div className="kw-field">
          <div className="kw-label">団体を追加</div>
          <div style={{ display: 'flex', gap: 8 }}>
            <input type="text" className="kw-input" aria-label="団体名" style={{ flex: 1, minWidth: 0 }} value={newExternalOrg} onChange={(e) => setNewExternalOrg(e.target.value)} onKeyPress={(e) => e.key === 'Enter' && handleAddExternalOrg()} placeholder="団体名を入力" />
            <button type="button" className="kw-btn is-tonal" style={{ flex: 'none' }} onClick={handleAddExternalOrg} disabled={!newExternalOrg.trim()}><Plus />追加</button>
          </div>
        </div>
      </main>
    );

    if (p === 'goal') return (
      <>
        <main className="kw-body" style={pageBody}>
          <textarea className="kw-input" aria-label="目標・やりたいこと" value={goals} onChange={(e) => setGoals(e.target.value)} placeholder="ここに入力してください" rows={8} style={{ height: 'auto', padding: '16px 18px', lineHeight: 1.7 }} />
        </main>
        <div className={barClass} style={pageBar}>
          <button className="kw-btn is-primary" onClick={handleSaveGoals} disabled={isSavingGoals}>
            {isSavingGoals ? <><Loader2 className="animate-spin" />保存中...</> : '目標を保存'}
          </button>
        </div>
      </>
    );

    if (p === 'busy') return (
      <main className="kw-body" style={pageBody}>
        <div className="kw-card" style={{ gap: 18 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <span className="kw-sub">現在のレベル</span>
            <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              {isSavingBusyness && <Loader2 className="animate-spin" style={{ width: 16, height: 16, color: 'var(--kw-sub)' }} />}
              <b style={{ fontSize: 20 }}>{getBusynessLabel(busynessLevel)}</b>
            </span>
          </div>
          <div className="kw-seg" role="group" aria-label="忙しさ">
            {[1, 2, 3, 4, 5].map(n => (
              <button key={n} type="button" className={busynessLevel === n ? 'is-on' : ''} aria-pressed={busynessLevel === n} aria-label={getBusynessLabel(n)} onClick={() => handleSaveBusyness(n)}>{n}</button>
            ))}
          </div>
          <div className="kw-sub" style={{ display: 'flex', justifyContent: 'space-between' }}>
            <span>余裕</span>
            <span>普通</span>
            <span>忙しい</span>
          </div>
        </div>
      </main>
    );

    if (p === 'calendar') return <CalendarFeedSettings />;
    if (p === 'line') return <LineLinkSettings bodyStyle={pageBody} />;
    if (p === 'apple') return <AppleLinkSettings bodyStyle={pageBody} />;
    if (p === 'lineGroups') return <LineGroupSettings organizationId={organizationId} bodyStyle={pageBody} />;

    if (p === 'timetable') return (
      <>
        <main className="kw-body" style={{ ...pageBody, padding: '10px 12px 24px' }}>
          <input ref={ttFileRef} type="file" accept="application/pdf,.pdf" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; handleTimetablePdf(f); }} />
          {!ttImport ? (
            <div className="kw-card" style={{ padding: 14, display: 'grid', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <FileUp style={{ width: 20, height: 20, color: 'var(--kw-p)', flex: 'none' }} />
                <b style={{ fontSize: 15 }}>時間割のPDFから入れる</b>
              </div>
              <p className="kw-sub" style={{ fontSize: 13, margin: 0 }}>教務システムで出した「学生時間割表」のPDFを選ぶと、授業名を表に入れます。PDFはこの端末の中で読み、送信しません。</p>
              <button type="button" className="kw-btn is-tonal" onClick={() => ttFileRef.current?.click()} disabled={isReadingPdf}>
                {isReadingPdf ? <><Loader2 className="animate-spin" />読み取り中...</> : <><FileUp />PDFを選ぶ</>}
              </button>
            </div>
          ) : (() => {
            const cur = ttImport.pages[ttImport.index];
            const n = Object.keys(cur.cells).length;
            return (
              <div className="kw-card" role="status" style={{ padding: 14, display: 'grid', gap: 10, boxShadow: 'inset 0 0 0 1.5px var(--kw-p)' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span className="kw-pill is-info">未保存</span>
                  <b style={{ fontSize: 15 }}>{cur.term ? `${cur.term}の` : ''}{n}コマを読み取りました</b>
                </div>
                <p className="kw-sub" style={{ fontSize: 13, margin: 0 }}>表を読み取った内容に置き換えました。違うところはマスを押して直し、最後に「時間割を保存」を押してください。</p>
                {ttImport.pages.length > 1 && (
                  <div className="kw-chips" role="group" aria-label="読み取る学期" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {ttImport.pages.map((pg, i) => (
                      <button key={i} type="button" className={`kw-chip${i === ttImport.index ? ' is-on' : ''}`} aria-pressed={i === ttImport.index} onClick={() => { setTtImport({ ...ttImport, index: i }); applyTtPage(pg); }}>
                        {pg.term || `${i + 1}ページ目`}
                      </button>
                    ))}
                  </div>
                )}
                {cur.skipped.length > 0 && (
                  <div className="kw-note" style={{ alignItems: 'flex-start' }}><AlertTriangle /><span>表に入らないため入れていません: {cur.skipped.join('、')}</span></div>
                )}
                {cur.unscheduled.length > 0 && (
                  <p className="kw-sub" style={{ fontSize: 13, margin: 0 }}>集中講義・不定期(表には入りません): {cur.unscheduled.join('、')}</p>
                )}
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button type="button" className="kw-btn is-tonal is-sm" onClick={undoTtImport}>読み取る前に戻す</button>
                  <button type="button" className="kw-btn is-tonal is-sm" onClick={() => ttFileRef.current?.click()} disabled={isReadingPdf}>
                    {isReadingPdf ? <><Loader2 className="animate-spin" />読み取り中...</> : '別のPDFを選ぶ'}
                  </button>
                </div>
              </div>
            );
          })()}
          <div className="kw-card" style={{ padding: 10, overflowX: 'auto' }}>
            <div style={{ display: 'grid', gridTemplateColumns: `28px repeat(${days.length}, minmax(52px, 1fr))`, gap: 4, minWidth: 300 }}>
              <span />
              {days.map(day => (
                <span key={day} className="kw-sub" style={{ textAlign: 'center', fontWeight: 700, padding: '4px 0' }}>{day}</span>
              ))}
              {periods.map(period => (
                <React.Fragment key={period}>
                  <span className="kw-sub kw-num" style={{ display: 'grid', placeItems: 'center', fontWeight: 700 }}>{period}</span>
                  {days.map(day => {
                    const cellKey = `${day}-${period}`;
                    const isEditing = editingCell === cellKey;
                    const value = timetable[cellKey] || '';
                    // PDF から入れたままのマスには教員名も小さく出す (読み取りの確かめ用)
                    const fromPdf = ttImport?.pages[ttImport.index].cells[cellKey];
                    const sub = fromPdf && fromPdf.name === value ? fromPdf.details[0] : '';
                    return isEditing ? (
                      <input
                        key={cellKey}
                        type="text"
                        value={editValue}
                        onChange={(e) => setEditValue(e.target.value)}
                        onBlur={handleCellBlur}
                        onKeyDown={handleCellKeyDown}
                        onFocus={(e) => {
                          // キーボード表示で入力欄が隠れないよう、描画後にスクロール位置を入力欄に合わせる
                          const el = e.currentTarget;
                          requestAnimationFrame(() => {
                            try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch { /* ignore */ }
                          });
                        }}
                        autoFocus
                        aria-label={`${day}曜 ${period}限`}
                        placeholder="科目名"
                        // iOS Safari は input の文字が 16px 未満だとフォーカス時に自動で拡大するため 16px にする
                        style={{ fontSize: 16, minWidth: 0, width: '100%', minHeight: 52, borderRadius: 12, border: 0, outline: 0, padding: '0 6px', textAlign: 'center', background: 'var(--kw-surface)', color: 'var(--kw-text)', boxShadow: 'inset 0 0 0 2px var(--kw-p)' }}
                      />
                    ) : (
                      <button key={cellKey} type="button" aria-label={`${day}曜 ${period}限 ${value || '未設定'}`} onClick={() => handleCellClick(day, period)} style={{ minHeight: 52, borderRadius: 12, background: value ? 'var(--kw-p-soft)' : 'var(--kw-soft)', color: value ? 'var(--kw-text)' : '#B4BAC4', fontSize: 12, fontWeight: 600, lineHeight: 1.3, padding: '4px 3px', wordBreak: 'break-all', minWidth: 0 }}>
                        {value || '+'}
                        {sub && <span style={{ display: 'block', fontSize: 10, fontWeight: 500, color: 'var(--kw-sub)', marginTop: 2 }}>{sub}</span>}
                      </button>
                    );
                  })}
                </React.Fragment>
              ))}
            </div>
          </div>
        </main>
        <div className={barClass} style={pageBar}>
          <button className="kw-btn is-primary" onClick={async () => { const ok = await handleSaveTimetable(); if (ok && !isPc) setPage(null); }} disabled={isSavingTimetable}>
            {isSavingTimetable ? <><Loader2 className="animate-spin" />保存中...</> : '時間割を保存'}
          </button>
        </div>
      </>
    );

    // ===== KENDAI WORKSのリンクを共有（アプリのURLを送る。団体への招待とは別） =====
    if (p === 'share') {
      const canShare = canShareApp();
      const onShare = async () => {
        const r = await shareApp();
        if (r === 'unavailable') kwToast('共有メニューを開けませんでした。コピーして送ってください', 'error');
      };
      const onCopy = async () => {
        if (await copyToClipboard(APP_URL)) kwToast('リンクをコピーしました');
        else kwToast('コピーできませんでした', 'error');
      };
      return (
        <main className="kw-body" style={{ ...pageBody, gap: 20 }}>
          <section className="kw-card" style={{ gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <img src="/icon-192x192.png" alt="" width={48} height={48} style={{ borderRadius: 12, flex: 'none' }} />
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                <b style={{ fontSize: 16 }}>KENDAI WORKS</b>
                <span className="kw-sub kw-ellip" style={{ fontSize: 13 }}>{APP_URL.replace(/^https:\/\//, '')}</span>
              </div>
            </div>
            <p style={{ fontSize: 14, lineHeight: 1.7, margin: 0, overflowWrap: 'anywhere' }}>{APP_SHARE_TEXT}<br />{APP_URL}</p>
          </section>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, ...(isPc ? { maxWidth: 360 } : null) }}>
            {canShare && <button type="button" className="kw-btn is-primary" onClick={onShare}><Share2 />共有する</button>}
            <button type="button" className={`kw-btn ${canShare ? 'is-secondary' : 'is-primary'}`} onClick={() => { void openLineShare(); }}><MessageCircle />LINEで送る</button>
            <button type="button" className="kw-btn is-secondary" onClick={onCopy}><Copy />リンクをコピー</button>
          </div>
        </main>
      );
    }

    // ===== ホーム画面に追加（インストールの確認を出せないときの手順） =====
    if (p === 'install') {
      const added = install.platform === 'standalone' || install.installed;
      const step = (n: number, title: React.ReactNode, sub?: React.ReactNode) => (
        <div className="kw-step" key={n}>
          <span className="kw-step-mark">
            <span className="kw-step-dot" style={{ background: 'var(--kw-p)', borderColor: 'var(--kw-p)', fontSize: 13, fontWeight: 700 }}>{n}</span>
            <span className="kw-step-line" />
          </span>
          <span className="kw-step-body"><b>{title}</b>{sub && <span style={{ marginTop: 2, lineHeight: 1.6 }}>{sub}</span>}</span>
        </div>
      );
      const inl = { width: 16, height: 16, display: 'inline', verticalAlign: '-3px', margin: '0 2px' } as React.CSSProperties;
      return (
        <main className="kw-body" style={{ ...pageBody, gap: 20 }}>
          {added ? (
            <div className="kw-note is-info" role="status"><Check />ホーム画面に追加済みです。次からはホーム画面のアイコンから開けます</div>
          ) : (
            <>
              <p className="kw-sub" style={{ fontSize: 14, lineHeight: 1.7, padding: '0 4px' }}>
                ホーム画面にアイコンを置くと、アプリのようにすぐ開けます。{install.platform === 'ios' ? 'iPhone・iPad では、次の手順で追加します。' : 'お使いのブラウザでは、次の手順で追加します。'}
              </p>
              {install.canPrompt && (
                <button type="button" className="kw-btn is-primary" style={{ alignSelf: 'flex-start' }} onClick={handleInstall}><Smartphone />ホーム画面に追加</button>
              )}
              {install.platform === 'ios' && (
                <section className="kw-card">
                  <div className="kw-steps">
                    {step(1, <>共有ボタン<Share style={inl} />を押す</>, <>Safari の画面の下（iPad は右上）にあります。見当たらないときは<MoreHorizontal style={inl} />の中にあります</>)}
                    {step(2, <>「ホーム画面に追加」<SquarePlus style={inl} />を選ぶ</>, '出てこないときは、一覧を下へずらすか「さらに表示」を押してください')}
                    {step(3, '右上の「追加」を押す', 'ホーム画面に KENDAI WORKS のアイコンが出ます')}
                  </div>
                </section>
              )}
              {install.platform === 'android' && (
                <section className="kw-card">
                  <div className="kw-steps">
                    {step(1, <>Chrome の右上の<MoreVertical style={inl} />を押す</>)}
                    {step(2, '「ホーム画面に追加」または「アプリをインストール」を選ぶ')}
                    {step(3, '「インストール」を押す', 'ホーム画面に KENDAI WORKS のアイコンが出ます')}
                  </div>
                </section>
              )}
              {install.platform === 'desktop' && (
                <section className="kw-card" style={{ gap: 12 }}>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <b style={{ fontSize: 15 }}>Chrome</b>
                    <span className="kw-sub" style={{ fontSize: 14, lineHeight: 1.6 }}>アドレスバーの右端にあるインストールの印を押すか、右上の<MoreVertical style={inl} />から「キャスト、保存、共有」→「ページをアプリとしてインストール」</span>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <b style={{ fontSize: 15 }}>Microsoft Edge</b>
                    <span className="kw-sub" style={{ fontSize: 14, lineHeight: 1.6 }}>右上の<MoreHorizontal style={inl} />から「アプリ」→「このサイトをアプリとしてインストール」</span>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <b style={{ fontSize: 15 }}>Safari（Mac）</b>
                    <span className="kw-sub" style={{ fontSize: 14, lineHeight: 1.6 }}>画面上のメニューの「ファイル」→「Dock に追加」</span>
                  </div>
                </section>
              )}
              <p className="kw-sub" style={{ fontSize: 13, lineHeight: 1.6, padding: '0 4px' }}>
                {install.platform === 'ios'
                  ? 'LINE などのアプリの中で開いているときは、Safari で開き直してから追加してください。'
                  : 'LINE などのアプリの中で開いているときは、ブラウザで開き直してから追加してください。すでに追加しているときは、ブラウザのメニューに追加の項目が出ないので、ホーム画面のアイコンから開いてください。'}
              </p>
            </>
          )}
        </main>
      );
    }

    // ===== 管理者設定: 団体の情報（団体名・アイコン） =====
    if (p === 'orgInfo') return (
      <>
        <main className="kw-body" style={{ ...pageBody, gap: 24 }}>
          <section className="kw-sec">
            <div className="kw-sec-h"><h2>団体名</h2></div>
            <input type="text" className="kw-input" aria-label="団体名" value={orgNameInput} onChange={(e) => setOrgNameInput(e.target.value)} maxLength={50} placeholder="団体名を入力" disabled={isSavingOrgName} />
            <p className="kw-sub" style={{ fontSize: 13, padding: '0 4px' }}>変えると、メンバー全員の画面の団体名が変わります（50文字まで）。</p>
          </section>
          {/* 団体アイコン: 団体の選択画面・メニューなど、団体名の頭文字が出ていた場所に表示される */}
          <section className="kw-sec">
            <div className="kw-sec-h"><h2>団体アイコン</h2></div>
            <div className="kw-card" style={{ flexDirection: 'row', alignItems: 'center', gap: 16 }}>
              <OrgIcon organizationId={organizationId} organizationName={organizationName} style={{ width: 64, height: 64, fontSize: 24 }} />
              <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 10 }}>
                <span className="kw-sub" style={{ fontSize: 13 }}>団体の選択画面やメニューに表示されます。画像は真ん中で正方形に切り抜かれます。</span>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <label className="kw-btn is-tonal" style={{ cursor: orgIconBusy ? 'default' : 'pointer', opacity: orgIconBusy ? 0.6 : 1 }}>
                    {orgIconBusy ? <Loader2 className="animate-spin" /> : <Camera />}
                    {orgIconBusy ? '保存中...' : orgIcon ? '画像を変更' : '画像を選ぶ'}
                    <input type="file" accept="image/*" onChange={handleOrgIconFile} hidden disabled={orgIconBusy} />
                  </label>
                  {orgIcon && (
                    <button type="button" className="kw-btn is-text is-sub" onClick={() => setShowOrgIconDelete(true)} disabled={orgIconBusy}><Trash2 />削除</button>
                  )}
                </div>
              </div>
            </div>
            {orgIconMessage && (
              <div className={`kw-note${orgIconMessage.type === 'ok' ? ' is-info' : ''}`} role="status">{orgIconMessage.text}</div>
            )}
          </section>
        </main>
        <div className={barClass} style={pageBar}>
          <button className="kw-btn is-primary" onClick={handleRenameOrganization} disabled={isSavingOrgName || !orgNameInput.trim() || orgNameInput.trim() === organizationName}>
            {isSavingOrgName ? <><Loader2 className="animate-spin" />保存中...</> : '団体名を保存'}
          </button>
        </div>
      </>
    );

    // ===== 管理者設定: 参加と招待 =====
    if (p === 'invite') return (
      <main className="kw-body" style={{ ...pageBody, gap: 24 }}>
        {/* 参加の承認: オンの団体は、招待で参加しようとした人が承認待ちになる */}
        <JoinApprovalSetting organizationId={organizationId} />

        <p className="kw-sub" style={{ fontSize: 13, padding: '0 4px', marginBottom: -8 }}>招待リンクは、開いた人がそのまま参加できます。招待コードは、アプリの「設定 → 他の団体に参加」で入力してもらいます。</p>

        {/* 無期限の招待リンク（団体ごとに1つ・何度でも使用可） */}
        <section className="kw-sec">
          <div className="kw-sec-h">
            <h2>無期限の招待リンク</h2>
            <button type="button" className="kw-btn is-text" onClick={requestPermanentLink} disabled={isGeneratingPermanentLink}>
              {permanentLink ? <RefreshCw /> : <Plus />}{isGeneratingPermanentLink ? '作成中...' : (permanentLink ? '作り直す' : 'リンクを作る')}
            </button>
          </div>
          {permanentLink && (
            <div className="kw-group">
              <div className="kw-row">
                <span className="kw-row-main"><span style={{ overflowWrap: 'anywhere', color: 'var(--kw-text)' }} title={permUrl}>{permUrl}</span></span>
                {copyBtn(copiedLink === permanentLink.token ? 'コピー済み' : 'コピー', () => handleCopyLink(permanentLink.token))}
              </div>
            </div>
          )}
        </section>

        {/* 一時的な招待リンク（24時間有効・何度でも使用可能） */}
        <section className="kw-sec">
          <div className="kw-sec-h">
            <h2>招待リンク（24時間）</h2>
            <button type="button" className="kw-btn is-text" onClick={handleGenerateInviteLink} disabled={isGeneratingLink}><Plus />{isGeneratingLink ? '作成中...' : 'リンクを作る'}</button>
          </div>
          {tempLinks.length > 0 && (
            <div className="kw-group">
              {tempLinks.map((link) => (
                <div key={link.token} className="kw-row">
                  <span className="kw-row-main">
                    <b className="kw-ellip">...?invite={link.token.slice(0, 8)}...</b>
                    <span>有効期限 {formatDate(link.expiresAt)}</span>
                  </span>
                  {copyBtn(copiedLink === link.token ? 'コピー済み' : 'コピー', () => handleCopyLink(link.token))}
                </div>
              ))}
            </div>
          )}
        </section>

        {/* 無期限(永続)招待コード */}
        <section className="kw-sec">
          <div className="kw-sec-h"><h2>無期限の招待コード</h2></div>
          <div className="kw-card" style={{ gap: 14 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
              {permanentCode ? (
                <>
                  <b className="kw-num" style={{ fontSize: 24, letterSpacing: '0.14em', overflowWrap: 'anywhere', minWidth: 0 }}>{permanentCode.code}</b>
                  {copyBtn(copiedCode === permanentCode.code ? 'コピー済み' : 'コピー', () => handleCopyCode(permanentCode.code))}
                </>
              ) : (
                <span className="kw-sub">まだ設定されていません</span>
              )}
            </div>
            <div style={{ display: 'flex', gap: 8, paddingTop: 14, borderTop: '1px solid var(--kw-line)' }}>
              <input type="text" className="kw-input" aria-label="無期限の招待コード（英数字4〜12文字）" style={{ flex: 1, minWidth: 0, letterSpacing: '0.12em', fontWeight: 600 }} value={permanentCodeInput} onChange={(e) => setPermanentCodeInput(e.target.value.toUpperCase())} placeholder="英数字4〜12文字" maxLength={12} autoCapitalize="characters" autoComplete="off" disabled={settingPermanent} />
              <button type="button" className="kw-btn is-tonal" style={{ flex: 'none' }} onClick={handleSetPermanentCode} disabled={settingPermanent || !permanentCodeInput.trim()}>{settingPermanent ? '設定中...' : (permanentCode ? '変更する' : '設定する')}</button>
            </div>
          </div>
        </section>

        {/* 使い切りの招待コード（30日間） */}
        <section className="kw-sec">
          <div className="kw-sec-h">
            <h2>招待コード（30日間）</h2>
            <button type="button" className="kw-btn is-text" onClick={handleGenerateInviteCode} disabled={isGeneratingCode}><Plus />{isGeneratingCode ? '作成中...' : 'コードを作る'}</button>
          </div>
          {tempCodes.length > 0 && (
            <div className="kw-group">
              {tempCodes.map((code) => (
                <div key={code.code} className="kw-row">
                  <span className="kw-row-main">
                    <b className="kw-num" style={{ letterSpacing: '0.1em' }}>{code.code}</b>
                    <span>有効期限 {formatDate(code.expiresAt)}</span>
                  </span>
                  {copyBtn(copiedCode === code.code ? 'コピー済み' : 'コピー', () => handleCopyCode(code.code))}
                </div>
              ))}
            </div>
          )}
        </section>
      </main>
    );

    if (p === 'notify') return (
      <main className="kw-body" style={pageBody}>
        {!pushNotificationSupported ? (
          <div className="kw-note">お使いのブラウザはプッシュ通知に対応していません</div>
        ) : (
          <div className="kw-group">
            <div className="kw-row">
              <span className="kw-row-main"><b>プッシュ通知を受け取る</b><span>{pushNotificationEnabled ? 'この端末に知らせます（所属するすべての団体）' : 'オフでも、アプリのベルの一覧には届きます'}</span></span>
              {isTogglingPush && <Loader2 className="animate-spin" style={{ width: 18, height: 18, color: 'var(--kw-sub)' }} />}
              <button type="button" role="switch" aria-checked={pushNotificationEnabled} aria-label="プッシュ通知を受け取る" className={`kw-switch${pushNotificationEnabled ? ' is-on' : ''}`} onClick={handleTogglePushNotification} disabled={isTogglingPush} style={{ opacity: isTogglingPush ? 0.5 : 1 }} />
            </div>
          </div>
        )}
        {/* ネイティブアプリではこの警告は表示しない（Web Notification APIに依存するため） */}
        {pushNotificationSupported && !isNativeApp() && getNotificationPermission() === 'denied' && (
          <div className="kw-note">通知がブロックされています。ブラウザの設定から許可してください</div>
        )}
        {/* 機能ごとの通知オン/オフ */}
        <section className="kw-sec">
          <div className="kw-sec-h"><h2>機能ごとの通知</h2></div>
          <p className="kw-sub" style={{ fontSize: 13, padding: '0 4px' }}>オフにした機能は、アプリのベルの一覧にもプッシュ通知にも届きません。全体通知はいつも届きます。</p>
          <div className="kw-group">
            {NOTIF_FEATURES.filter(f => !(f.key === 'drive' && isNativeApp())).map(f => (
              <div key={f.key} className="kw-row" style={{ minHeight: 58 }}>
                <span className="kw-row-main"><b>{f.label}</b></span>
                <button type="button" role="switch" aria-checked={!!notifPrefs[f.key]} aria-label={f.label} className={`kw-switch${notifPrefs[f.key] ? ' is-on' : ''}`} onClick={() => handleToggleNotifPref(f.key)} disabled={savingNotifKey === f.key} style={{ opacity: savingNotifKey === f.key ? 0.5 : 1 }} />
              </div>
            ))}
          </div>
        </section>
      </main>
    );

    // 他の団体に参加
    return (
      <>
        <main className="kw-body" style={pageBody}>
          <div className="kw-field">
            <div className="kw-label">招待コード</div>
            <input type="text" className="kw-input" aria-label="招待コード" value={joinInviteCode} onChange={(e) => setJoinInviteCode(e.target.value.toUpperCase())} placeholder="招待コードを入力" maxLength={12} autoCapitalize="characters" autoComplete="off" style={{ textTransform: 'uppercase', letterSpacing: '0.12em', fontWeight: 600 }} />
          </div>
        </main>
        <div className={barClass} style={pageBar}>
          <button className="kw-btn is-primary" onClick={handleJoinOrganization} disabled={isJoining || !joinInviteCode.trim()}>{isJoining ? '参加中...' : '参加'}</button>
        </div>
      </>
    );
  };

  const permanentCode = inviteCodes.find((c: any) => c.permanent);
  const tempCodes = inviteCodes.filter((c: any) => !c.permanent && !(c.expiresAt && new Date(c.expiresAt) < new Date()));
  const handleOrgIconFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setOrgIconMessage({ type: 'ng', text: '画像ファイルを選んでください' });
      return;
    }
    setOrgIconBusy(true);
    setOrgIconMessage(null);
    try {
      let dataUrl: string;
      try {
        dataUrl = await makeOrgIconDataUrl(file);
      } catch {
        throw new Error('この画像は読み込めませんでした。JPEG か PNG の画像をお試しください');
      }
      await uploadOrgIcon(organizationId, dataUrl);
      setOrgIconMessage({ type: 'ok', text: '団体アイコンを設定しました' });
    } catch (err) {
      setOrgIconMessage({ type: 'ng', text: err instanceof Error ? err.message : '団体アイコンの保存に失敗しました' });
    } finally {
      setOrgIconBusy(false);
    }
  };

  const handleOrgIconDelete = async () => {
    setShowOrgIconDelete(false);
    setOrgIconBusy(true);
    setOrgIconMessage(null);
    try {
      await deleteOrgIcon(organizationId);
      setOrgIconMessage({ type: 'ok', text: '団体アイコンを削除しました' });
    } catch (err) {
      setOrgIconMessage({ type: 'ng', text: err instanceof Error ? err.message : '団体アイコンの削除に失敗しました' });
    } finally {
      setOrgIconBusy(false);
    }
  };

  const permanentLink = inviteLinks.find((l: any) => l.permanent);
  const permUrl = permanentLink ? buildInviteUrl(permanentLink.token) : '';
  const tempLinks = inviteLinks.filter((link: any) => !link.permanent && !(link.expiresAt && new Date(link.expiresAt) < new Date()));

  // ホーム画面に追加: 確認を出せるブラウザ(Android・PC の Chrome / Edge)はすぐ出し、
  // 出せないとき(iPhone・iPad など)は手順のページを開く
  const handleInstall = async () => {
    const r = await promptInstall();
    if (r === 'accepted') kwToast('ホーム画面に追加しました');
    else if (r === 'unavailable') go('install');
  };
  const installValue = install.platform === 'standalone' || install.installed ? '追加済み' : undefined;

  // 行を押したとき: スマホは全画面のページ、PC は右側を切り替える
  const go = (p: SettingsPage) => { if (isPc) setPcPage(p); else openPage(p); };
  const on = (p: SettingsPage) => isPc && pcPage === p;
  const adminPages: SettingsPage[] = ['orgInfo', 'invite'];
  const paneOk = mode === 'admin' ? adminPages.includes(pcPage) : !adminPages.includes(pcPage);

  // 部門管理（管理者設定から開いたとき）
  if (showDepartments) {
    return (
      <DepartmentManagement
        organizationId={organizationId}
        organizationName={organizationName}
        currentUserRole={currentUserRole}
        backLabel="管理者設定"
        onBack={() => setShowDepartments(false)}
      />
    );
  }

  return (
    <div className={`kw kw-enter${isPc ? ' pc-split' : ''}`} style={isPc ? { ...pcWide(setRootBase), margin: 0 } : setRoot}>
      {isPc ? (
        <PcPageHead title={mode === 'admin' ? '管理者設定' : '設定'} />
      ) : (
      <header className="kw-top is-sub">
        <button className="kw-icon-btn" aria-label="戻る" onClick={onBack}><ChevronLeft /></button>
        <h1>{mode === 'admin' ? '管理者設定' : '設定'}</h1>
        <span className="kw-top-space" />
      </header>
      )}

      {/* PC: 右側に選んだ項目の中身 */}
      {isPc && paneOk && (mode !== 'admin' || isAdmin) && createPortal(
        <div className="kw pc-pane" key={pcPage} style={{ display: 'flex', flexDirection: 'column' }}>
          <div className="pc-pane-head"><h2 style={{ fontSize: 22, fontWeight: 700 }}>{pageTitles[pcPage]}</h2></div>
          {renderPage(pcPage)}
        </div>,
        document.body,
      )}

      {/* ===== 通常の設定（mode === 'user'）===== */}
      {mode === 'user' && (
        <main className="kw-body" style={{ gap: 20 }}>
          {/* プロフィール */}
          <button type="button" className="kw-card kw-press" style={{ flexDirection: 'row', alignItems: 'center', gap: 16, textAlign: 'left', background: 'var(--kw-surface)' }} onClick={() => go('profile')}>
            <span style={{ width: 60, height: 60, borderRadius: '50%', background: 'var(--kw-avatar-bg, #E3E7EE)', color: 'var(--kw-avatar-fg, #333A47)', display: 'grid', placeItems: 'center', overflow: 'hidden', flex: 'none' }}>
              {profileImage ? <img src={profileImage} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} /> : <User style={{ width: 28, height: 28 }} />}
            </span>
            <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
              <b className="kw-ellip" style={{ fontSize: 18 }}>{userName || currentUser}</b>
              <span className="kw-sub kw-ellip">{organizationName}</span>
            </span>
            {chev}
          </button>

          <div className="kw-group">
            {navRow(<User style={ic} />, 'プロフィール設定', () => go('profile'), undefined, false, on('profile'))}
            {navRow(<Palette style={ic} />, 'テーマ・外観', () => go('theme'), undefined, false, on('theme'))}
            {navRow(<Calendar style={ic} />, '時間割', () => go('timetable'), undefined, false, on('timetable'))}
            {navRow(<CalendarPlus style={ic} />, 'カレンダーで購読', () => go('calendar'), undefined, false, on('calendar'))}
            {navRow(<Building2 style={ic} />, '所属団体', () => go('orgs'), userOrganizations.length + externalOrganizations.length, false, on('orgs'))}
            {navRow(<Target style={ic} />, '目標・やりたいこと', () => go('goal'), undefined, false, on('goal'))}
            {navRow(<Activity style={ic} />, '忙しさメーター', () => go('busy'), getBusynessLabel(busynessLevel), false, on('busy'))}
          </div>

          <div className="kw-group">
            {navRow(<Bell style={ic} />, '通知', () => go('notify'), pushNotificationSupported ? (pushNotificationEnabled ? 'プッシュ オン' : 'プッシュ オフ') : undefined, false, on('notify'))}
            {navRow(<MessageCircle style={ic} />, 'LINE連携', () => go('line'), undefined, false, on('line'))}
            {navRow(<Users style={ic} />, 'LINEグループ', () => go('lineGroups'), undefined, false, on('lineGroups'))}
            {/* iOS アプリ (部品が入った版) だけ */}
            {canUseAppleSignIn() && navRow(<AppleIcon style={ic} />, 'Appleと連携', () => go('apple'), undefined, false, on('apple'))}
            {navRow(<Lock style={ic} />, 'パスワードを変更', openPasswordReset)}
            {navRow(<UserPlus style={ic} />, '他の団体に参加', () => go('join'), undefined, false, on('join'))}
            {/* Android アプリの中では出さない */}
            {install.platform !== 'native' && navRow(<Smartphone style={ic} />, 'ホーム画面に追加', () => (install.canPrompt ? handleInstall() : go('install')), installValue, false, on('install'))}
            {navRow(<Share2 style={ic} />, 'KENDAI WORKSのリンクを共有', () => go('share'), undefined, false, on('share'))}
          </div>

          {/* 規約・ポリシー */}
          <div className="kw-group">
            {navRow(<FileText style={ic} />, '利用規約', () => setOpenLegalDoc('terms'))}
            {navRow(<Shield style={ic} />, 'プライバシーポリシー', () => setOpenLegalDoc('privacy'))}
          </div>

          {/* アカウント削除（危険操作） */}
          <div className="kw-group">
            {navRow(<Trash2 style={ic} />, 'アカウントを削除', () => { setDeleteAccountConfirmText(''); setShowDeleteAccountModal(true); }, undefined, true)}
          </div>
        </main>
      )}

      {/* ===== 管理者設定（mode === 'admin' のみ） ===== */}
      {mode === 'admin' && isAdmin && (
        <main className="kw-body" style={{ gap: 20 }}>
          <div className="kw-group">
            {navRow(<Building2 style={ic} />, '団体の情報', () => go('orgInfo'), organizationName, false, on('orgInfo'))}
            {navRow(<UserPlus style={ic} />, '参加と招待', () => go('invite'), undefined, false, on('invite'))}
          </div>
          <div className="kw-group">
            {onOpenFiscalYear && fiscalLabel && navRow(<Calendar style={ic} />, '年度の切り替え', onOpenFiscalYear, fiscalLabel)}
            {navRow(<LayoutGrid style={ic} />, '部門管理', () => setShowDepartments(true))}
          </div>
          {/* 団体削除（すべての管理者の承認が必要） */}
          <div className="kw-group">
            {navRow(<Trash2 style={ic} />, '団体を削除', () => { setShowDeleteModal(true); fetchDeleteStatus(); }, undefined, true)}
          </div>
        </main>
      )}

      {/* スマホ: 各設定ページ（全画面。戻るボタンでも閉じる） */}
      {!isPc && pageModal.render && shownPage && createPortal(
        <div className="kw kw-full kw-enter" style={{ position: 'fixed', inset: 0, zIndex: 45, paddingTop: 'env(safe-area-inset-top, 0px)', opacity: pageModal.closing ? 0 : 1, transition: 'opacity .2s ease' }}>
          <header className="kw-top is-sub">
            <button className="kw-icon-btn" aria-label="戻る" onClick={pageModal.requestClose}><ChevronLeft /></button>
            <h1>{pageTitles[shownPage]}</h1>
            <span className="kw-top-space" />
          </header>
          {renderPage(shownPage)}
        </div>, document.body)}

      {/* 団体アイコンの削除・無期限リンクの作り直し・パスワード変更の確認 */}
      <ConfirmDialog
        isOpen={showOrgIconDelete}
        title="団体アイコンを削除しますか？"
        message="削除すると、団体名の頭文字の表示に戻ります。"
        confirmText="削除"
        onConfirm={handleOrgIconDelete}
        onCancel={() => setShowOrgIconDelete(false)}
      />
      <ConfirmDialog
        isOpen={showRegenLinkConfirm}
        title="無期限の招待リンクを作り直しますか？"
        message="今のリンクは使えなくなります。すでに配ったリンクから参加することもできなくなります。"
        confirmText="作り直す"
        danger
        onConfirm={handleGeneratePermanentLink}
        onCancel={() => setShowRegenLinkConfirm(false)}
      />
      <ConfirmDialog
        isOpen={showPwConfirm}
        title="パスワード変更のメールを送りますか？"
        message={`${accountEmail ? `${accountEmail} に` : '登録しているメールアドレスに'}、新しいパスワードを決めるためのメールを送ります。\n送ったあと、この端末ではいったんログアウトします。`}
        confirmText="メールを送る"
        danger={false}
        onConfirm={() => { setShowPwConfirm(false); handlePasswordReset(); }}
        onCancel={() => setShowPwConfirm(false)}
      />

      {/* アカウント削除 確認 */}
      {showDeleteAccountModal && createPortal(
        <div className="kw" style={{ position: 'fixed', inset: 0, zIndex: 70, background: 'transparent', display: 'grid', placeItems: 'center', padding: 24 }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={() => !isDeletingAccount && setShowDeleteAccountModal(false)} />
          <div className="kw-dialog" role="alertdialog" aria-label="アカウント削除の確認" style={{ position: 'relative', width: '100%', maxWidth: 360, background: 'var(--kw-surface)', borderRadius: 28, padding: 24, display: 'flex', flexDirection: 'column', gap: 16 }}>
            <h2 style={{ fontSize: 19, fontWeight: 700 }}>本当に削除しますか？</h2>
            <p style={{ fontSize: 14, lineHeight: 1.7, color: 'var(--kw-sub)' }}>この操作は取り消せません。すべての団体から退出し、データが完全に削除されます。続けるには「削除」と入力してください。</p>
            <input type="text" className="kw-input" aria-label="確認のため「削除」と入力" style={{ background: 'var(--kw-soft)' }} value={deleteAccountConfirmText} onChange={(e) => setDeleteAccountConfirmText(e.target.value)} placeholder="削除" />
            <div style={{ display: 'flex', gap: 10 }}>
              <button className="kw-btn is-secondary" style={{ flex: 1 }} onClick={() => setShowDeleteAccountModal(false)} disabled={isDeletingAccount}>キャンセル</button>
              <button className="kw-btn is-danger" style={{ flex: 1 }} onClick={handleDeleteAccount} disabled={isDeletingAccount || deleteAccountConfirmText.trim() !== '削除'}>
                {isDeletingAccount ? <><Loader2 className="animate-spin" />削除中...</> : '削除する'}
              </button>
            </div>
          </div>
        </div>, document.body)}

      {/* 団体削除 */}
      {deleteOrgModal.render && createPortal(
        <div className={`kw${deleteOrgModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 60, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={() => !isExecutingDelete && setShowDeleteModal(false)} />
          <div className="kw-sheet" style={{ gap: 16, maxHeight: '92%', paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <h2>団体削除</h2>
                <span className="kw-sub kw-ellip" style={{ display: 'block' }}>{organizationName}</span>
              </div>
              <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={() => setShowDeleteModal(false)} disabled={isExecutingDelete}><X /></button>
            </div>
            <div className="kw-scroll" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              {isLoadingDeleteStatus ? (
                <div style={{ display: 'grid', placeItems: 'center', padding: 32, color: 'var(--kw-sub)' }}><Loader2 className="animate-spin" /></div>
              ) : deleteRequest ? (
                <>
                  {/* 削除リクエストの状態と承認状況 */}
                  <div className="kw-card" style={{ background: 'var(--kw-soft)', gap: 12 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      {deleteRequest.status === 'ready'
                        ? <span className="kw-pill is-ok">全員の承認が完了</span>
                        : <span className="kw-pill is-wait">承認待ち {deleteRequest.approvals.length}/{deleteRequest.requiredApprovals.length}人</span>}
                      {deleteRequest.expiresAt && (
                        <span className="kw-sub kw-num">
                          期限 {new Date(deleteRequest.expiresAt).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                        </span>
                      )}
                    </div>
                    {(approverNames.length > 0 || pendingApproverNames.length > 0) && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                        {approverNames.map((name, i) => (
                          <span key={`a${i}`} className="kw-pill is-ok" style={{ gap: 4 }}><CheckCircle2 style={{ width: 14, height: 14 }} />{name}</span>
                        ))}
                        {pendingApproverNames.map((name, i) => (
                          <span key={`p${i}`} className="kw-pill" style={{ gap: 4 }}><Clock style={{ width: 14, height: 14 }} />{name}</span>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* 削除実行（全員承認済みの場合） */}
                  {deleteRequest.status === 'ready' && (
                    <>
                      <div className="kw-note" style={{ alignItems: 'flex-start', background: 'var(--kw-ng-soft)', color: 'var(--kw-ng)' }}>
                        <AlertTriangle style={{ flex: 'none', marginTop: 2 }} />
                        <span>削除すると元に戻せません。先に会計の控え（過去の年度の分も）を保存してください</span>
                      </div>
                      {accountingArchiveBlock}
                      <button type="button" className="kw-row" role="checkbox" aria-checked={accountingBackupConfirmed} disabled={isExecutingDelete} onClick={() => setAccountingBackupConfirmed(!accountingBackupConfirmed)} style={{ width: '100%', textAlign: 'left', background: 'var(--kw-soft)', borderRadius: 16 }}>
                        <span className={`kw-check${accountingBackupConfirmed ? ' is-on' : ''}`}>{accountingBackupConfirmed && <Check />}</span>
                        <span className="kw-row-main"><b>会計データの控えを保存しました</b></span>
                      </button>
                      <div className="kw-field">
                        <div className="kw-label">団体名「{organizationName}」を入力</div>
                        <input type="text" className="kw-input" aria-label="確認のため団体名を入力" value={deleteConfirmText} onChange={(e) => setDeleteConfirmText(e.target.value)} placeholder={organizationName} />
                      </div>
                    </>
                  )}
                </>
              ) : (
                <>
                  {/* 削除リクエスト開始 */}
                  <div className="kw-note" style={{ alignItems: 'flex-start', background: 'var(--kw-ng-soft)', color: 'var(--kw-ng)' }}>
                    <AlertTriangle style={{ flex: 'none', marginTop: 2 }} />
                    <span>会計の記録や領収書の画像を含むすべてのデータが消え、元に戻せません</span>
                  </div>
                  {accountingArchiveBlock}
                  <div className="kw-card" style={{ background: 'var(--kw-soft)', gap: 0, paddingBottom: 4 }}>
                    <div className="kw-steps">
                      {['削除リクエストを作成', 'すべての管理者が承認', '団体名を入力して削除を実行'].map((label, i) => (
                        <div key={label} className="kw-step">
                          <span className="kw-step-mark"><span className="kw-step-dot" style={{ display: 'grid', placeItems: 'center', fontSize: 11, fontWeight: 700, color: 'var(--kw-sub)' }}>{i + 1}</span><span className="kw-step-line" /></span>
                          <span className="kw-step-body"><b>{label}</b></span>
                        </div>
                      ))}
                    </div>
                  </div>
                </>
              )}
            </div>
            {!isLoadingDeleteStatus && (deleteRequest ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {/* 承認ボタン（まだ承認していない場合） */}
                {!hasUserApproved && deleteRequest.status !== 'ready' && (
                  <button className="kw-btn is-primary is-block" onClick={handleApproveDelete} disabled={isApprovingDelete}>
                    {isApprovingDelete ? <><Loader2 className="animate-spin" />承認中...</> : '削除を承認する'}
                  </button>
                )}
                {deleteRequest.status === 'ready' && (
                  <button className="kw-btn is-danger is-block" onClick={handleExecuteDelete} disabled={isExecutingDelete || deleteConfirmText !== organizationName || !accountingBackupConfirmed}>
                    {isExecutingDelete ? <><Loader2 className="animate-spin" />削除中...</> : '団体を完全に削除する'}
                  </button>
                )}
                <button className="kw-btn is-secondary is-block" onClick={handleCancelDelete} disabled={isCancellingDelete || isExecutingDelete}>
                  {isCancellingDelete ? '処理中...' : '削除リクエストをキャンセル'}
                </button>
              </div>
            ) : (
              <button className="kw-btn is-danger is-block" onClick={handleRequestDelete} disabled={isRequestingDelete}>
                {isRequestingDelete ? <><Loader2 className="animate-spin" />処理中...</> : '削除リクエストを作成'}
              </button>
            ))}
          </div>
        </div>, document.body)}

      {openLegalDoc && (
        <LegalDocumentModal type={openLegalDoc} onClose={() => setOpenLegalDoc(null)} />
      )}
    </div>
  );
}

// 設定の「Appleと連携」の印 (lucide に Apple のロゴは無い)
function AppleIcon({ style }: { style?: React.CSSProperties }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" style={style}>
      <path fill="currentColor" d="M16.37 12.66c-.02-2.3 1.88-3.41 1.97-3.46-1.07-1.57-2.74-1.78-3.33-1.8-1.42-.14-2.77.83-3.49.83-.72 0-1.83-.81-3.01-.79-1.55.02-2.98.9-3.78 2.29-1.61 2.8-.41 6.94 1.16 9.21.77 1.11 1.68 2.36 2.88 2.31 1.16-.05 1.59-.75 2.99-.75 1.39 0 1.79.75 3.01.72 1.24-.02 2.03-1.13 2.79-2.25.88-1.29 1.24-2.54 1.26-2.6-.03-.01-2.42-.93-2.45-3.71zM14.08 5.9c.64-.77 1.07-1.85.95-2.92-.92.04-2.03.61-2.69 1.38-.59.68-1.11 1.78-.97 2.83 1.02.08 2.07-.52 2.71-1.29z" />
    </svg>
  );
}
