import React, { useState, useEffect, useRef } from 'react';
import { User, Bell, Lock, ArrowLeft, Camera, Activity, Key, Copy, CheckCircle2, Clock, UserPlus, Loader2, Smartphone, Building2, Plus, X, Target, Calendar, Trash2, AlertTriangle, Link, Palette, Check } from 'lucide-react';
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
}: SettingsProps) {
  const [userName, setUserName] = useState(currentUser);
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
    { key: 'schedule', label: 'スケジュール（イベント参加）' },
    { key: 'task', label: 'タスク（割り当て・コメント）' },
    { key: 'project', label: 'プロジェクト（割り当て・コメント）' },
    { key: 'accounting', label: '会計（申請・承認・精算）' },
    { key: 'manual', label: 'マニュアル' },
    { key: 'member', label: 'メンバー（加入・権限変更）' },
    { key: 'survey', label: 'アンケート' },
  ];
  const [notifPrefs, setNotifPrefs] = useState<Record<string, boolean>>(
    () => Object.fromEntries(['board', 'schedule', 'task', 'project', 'accounting', 'manual', 'member', 'survey'].map(k => [k, true]))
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
        alert(result.error || 'アカウントの削除に失敗しました');
        setIsDeletingAccount(false);
        return;
      }
      alert('アカウントを削除しました。ご利用ありがとうございました。');
      await supabase.auth.signOut().catch(() => {});
      try { localStorage.clear(); } catch {}
      window.location.href = '/';
    } catch (e) {
      console.error('Failed to delete account:', e);
      alert('アカウント削除中にエラーが発生しました');
      setIsDeletingAccount(false);
    }
  };

  // 所属団体関連
  const [userOrganizations, setUserOrganizations] = useState<{ id: string; name: string }[]>([]);
  const [externalOrganizations, setExternalOrganizations] = useState<string[]>([]);
  const [newExternalOrg, setNewExternalOrg] = useState('');

  // 他団体との接続（接続コード方式）。以前はチャット機能内にあったが、
  // チャット廃止に伴い設定画面へ移設。
  const [connections, setConnections] = useState<{ id: string; name: string; connectedAt?: string }[]>([]);
  const [generatedConnectionCode, setGeneratedConnectionCode] = useState<string | null>(null);
  const [isGeneratingConnCode, setIsGeneratingConnCode] = useState(false);
  const [connectionCodeCopied, setConnectionCodeCopied] = useState(false);
  const [connectCodeInput, setConnectCodeInput] = useState('');
  const [isConnecting, setIsConnecting] = useState(false);
  const [connectionError, setConnectionError] = useState<string | null>(null);

  // 接続済み団体を取得
  const fetchConnections = async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/connections`,
        { headers: { Authorization: `Bearer ${session.access_token}` } }
      );
      const result = await res.json();
      if (res.ok && result.success) setConnections(result.connections || []);
    } catch (error) {
      console.error('Failed to fetch connections:', error);
    }
  };

  useEffect(() => {
    fetchConnections();
  }, [organizationId]);

  // 接続コードを生成（管理者）。相手の管理者に渡して接続してもらう。
  const handleGenerateConnectionCode = async () => {
    try {
      setIsGeneratingConnCode(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/connection-code`,
        { method: 'POST', headers: { Authorization: `Bearer ${session.access_token}` } }
      );
      const result = await res.json();
      if (res.ok && result.success) {
        setGeneratedConnectionCode(result.connectionCode);
        setConnectionCodeCopied(false);
      } else {
        alert(result.error || '接続コードの生成に失敗しました');
      }
    } catch (error) {
      console.error('Generate connection code error:', error);
      alert('接続コードの生成に失敗しました');
    } finally {
      setIsGeneratingConnCode(false);
    }
  };

  const handleCopyConnectionCode = async () => {
    if (!generatedConnectionCode) return;
    try {
      await navigator.clipboard.writeText(generatedConnectionCode);
      setConnectionCodeCopied(true);
      setTimeout(() => setConnectionCodeCopied(false), 2000);
    } catch {
      // クリップボード非対応環境では無視
    }
  };

  // 接続コードで他団体と接続（管理者）
  const handleConnectWithCode = async () => {
    const code = connectCodeInput.trim();
    if (!code) return;
    try {
      setIsConnecting(true);
      setConnectionError(null);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/connect`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ connectionCode: code }),
        }
      );
      const result = await res.json();
      if (res.ok && result.success) {
        setConnectCodeInput('');
        await fetchConnections();
        alert(result.message || '団体と接続しました');
      } else {
        setConnectionError(result.error || '接続に失敗しました');
      }
    } catch (error) {
      console.error('Connect error:', error);
      setConnectionError('接続に失敗しました');
    } finally {
      setIsConnecting(false);
    }
  };

  // 接続解除（管理者）
  const handleDisconnectOrg = async (targetOrgId: string, name: string) => {
    if (!confirm(`「${name}」との接続を解除しますか？`)) return;
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/connections/${targetOrgId}`,
        { method: 'DELETE', headers: { Authorization: `Bearer ${session.access_token}` } }
      );
      const result = await res.json();
      if (res.ok && result.success) {
        setConnections(prev => prev.filter(o => o.id !== targetOrgId));
      } else {
        alert(result.error || '接続の解除に失敗しました');
      }
    } catch (error) {
      console.error('Disconnect error:', error);
      alert('接続の解除に失敗しました');
    }
  };

  // 目標・やりたいこと
  const [goals, setGoals] = useState<string>('');
  const [isSavingGoals, setIsSavingGoals] = useState(false);

  // 時間割機能
  const [showTimetable, setShowTimetable] = useState(false);
  const [timetable, setTimetable] = useState<{ [key: string]: string }>({});
  const [isSavingTimetable, setIsSavingTimetable] = useState(false);
  const [editingCell, setEditingCell] = useState<string | null>(null);
  const [editValue, setEditValue] = useState('');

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
  const timetableModal = useAnimatedModal(showTimetable, () => setShowTimetable(false));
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

  // 招待リンク関連
  const [inviteLinks, setInviteLinks] = useState<any[]>([]);
  const [isGeneratingLink, setIsGeneratingLink] = useState(false);
  const [isGeneratingPermanentLink, setIsGeneratingPermanentLink] = useState(false);
  const [copiedLink, setCopiedLink] = useState<string | null>(null);

  const days = ['月', '火', '水', '木', '金'];
  const periods = [1, 2, 3, 4, 5, 6];

  const isAdmin = currentUserRole === 'admin';
  const supabase = createClient();

  // モーダル表示中は背景スクロールを無効化
  useEffect(() => {
    if (showTimetable) {
      document.body.style.overflow = 'hidden';
    } else {
      document.body.style.overflow = '';
    }
    return () => {
      document.body.style.overflow = '';
    };
  }, [showTimetable]);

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
          alert('プッシュ通知を無効にしました');
        } else {
          // 有効化
          const ok = await initializeNativePushNotifications(currentUserId);
          if (ok) {
            setPushNotificationEnabled(true);
            alert('プッシュ通知を有効にしました');
          } else {
            alert('プッシュ通知の設定に失敗しました。端末の設定で通知が許可されているか確認してください。');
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
          alert('プッシュ通知を無効にしました（全ての団体）');
        }
      } else {
        // 有効化（全団体に対して）
        const permission = await requestNotificationPermission();

        if (permission === 'denied') {
          alert('通知がブロックされています。ブラウザの設定から通知を許可してください。');
          return;
        }

        if (permission === 'granted') {
          const subscription = await subscribeToPushNotificationsForAllOrganizations(currentUserId);
          if (subscription) {
            setPushNotificationEnabled(true);
            alert('プッシュ通知を有効にしました（全ての団体）');
          } else {
            alert('プッシュ通知の設定に失敗しました');
          }
        }
      }
    } catch (error) {
      console.error('Push notification toggle error:', error);
      alert('プッシュ通知の設定に失敗しました');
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
      alert('名前を入力してください');
      return;
    }

    setIsSavingProfile(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        alert('ログインセッションが切れています。再度ログインしてください。');
        return;
      }

      const formData = new FormData();
      formData.append('name', userName.trim());
      formData.append('faculty', faculty);
      formData.append('department', department);
      formData.append('course', course.trim());
      formData.append('grade', grade);
      formData.append('livingSituation', livingSituation);
      formData.append('birthday', birthday);
      if (profileImageFile) {
        formData.append('profileImage', profileImageFile);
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
        alert('プロフィールを保存しました');
        setProfileImageFile(null);
        if (onProfileUpdated) {
          onProfileUpdated(result.name, result.profileImageUrl);
        }
      } else {
        alert(result.error || 'プロフィールの保存に失敗しました');
      }
    } catch (error) {
      console.error('Profile save error:', error);
      alert('プロフィールの保存に失敗しました');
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

  const handlePasswordReset = async () => {
    setIsResettingPassword(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        alert('ログインセッションが切れています。再度ログインしてください。');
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
        alert('パスワードリセットメールを送信しました。メールに記載されたリンクからパスワードを再設定してください。\n\nセキュリティのため、ログアウトします。');
        // セキュリティのためログアウト（onAuthStateChangeでログイン画面に遷移）
        // この端末の Web Push 購読から自分の分を外してからサインアウトする（失敗してもログアウトは続ける）
        await cleanupWebPushOnLogout(3000, currentUserId);
        const { error: signOutError } = await supabase.auth.signOut();
        if (signOutError) discardWebPushPendingLogout();
      } else {
        alert(result.error || 'パスワードリセットに失敗しました');
      }
    } catch (error) {
      console.error('Password reset error:', error);
      alert('パスワードリセットに失敗しました');
    } finally {
      setIsResettingPassword(false);
    }
  };

  const handleGenerateInviteCode = async () => {
    setIsGeneratingCode(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();

      if (!session) {
        alert('ログインセッションが切れています。再度ログインしてください。');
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
        alert(`エラー: ${result.error}`);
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

      alert(`招待コードを生成しました: ${result.inviteCode}`);
    } catch (error) {
      console.error('Invite code generation error:', error);
      alert('招待コードの生成に失敗しました');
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
      alert('招待コードは英数字4〜12文字で入力してください');
      return;
    }
    setSettingPermanent(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        alert('ログインセッションが切れています。再度ログインしてください。');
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
        alert(`無期限の招待コードを「${result.inviteCode}」に設定しました`);
      } else {
        alert(result.error || '招待コードの設定に失敗しました');
      }
    } catch (error) {
      console.error('Set permanent invite code error:', error);
      alert('招待コードの設定に失敗しました');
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
        alert('ログインセッションが切れています。再度ログインしてください。');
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
        alert(`エラー: ${result.error}`);
        return;
      }

      const linkUrl = `${window.location.origin}${window.location.pathname}?invite=${result.token}`;

      // リスト更新
      setInviteLinks([
        { token: result.token, expiresAt: result.expiresAt, createdAt: new Date().toISOString() },
        ...inviteLinks
      ]);

      const copied = await copyToClipboard(linkUrl);
      if (copied) {
        setCopiedLink(result.token);
        setTimeout(() => setCopiedLink(null), 3000);
        alert('招待リンクを生成しクリップボードにコピーしました！');
      } else {
        alert('招待リンクを生成しました。下のリンクからコピーしてください。');
      }
    } catch (error) {
      console.error('Invite link generation error:', error);
      alert('招待リンクの生成に失敗しました');
    } finally {
      setIsGeneratingLink(false);
    }
  };

  // 無期限(永続)招待リンクの生成（団体ごとに1つ・何度でも使用可）
  const handleGeneratePermanentLink = async () => {
    if (isGeneratingPermanentLink) return;
    // 既存の無期限リンクがある場合は再生成の確認（古いリンクは無効になる）
    const existing = inviteLinks.find((l: any) => l.permanent);
    if (existing && !confirm('現在の無期限リンクは無効になり、新しいリンクが発行されます。続行しますか？')) return;
    setIsGeneratingPermanentLink(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        alert('ログインセッションが切れています。再度ログインしてください。');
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
        alert(`エラー: ${result.error || '招待リンクの生成に失敗しました'}`);
        return;
      }
      // 一覧を更新（既存の無期限リンクを差し替え、一時リンクは保持）
      setInviteLinks(prev => [
        { token: result.token, permanent: true, createdAt: new Date().toISOString() },
        ...prev.filter((l: any) => !l.permanent),
      ]);
      const linkUrl = `${window.location.origin}${window.location.pathname}?invite=${result.token}`;
      const copied = await copyToClipboard(linkUrl);
      if (copied) {
        setCopiedLink(result.token);
        setTimeout(() => setCopiedLink(null), 3000);
        alert('無期限の招待リンクを生成し、クリップボードにコピーしました！');
      } else {
        alert('無期限の招待リンクを生成しました。下のリンクからコピーしてください。');
      }
    } catch (error) {
      console.error('Permanent invite link generation error:', error);
      alert('招待リンクの生成に失敗しました');
    } finally {
      setIsGeneratingPermanentLink(false);
    }
  };

  // 招待リンクのコピー
  const handleCopyLink = async (token: string) => {
    const linkUrl = `${window.location.origin}${window.location.pathname}?invite=${token}`;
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
      alert('招待コードを入力してください');
      return;
    }

    setIsJoining(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();

      if (!session) {
        alert('ログインセッションが切れています。再度ログインしてください。');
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
        alert(`エラー: ${result.error}`);
        return;
      }

      alert(result.message);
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
      alert('団体への参加に失敗しました');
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
        alert(result.message);
        await fetchDeleteStatus();
      } else {
        alert(result.error || '削除リクエストに失敗しました');
      }
    } catch (error) {
      console.error('Request delete error:', error);
      alert('削除リクエストに失敗しました');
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
        alert(result.message);
        await fetchDeleteStatus();
      } else {
        alert(result.error || '承認に失敗しました');
      }
    } catch (error) {
      console.error('Approve delete error:', error);
      alert('承認に失敗しました');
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
        alert(result.message);
        setDeleteRequest(null);
        setShowDeleteModal(false);
      } else {
        alert(result.error || 'キャンセルに失敗しました');
      }
    } catch (error) {
      console.error('Cancel delete error:', error);
      alert('キャンセルに失敗しました');
    } finally {
      setIsCancellingDelete(false);
    }
  };

  const handleExecuteDelete = async () => {
    if (deleteConfirmText !== organizationName) {
      alert('団体名が一致しません');
      return;
    }
    if (!accountingBackupConfirmed) {
      alert('会計データの控えを保存したことを確認してください');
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
        alert('団体を削除しました');
        setShowDeleteModal(false);
        if (onOrganizationDeleted) {
          onOrganizationDeleted();
        }
      } else {
        alert(result.error || '削除に失敗しました');
      }
    } catch (error) {
      console.error('Execute delete error:', error);
      alert('削除に失敗しました');
    } finally {
      setIsExecutingDelete(false);
    }
  };

  const handleAddExternalOrg = async () => {
    const trimmed = newExternalOrg.trim();
    if (!trimmed) return;
    if (externalOrganizations.includes(trimmed)) {
      alert('この団体は既に追加されています');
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
        alert('ログインセッションが切れています。再度ログインしてください。');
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
        alert('目標を保存しました');
      } else {
        alert(result.error || '目標の保存に失敗しました');
      }
    } catch (error) {
      console.error('Save goals error:', error);
      alert('目標の保存に失敗しました');
    } finally {
      setIsSavingGoals(false);
    }
  };

  // 時間割を保存
  const handleSaveTimetable = async () => {
    setIsSavingTimetable(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        alert('ログインセッションが切れています。再度ログインしてください。');
        return;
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
        alert('時間割を保存しました');
      } else {
        alert(result.error || '時間割の保存に失敗しました');
      }
    } catch (error) {
      console.error('Save timetable error:', error);
      alert('時間割の保存に失敗しました');
    } finally {
      setIsSavingTimetable(false);
    }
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

  const getBusynessColor = (level: number) => {
    const colors = [
      'from-green-400 to-green-600',
      'from-blue-400 to-blue-600',
      'from-yellow-400 to-yellow-600',
      'from-orange-400 to-orange-600',
      'from-red-400 to-red-600',
    ];
    return colors[level - 1];
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="w-8 h-8 animate-spin text-blue-600" />
      </div>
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
        <div>
          <h2 className="text-gray-900">{mode === 'admin' ? '管理者設定' : '設定'}</h2>
          <p className="text-gray-600 mt-1 text-sm sm:text-base">
            {mode === 'admin' ? '招待コードや団体の管理（管理者のみ）' : 'アカウント情報と通知設定を管理'}
          </p>
        </div>
      </div>

      {/* ===== 通常の設定（mode === 'user'）===== */}
      {mode === 'user' && (
      <>
      {/* プロフィール設定 */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <div className="flex items-center gap-3 mb-6">
          <div className="w-10 h-10 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-xl flex items-center justify-center">
            <User className="w-5 h-5 text-white" />
          </div>
          <div>
            <h3 className="text-gray-900">プロフィール設定</h3>
            <p className="text-gray-600 text-sm mt-1">全ての団体で共通の設定です</p>
          </div>
        </div>

        <div className="space-y-6">
          {/* プロフィール画像 */}
          <div>
            <label className="block text-gray-700 mb-3">プロフィール画像</label>
            <div className="flex items-center gap-4">
              <div className="relative">
                <div className="w-20 h-20 rounded-full bg-gradient-to-r from-blue-500 to-indigo-600 flex items-center justify-center overflow-hidden">
                  {profileImage ? (
                    <img src={profileImage} alt="Profile" className="w-full h-full object-cover" />
                  ) : (
                    <User className="w-10 h-10 text-white" />
                  )}
                </div>
                <label className="absolute bottom-0 right-0 w-7 h-7 bg-white rounded-full shadow-lg flex items-center justify-center cursor-pointer hover:bg-gray-50 transition-colors border-2 border-gray-200">
                  <Camera className="w-4 h-4 text-gray-600" />
                  <input
                    type="file"
                    accept="image/*"
                    onChange={handleImageUpload}
                    className="hidden"
                  />
                </label>
              </div>
              <div className="text-sm text-gray-600">
                <p>クリックして画像を変更</p>
                <p className="text-xs text-gray-500 mt-1">推奨: 正方形の画像</p>
              </div>
            </div>
          </div>

          {/* 名前 */}
          <div>
            <label className="block text-gray-700 mb-2">表示名</label>
            <input
              type="text"
              value={userName}
              onChange={(e) => setUserName(e.target.value)}
              className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              placeholder="名前を入力"
            />
          </div>

          {/* 所属団体 */}
          <div>
            <label className="block text-gray-700 mb-2">現在の団体</label>
            <div className="px-4 py-2 bg-gray-100 rounded-lg text-gray-700">
              {organizationName}
            </div>
          </div>

          {/* 学部・学科・コース */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-gray-700 mb-2">学部</label>
              <select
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
                className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              >
                <option value="">選択してください</option>
                {faculties.map((f) => (
                  <option key={f} value={f}>{f}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-gray-700 mb-2">学科</label>
              <select
                value={department}
                onChange={(e) => setDepartment(e.target.value)}
                disabled={!faculty}
                className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent disabled:bg-gray-100 disabled:text-gray-500"
              >
                <option value="">選択してください</option>
                {faculty && facultyDepartments[faculty]?.map((d) => (
                  <option key={d} value={d}>{d}</option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-gray-700 mb-2">コース（任意）</label>
              <input
                type="text"
                value={course}
                onChange={(e) => setCourse(e.target.value)}
                className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                placeholder="コース名を入力"
              />
            </div>
            <div>
              <label className="block text-gray-700 mb-2">学年</label>
              <select
                value={grade}
                onChange={(e) => setGrade(e.target.value)}
                className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              >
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
            </div>

            <div>
              <label className="block text-gray-700 mb-2">生活状況</label>
              <select
                value={livingSituation}
                onChange={(e) => setLivingSituation(e.target.value)}
                className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              >
                <option value="">選択してください</option>
                <option value="一人暮らし">一人暮らし</option>
                <option value="実家暮らし">実家暮らし</option>
                <option value="寮生活">寮生活</option>
              </select>
            </div>

            <div>
              <label className="block text-gray-700 mb-2">誕生日（任意）</label>
              {/* 日付入力は iOS Safari で大きく描画されがちなので、高さ・幅を明示して他の入力欄と揃える */}
              <input
                type="date"
                value={birthday}
                onChange={(e) => setBirthday(e.target.value)}
                max="9999-12-31"
                className="block px-3 py-2 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                style={{ width: '100%', maxWidth: '190px', height: '40px', minHeight: 0, lineHeight: '1.25', WebkitAppearance: 'none', appearance: 'none', boxSizing: 'border-box' }}
              />
              <p className="text-gray-500 text-xs mt-1">団体のメンバー詳細画面に表示されます</p>
            </div>
          </div>

          <button
            onClick={handleSaveProfile}
            disabled={isSavingProfile}
            className="w-full sm:w-auto px-6 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all shadow-md hover:shadow-lg disabled:opacity-50 flex items-center justify-center gap-2"
          >
            {isSavingProfile ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                保存中...
              </>
            ) : (
              'プロフィールを保存'
            )}
          </button>
        </div>
      </div>

      {/* テーマ・外観 (着せ替え) */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <div className="flex items-center gap-3 mb-4">
          <div className="w-10 h-10 flex-shrink-0 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-xl flex items-center justify-center">
            <Palette className="w-5 h-5 text-white" />
          </div>
          <div className="min-w-0">
            <h3 className="text-gray-900">テーマ・外観</h3>
            {/* プロフィール設定の「全ての団体で共通の設定です」と対になる、適用範囲の一行説明 */}
            <p className="text-gray-600 text-sm mt-1 break-words">「{organizationName}」だけの設定です（あなたの画面のみ）</p>
          </div>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: '12px' }}>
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
                className="relative text-left rounded-xl overflow-hidden transition-all"
                style={{
                  padding: 0,
                  background: '#ffffff',
                  border: `2px solid ${active ? t.colors.primary : '#e5e7eb'}`,
                  boxShadow: active ? `0 0 0 3px ${t.colors.primary}33` : 'none',
                  cursor: savingTheme ? 'default' : 'pointer',
                }}
              >
                {/* 配色プレビュー */}
                {/* キャラクター画像付きのテーマは下側に余白を足し、画像がバー/色見本に被らず「床」に立つように見せる */}
                <div className="relative" style={{ padding: t.previewImage ? '10px 10px 24px' : '10px', background: `linear-gradient(135deg, ${t.colors.soft} 0%, #ffffff 100%)` }}>
                  <div style={{ height: '14px', borderRadius: '6px', marginBottom: '8px', background: `linear-gradient(to right, ${t.colors.primary}, ${t.colors.secondary})` }} />
                  <div style={{ display: 'flex', gap: '6px' }}>
                    <span style={{ width: '22px', height: '22px', borderRadius: '6px', background: t.colors.primary }} />
                    <span style={{ width: '22px', height: '22px', borderRadius: '6px', background: t.colors.secondary }} />
                    <span style={{ width: '22px', height: '22px', borderRadius: '6px', background: t.colors.accent }} />
                    <span style={{ flex: 1, height: '22px', borderRadius: '6px', background: t.colors.soft, border: `1px solid ${t.colors.primary}33` }} />
                  </div>
                  {t.previewImage && (
                    <img
                      src={t.previewImage}
                      alt=""
                      aria-hidden="true"
                      style={{ position: 'absolute', right: '8px', bottom: '0px', height: '50px', width: 'auto', pointerEvents: 'none' }}
                    />
                  )}
                </div>
                <div style={{ padding: '8px 10px 10px' }}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-2 min-w-0">
                      <span className="text-gray-900 text-sm" style={{ fontWeight: 700 }}>{t.name}</span>
                      {t.restrictedLabel && (
                        <span
                          className="rounded-full flex-shrink-0"
                          style={{ fontSize: '10px', fontWeight: 700, padding: '1px 7px', background: t.colors.soft, color: t.colors.secondary, border: `1px solid ${t.colors.primary}55` }}
                        >
                          {t.restrictedLabel}
                        </span>
                      )}
                    </span>
                    {active && (
                      saving ? (
                        <Loader2 className="w-4 h-4 animate-spin" style={{ color: t.colors.primary }} />
                      ) : (
                        <span
                          className="flex items-center justify-center rounded-full flex-shrink-0"
                          style={{ width: '18px', height: '18px', background: t.colors.primary }}
                        >
                          <Check className="w-3 h-3 text-white" />
                        </span>
                      )
                    )}
                  </div>
                </div>
              </button>
            );
          })}
        </div>

        {themeMessage && (
          <p
            className="break-words"
            style={{
              marginTop: '12px',
              padding: '8px 12px',
              borderRadius: '8px',
              fontSize: '12px',
              background: themeMessage.type === 'ok' ? 'var(--color-blue-50)' : '#fffbeb',
              color: themeMessage.type === 'ok' ? 'var(--color-blue-800)' : '#b45309',
              border: `1px solid ${themeMessage.type === 'ok' ? 'var(--color-blue-200)' : '#fde68a'}`,
            }}
          >
            {themeMessage.text}
          </p>
        )}

        <p className="text-gray-500 break-words" style={{ fontSize: '12px', marginTop: '12px' }}>
          ここで選んだテーマはあなたの画面だけに適用され、団体の他のメンバーには影響しません。団体ごとに別のテーマを選べます（団体を選ぶ画面には、最後に開いた団体のテーマが表示されます）。「KPAL限定」などの団体専用テーマは、その団体に所属していれば、どの団体を開いているときでも選べます。
        </p>
      </div>

      {/* 時間割設定 */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <div className="flex items-center gap-3 mb-4">
          <div className="w-10 h-10 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-xl flex items-center justify-center">
            <Calendar className="w-5 h-5 text-white" />
          </div>
          <div>
            <h3 className="text-gray-900">時間割</h3>
            <p className="text-gray-600 text-sm mt-1">授業スケジュールを設定</p>
          </div>
        </div>
        <button
          onClick={() => setShowTimetable(true)}
          className="w-full px-6 py-3 bg-white border-2 border-blue-500 text-blue-600 rounded-lg hover:bg-blue-50 active:bg-blue-100 transition-all flex items-center justify-center gap-2"
        >
          <Calendar className="w-5 h-5" />
          時間割を設定する
        </button>
      </div>

      {/* 時間割設定モーダル
          - 親 (Dashboard) には onModalOpenChange でタブバーを隠してもらう
          - キーボード表示時でも下まで見えるよう、画面の「上部にピン留め」する
            (中央寄せではなく上揃えにする)。これにより、見えなくなるのは
            画面下のキーボードの背後で、モーダル上部とヘッダーは常に見える。
          - 内側カードはヘッダー固定 + 残り領域スクロールの 2 段構造にし、
            画面に収まらないコンテンツは内部スクロールで到達可能。
          - 高さは dvh ベース (キーボード表示で縮む可視領域) に揃え、未対応
            ブラウザは vh にフォールバック。 */}
      {timetableModal.render && (
        <div
          className={`fixed top-0 left-0 right-0 bg-black/50 flex items-start justify-center z-[60] p-2 sm:p-4 h-screen ${timetableModal.closing ? 'animate-modal-fade-out' : 'animate-modal-fade-in'}`}
          style={{ height: '100dvh' }}
        >
          <div
            className={`bg-white rounded-2xl shadow-2xl w-full max-w-4xl flex flex-col max-h-[95vh] overflow-hidden ${timetableModal.closing ? 'animate-modal-slide-down' : 'animate-modal-slide-up'}`}
            style={{
              maxHeight: '95dvh',
              // safe-area-inset-top 分だけ天面を空ける (ノッチや時刻バー回避)
              marginTop: 'max(0px, env(safe-area-inset-top))',
            }}
          >
            <div className="flex flex-col flex-1 min-h-0">
              {/* 固定ヘッダー */}
              <div className="flex items-center justify-between p-3 sm:p-6 pb-3 flex-shrink-0 border-b border-gray-100">
                <div className="flex items-center gap-2 sm:gap-3">
                  <div className="w-8 h-8 sm:w-10 sm:h-10 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-xl flex items-center justify-center">
                    <Calendar className="w-4 h-4 sm:w-5 sm:h-5 text-white" />
                  </div>
                  <div>
                    <h3 className="text-gray-900 font-semibold text-base sm:text-lg">時間割設定</h3>
                    <p className="text-gray-600 text-xs sm:text-sm">月〜金の講義科目を設定</p>
                  </div>
                </div>
                <button
                  onClick={() => setShowTimetable(false)}
                  className="p-2 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-lg transition-colors"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {/* スクロール可能な中央領域 (テーブル + ヒント)
                  flex-1 + overflow-y-auto でフッターとヘッダーは常時画面内に残し、
                  入りきらない時間割は内側スクロールでアクセス可能 */}
              <div className="flex-1 overflow-y-auto px-3 sm:px-6 py-3">
              {/* 時間割テーブル */}
              <div className="overflow-x-auto">
                <table className="w-full border-collapse" style={{ minWidth: '320px' }}>
                  <thead>
                    <tr>
                      <th className="w-10 sm:w-16 p-1 sm:p-2 bg-gray-100 border border-gray-300 text-gray-700 text-xs sm:text-sm"></th>
                      {days.map(day => (
                        <th key={day} className="p-1 sm:p-2 bg-gray-100 border border-gray-300 text-gray-700 text-xs sm:text-sm min-w-[50px] sm:min-w-[80px]">
                          {day}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {periods.map(period => (
                      <tr key={period}>
                        <td className="p-1 sm:p-2 bg-gray-50 border border-gray-300 text-center text-gray-700 font-medium text-xs sm:text-sm">
                          {period}
                        </td>
                        {days.map(day => {
                          const cellKey = `${day}-${period}`;
                          const isEditing = editingCell === cellKey;
                          const value = timetable[cellKey] || '';

                          return (
                            <td
                              key={cellKey}
                              className="p-0.5 sm:p-1 border border-gray-300 cursor-pointer hover:bg-blue-50 active:bg-blue-100 transition-colors"
                              onClick={() => !isEditing && handleCellClick(day, period)}
                            >
                              {isEditing ? (
                                <input
                                  type="text"
                                  value={editValue}
                                  onChange={(e) => setEditValue(e.target.value)}
                                  onBlur={handleCellBlur}
                                  onKeyDown={handleCellKeyDown}
                                  onFocus={(e) => {
                                    // キーボード表示でフッターに飛ばされる問題対策:
                                    // 描画後にスクロール位置を入力欄に合わせる
                                    requestAnimationFrame(() => {
                                      try {
                                        e.currentTarget.scrollIntoView({ block: 'center', behavior: 'smooth' });
                                      } catch { /* ignore */ }
                                    });
                                  }}
                                  autoFocus
                                  // iOS Safari は input の font-size が 16px 未満だと
                                  // フォーカス時に自動ズームする。これでフッターまで
                                  // 飛んで入力欄が見えなくなるため fontSize: 16px を強制。
                                  // 視覚的に大きすぎないよう、スマホでは transform で
                                  // 実際の表示は小さくする (87.5% ≒ 14px 相当)。
                                  style={{ fontSize: '16px' }}
                                  className="w-full px-1 sm:px-2 py-1 border border-blue-500 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
                                  placeholder="科目名"
                                />
                              ) : (
                                <div className="min-h-[36px] sm:min-h-[40px] px-1 py-1 flex items-center justify-center">
                                  {value ? (
                                    <span className="text-gray-900 text-xs sm:text-sm text-center break-all leading-tight">{value}</span>
                                  ) : (
                                    <span className="text-gray-300 text-xs">+</span>
                                  )}
                                </div>
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <p className="text-gray-500 text-xs mt-3 sm:hidden">※ セルをタップして科目名を入力</p>
              </div>
              {/* / スクロール領域ここまで */}

              {/* 固定フッター (キャンセル / 保存) */}
              <div className="flex flex-col sm:flex-row gap-2 sm:gap-3 justify-end p-3 sm:p-6 pt-3 flex-shrink-0 border-t border-gray-100 bg-white">
                <button
                  onClick={() => setShowTimetable(false)}
                  className="px-4 sm:px-6 py-2 bg-gray-100 text-gray-700 rounded-lg hover:bg-gray-200 transition-colors text-sm sm:text-base"
                >
                  キャンセル
                </button>
                <button
                  onClick={async () => {
                    await handleSaveTimetable();
                    setShowTimetable(false);
                  }}
                  disabled={isSavingTimetable}
                  className="px-4 sm:px-6 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all shadow-md hover:shadow-lg disabled:opacity-50 flex items-center justify-center gap-2 text-sm sm:text-base"
                >
                  {isSavingTimetable ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      保存中...
                    </>
                  ) : (
                    '時間割を保存'
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 所属団体 */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <div className="flex items-center gap-3 mb-6">
          <div className="w-10 h-10 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-xl flex items-center justify-center">
            <Building2 className="w-5 h-5 text-white" />
          </div>
          <div>
            <h3 className="text-gray-900">所属団体</h3>
            <p className="text-gray-600 text-sm mt-1">参加している団体を管理</p>
          </div>
        </div>

        <div className="space-y-4">
          {/* 所属団体一覧 */}
          {(userOrganizations.length > 0 || externalOrganizations.length > 0) ? (
            <div className="space-y-2">
              {/* アプリ内団体 */}
              {userOrganizations.map((org) => (
                <div key={`app-${org.id}`} className="flex items-center gap-3 px-4 py-3 bg-gray-50 rounded-lg">
                  <Building2 className="w-5 h-5 text-blue-500" />
                  <span className="text-gray-900">{org.name}</span>
                </div>
              ))}
              {/* 外部団体 */}
              {externalOrganizations.map((org) => (
                <div key={`ext-${org}`} className="flex items-center justify-between px-4 py-3 bg-gray-50 rounded-lg">
                  <div className="flex items-center gap-3">
                    <Building2 className="w-5 h-5 text-blue-500" />
                    <span className="text-gray-900">{org}</span>
                  </div>
                  <button
                    onClick={() => handleRemoveExternalOrg(org)}
                    className="p-1 text-gray-400 hover:text-red-500 transition-colors"
                    title="削除"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-gray-500 text-sm px-4 py-3 bg-gray-50 rounded-lg">
              所属団体はありません
            </p>
          )}

          {/* 団体追加フォーム */}
          <div>
            <p className="text-gray-500 text-sm mb-2">団体を追加</p>
            <div className="flex gap-2">
              <input
                type="text"
                value={newExternalOrg}
                onChange={(e) => setNewExternalOrg(e.target.value)}
                onKeyPress={(e) => e.key === 'Enter' && handleAddExternalOrg()}
                placeholder="団体名を入力"
                className="flex-1 px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              />
              <button
                onClick={handleAddExternalOrg}
                disabled={!newExternalOrg.trim()}
                className="px-4 py-2 bg-gray-100 text-gray-700 rounded-lg hover:bg-gray-200 transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1"
              >
                <Plus className="w-4 h-4" />
                追加
              </button>
            </div>
          </div>

        </div>
      </div>

      {/* 他団体との接続 */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <div className="flex items-center gap-3 mb-6">
          <div className="w-10 h-10 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-xl flex items-center justify-center">
            <Link className="w-5 h-5 text-white" />
          </div>
          <div>
            <h3 className="text-gray-900">他団体との接続</h3>
            <p className="text-gray-600 text-sm mt-1">接続すると、プロジェクトやスケジュールで他団体のメンバーと連携できます</p>
          </div>
        </div>

        <div className="space-y-4">
          {/* 接続済み団体一覧 */}
          <div>
            <p className="text-gray-500 text-sm mb-2">接続済みの団体</p>
            {connections.length > 0 ? (
              <div className="space-y-2">
                {connections.map((org) => (
                  <div key={org.id} className="flex items-center justify-between px-4 py-3 bg-gray-50 rounded-lg">
                    <div className="flex items-center gap-3 min-w-0">
                      <Building2 className="w-5 h-5 text-blue-500 flex-shrink-0" />
                      <span className="text-gray-900 truncate">{org.name}</span>
                    </div>
                    {isAdmin && (
                      <button
                        onClick={() => handleDisconnectOrg(org.id, org.name)}
                        className="px-3 py-1 text-xs border border-gray-300 rounded-lg hover:bg-gray-100 transition-colors flex-shrink-0"
                        style={{ color: '#dc2626' }}
                      >
                        解除
                      </button>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-gray-500 text-sm px-4 py-3 bg-gray-50 rounded-lg">接続済みの団体はありません</p>
            )}
          </div>

          {isAdmin ? (
            <>
              {/* 接続コードを入力して接続 */}
              <div>
                <p className="text-gray-500 text-sm mb-2">接続コードを入力して接続</p>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={connectCodeInput}
                    onChange={(e) => { setConnectCodeInput(e.target.value); setConnectionError(null); }}
                    onKeyPress={(e) => e.key === 'Enter' && handleConnectWithCode()}
                    placeholder="接続コードを入力"
                    className="flex-1 px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                  />
                  <button
                    onClick={handleConnectWithCode}
                    disabled={!connectCodeInput.trim() || isConnecting}
                    className="px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-1"
                  >
                    {isConnecting ? <Loader2 className="w-4 h-4 animate-spin" /> : '接続する'}
                  </button>
                </div>
                {connectionError && <p className="text-sm mt-2" style={{ color: '#dc2626' }}>{connectionError}</p>}
              </div>

              {/* 接続コードを生成して相手に渡す */}
              <div>
                <p className="text-gray-500 text-sm mb-2">接続コードを生成して相手の管理者に渡す</p>
                {generatedConnectionCode ? (
                  <div className="flex items-center justify-between px-4 py-3 bg-gray-50 rounded-lg gap-2">
                    <span className="text-gray-900" style={{ fontFamily: 'monospace', letterSpacing: '0.1em' }}>{generatedConnectionCode}</span>
                    <button
                      onClick={handleCopyConnectionCode}
                      className="px-3 py-1 text-xs text-gray-700 border border-gray-300 rounded-lg hover:bg-gray-100 transition-colors flex items-center gap-1 flex-shrink-0"
                    >
                      {connectionCodeCopied ? (
                        <><CheckCircle2 className="w-4 h-4" style={{ color: '#16a34a' }} />コピー済み</>
                      ) : (
                        <><Copy className="w-4 h-4" />コピー</>
                      )}
                    </button>
                  </div>
                ) : (
                  <button
                    onClick={handleGenerateConnectionCode}
                    disabled={isGeneratingCode}
                    className="px-4 py-2 bg-gray-100 text-gray-700 rounded-lg hover:bg-gray-200 transition-colors disabled:opacity-50 flex items-center gap-1"
                  >
                    {isGeneratingConnCode ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
                    接続コードを生成
                  </button>
                )}
                <p className="text-gray-400 text-xs mt-2">コードは24時間有効です。相手の管理者がこのコードを入力すると接続されます。</p>
              </div>
            </>
          ) : (
            <p className="text-gray-400 text-xs">接続の追加・解除は管理者のみ行えます。</p>
          )}
        </div>
      </div>

      {/* 目標・やりたいこと */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <div className="flex items-center gap-3 mb-6">
          <div className="w-10 h-10 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-xl flex items-center justify-center">
            <Target className="w-5 h-5 text-white" />
          </div>
          <div>
            <h3 className="text-gray-900">目標・やりたいこと</h3>
            <p className="text-gray-600 text-sm mt-1">あなたの目標や挑戦したいことを設定</p>
          </div>
        </div>

        <div className="space-y-4">
          <textarea
            value={goals}
            onChange={(e) => setGoals(e.target.value)}
            placeholder="ここに入力してください"
            rows={4}
            className="w-full px-4 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent resize-none"
          />
          <button
            onClick={handleSaveGoals}
            disabled={isSavingGoals}
            className="w-full sm:w-auto px-6 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all shadow-md hover:shadow-lg disabled:opacity-50 flex items-center justify-center gap-2"
          >
            {isSavingGoals ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                保存中...
              </>
            ) : (
              '目標を保存'
            )}
          </button>
        </div>
      </div>

      {/* 忙しさメーター */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <div className="flex items-center gap-3 mb-6">
          <div className="w-10 h-10 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-xl flex items-center justify-center">
            <Activity className="w-5 h-5 text-white" />
          </div>
          <div className="flex items-center gap-2">
            <h3 className="text-gray-900">忙しさメーター</h3>
            {isSavingBusyness && (
              <Loader2 className="w-4 h-4 animate-spin text-blue-600" />
            )}
          </div>
        </div>

        <div className="space-y-4">
          <p className="text-gray-600 text-sm sm:text-base">
            現在の大学生活の忙しさを設定してください。メンバーがあなたの状況を理解するのに役立ちます。
          </p>

          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-gray-700">現在のレベル:</span>
              <span className={`px-4 py-2 bg-gradient-to-r ${getBusynessColor(busynessLevel)} text-white rounded-lg shadow-md`}>
                {getBusynessLabel(busynessLevel)}
              </span>
            </div>

            <input
              type="range"
              min="1"
              max="5"
              value={busynessLevel}
              onChange={(e) => handleSaveBusyness(Number(e.target.value))}
              className="w-full h-2 bg-gray-200 rounded-lg appearance-none cursor-pointer slider"
              style={{
                background: `linear-gradient(to right,
                  #10b981 0%,
                  #3b82f6 25%,
                  #eab308 50%,
                  #f97316 75%,
                  #ef4444 100%)`
              }}
            />

            <div className="flex justify-between text-xs text-gray-500">
              <span>余裕</span>
              <span>普通</span>
              <span>忙しい</span>
            </div>
          </div>
        </div>
      </div>

      {/* プッシュ通知設定 */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <div className="flex items-center gap-3 mb-6">
          <div className="w-10 h-10 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-xl flex items-center justify-center">
            <Smartphone className="w-5 h-5 text-white" />
          </div>
          <div>
            <h3 className="text-gray-900">プッシュ通知</h3>
            <p className="text-gray-500 text-sm">アプリを開いていなくても通知を受け取れます（全団体共通）</p>
          </div>
        </div>

        {!pushNotificationSupported ? (
          <div className="p-4 bg-yellow-50 border border-yellow-200 rounded-lg">
            <p className="text-yellow-800 text-sm">
              お使いのブラウザはプッシュ通知に対応していません。
              Chrome、Firefox、Edgeなどの最新ブラウザをご利用ください。
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="flex items-center justify-between p-4 bg-gray-50 rounded-lg hover:bg-gray-100 transition-colors">
              <div className="flex-1">
                <p className="text-gray-900">プッシュ通知を受け取る</p>
                <p className="text-gray-600 text-sm mt-1">
                  オンにすると、アプリを閉じていてもお知らせを受け取れます（所属する全団体共通）。
                </p>
              </div>
              <button
                onClick={handleTogglePushNotification}
                disabled={isTogglingPush}
                className={`relative w-12 h-6 rounded-full transition-colors ${
                  pushNotificationEnabled ? 'bg-blue-500' : 'bg-gray-300'
                } ${isTogglingPush ? 'opacity-50' : ''}`}
              >
                {isTogglingPush ? (
                  <div className="absolute inset-0 flex items-center justify-center">
                    <Loader2 className="w-4 h-4 animate-spin text-white" />
                  </div>
                ) : (
                  <div
                    className={`absolute top-0.5 left-0.5 w-5 h-5 bg-white rounded-full transition-transform ${
                      pushNotificationEnabled ? 'transform translate-x-6' : ''
                    }`}
                  />
                )}
              </button>
            </div>

            {/* ネイティブアプリではこの警告は表示しない（Web Notification APIに依存するため） */}
            {!isNativeApp() && getNotificationPermission() === 'denied' && (
              <div className="p-4 bg-red-50 border border-red-200 rounded-lg">
                <p className="text-red-800 text-sm">
                  通知がブロックされています。ブラウザの設定から通知を許可してください。
                </p>
              </div>
            )}

          </div>
        )}

        {/* 機能ごとの通知オン/オフ */}
        <div className="mt-4 pt-4 border-t border-gray-100">
          <p className="text-gray-900 mb-1">通知する機能</p>
          <p className="text-gray-600 text-sm mb-3">
            オフにした機能は、アプリ内のお知らせもプッシュ通知も届かなくなります。
          </p>
          <div className="space-y-2">
            {NOTIF_FEATURES.map(f => (
              <div key={f.key} className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
                <span className="text-gray-800 text-sm">{f.label}</span>
                <button
                  onClick={() => handleToggleNotifPref(f.key)}
                  disabled={savingNotifKey === f.key}
                  className={`relative w-12 h-6 rounded-full transition-colors flex-shrink-0 ${
                    notifPrefs[f.key] ? 'bg-blue-500' : 'bg-gray-300'
                  } ${savingNotifKey === f.key ? 'opacity-50' : ''}`}
                >
                  <div
                    className={`absolute top-0.5 left-0.5 w-5 h-5 bg-white rounded-full transition-transform ${
                      notifPrefs[f.key] ? 'transform translate-x-6' : ''
                    }`}
                  />
                </button>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* セキュリティ */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <div className="flex items-center gap-3 mb-6">
          <div className="w-10 h-10 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-xl flex items-center justify-center">
            <Lock className="w-5 h-5 text-white" />
          </div>
          <h3 className="text-gray-900">セキュリティ</h3>
        </div>

        <div className="space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 bg-gray-50 rounded-lg">
            <div>
              <p className="text-gray-900">パスワード</p>
              <p className="text-gray-600 text-sm mt-1">
                パスワードを変更してアカウントのセキュリティを強化
              </p>
            </div>
            <button
              onClick={handlePasswordReset}
              disabled={isResettingPassword}
              className="px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all disabled:opacity-50 whitespace-nowrap flex items-center gap-2"
            >
              {isResettingPassword ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  送信中...
                </>
              ) : (
                'パスワードリセット'
              )}
            </button>
          </div>
        </div>
      </div>

      {/* 他の団体に参加 */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <div className="flex items-center gap-3 mb-6">
          <div className="w-10 h-10 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-xl flex items-center justify-center">
            <UserPlus className="w-5 h-5 text-white" />
          </div>
          <h3 className="text-gray-900">他の団体に参加</h3>
        </div>

        <div className="space-y-4">
          <p className="text-gray-600 text-sm">
            招待コードを入力して、新しい団体に参加できます
          </p>
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              type="text"
              value={joinInviteCode}
              onChange={(e) => setJoinInviteCode(e.target.value.toUpperCase())}
              placeholder="招待コードを入力"
              maxLength={8}
              className="flex-1 px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent uppercase"
            />
            <button
              onClick={handleJoinOrganization}
              disabled={isJoining || !joinInviteCode.trim()}
              className="px-6 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all shadow-md hover:shadow-lg disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
            >
              {isJoining ? '参加中...' : '参加'}
            </button>
          </div>
        </div>
      </div>

      {/* アカウント削除（危険操作） */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6 border border-red-100">
        <div className="flex items-center gap-3 mb-4">
          <div className="w-10 h-10 bg-red-100 rounded-xl flex items-center justify-center">
            <Trash2 className="w-5 h-5 text-red-600" />
          </div>
          <div>
            <h3 className="text-gray-900">アカウント削除</h3>
            <p className="text-gray-600 text-sm mt-1">アカウントとデータを完全に削除します</p>
          </div>
        </div>
        <div className="p-4 bg-red-50 rounded-lg mb-4">
          <p className="text-red-800 text-sm">
            この操作は取り消せません。プロフィール・所属・通知などのデータが完全に削除され、すべての団体から退出します。
          </p>
        </div>
        <button
          onClick={() => { setDeleteAccountConfirmText(''); setShowDeleteAccountModal(true); }}
          className="px-4 py-2 text-white rounded-lg transition-colors"
          style={{ backgroundColor: '#dc2626' }}
        >
          アカウントを削除
        </button>
      </div>

      {/* アカウント削除 確認モーダル */}
      {showDeleteAccountModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50"
          onClick={() => !isDeletingAccount && setShowDeleteAccountModal(false)}
        >
          <div
            className="bg-white rounded-2xl shadow-2xl max-w-md w-full p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 bg-red-100 rounded-full flex items-center justify-center">
                <AlertTriangle className="w-5 h-5 text-red-600" />
              </div>
              <h3 className="text-gray-900 font-bold">本当に削除しますか？</h3>
            </div>
            <p className="text-gray-600 text-sm mb-4">
              この操作は取り消せません。続行するには、下の入力欄に「削除」と入力してください。
            </p>
            <input
              type="text"
              value={deleteAccountConfirmText}
              onChange={(e) => setDeleteAccountConfirmText(e.target.value)}
              placeholder="削除"
              className="block w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-red-500 focus:border-red-500 outline-none mb-4"
              style={{ fontSize: '16px' }}
            />
            <div className="flex gap-3">
              <button
                onClick={() => setShowDeleteAccountModal(false)}
                disabled={isDeletingAccount}
                className="flex-1 px-4 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors disabled:opacity-50"
              >
                キャンセル
              </button>
              <button
                onClick={handleDeleteAccount}
                disabled={isDeletingAccount || deleteAccountConfirmText.trim() !== '削除'}
                className="flex-1 px-4 py-2 text-white rounded-lg transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
                style={{ backgroundColor: '#dc2626' }}
              >
                {isDeletingAccount ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    削除中...
                  </>
                ) : (
                  '削除する'
                )}
              </button>
            </div>
          </div>
        </div>
      )}
      </>
      )}
      {/* ===== ここまで通常の設定 ===== */}

      {/* ===== 管理者設定（mode === 'admin' のみ）===== */}
      {/* 管理者設定: 招待コード・招待リンク */}
      {mode === 'admin' && isAdmin && (
        <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
          <div className="flex items-center gap-3 mb-6">
            <div className="w-10 h-10 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-xl flex items-center justify-center">
              <Key className="w-5 h-5 text-white" />
            </div>
            <h3 className="text-gray-900">管理者設定</h3>
          </div>

          <div className="space-y-4">
            {/* 無期限(永続)招待コード */}
            <div className="p-4 bg-indigo-50 rounded-lg">
              <div className="flex items-center gap-2 mb-1">
                <Key className="w-4 h-4 text-indigo-600" />
                <p className="text-gray-900">無期限の招待コード</p>
              </div>
              <p className="text-gray-600 text-sm mb-3">
                任意の英数字（4〜12文字）で、何度でも無期限に使える招待コードを設定できます。
              </p>
              {(() => {
                const current = inviteCodes.find((c: any) => c.permanent);
                return current ? (
                  <div className="flex items-center justify-between p-3 bg-white rounded-lg border border-indigo-200 mb-3">
                    <div>
                      <p className="text-xs text-gray-500">現在のコード</p>
                      <p className="text-lg font-mono font-bold tracking-widest text-indigo-700">{current.code}</p>
                    </div>
                    <button
                      onClick={() => handleCopyCode(current.code)}
                      className="px-3 py-2 bg-indigo-600 text-white rounded-lg text-sm hover:bg-indigo-700 transition-colors whitespace-nowrap"
                    >
                      {copiedCode === current.code ? 'コピー済み' : 'コピー'}
                    </button>
                  </div>
                ) : (
                  <p className="text-sm text-gray-500 mb-3">まだ設定されていません</p>
                );
              })()}
              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  type="text"
                  value={permanentCodeInput}
                  onChange={(e) => setPermanentCodeInput(e.target.value.toUpperCase())}
                  placeholder="例: ABC123"
                  maxLength={12}
                  autoCapitalize="characters"
                  autoComplete="off"
                  className="flex-1 px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 tracking-widest font-mono"
                  style={{ fontSize: '16px' }}
                  disabled={settingPermanent}
                />
                <button
                  onClick={handleSetPermanentCode}
                  disabled={settingPermanent || !permanentCodeInput.trim()}
                  className="px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all shadow-md disabled:opacity-50 whitespace-nowrap"
                >
                  {settingPermanent ? '設定中...' : '設定する'}
                </button>
              </div>
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 bg-gray-50 rounded-lg">
              <div>
                <p className="text-gray-900">招待コード生成（30日間）</p>
                <p className="text-gray-600 text-sm mt-1">
                  新しいメンバーを招待するための使い切りコードを生成
                </p>
              </div>
              <button
                onClick={handleGenerateInviteCode}
                className="px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all shadow-md hover:shadow-lg"
                disabled={isGeneratingCode}
              >
                {isGeneratingCode ? '生成中...' : '招待コード生成'}
              </button>
            </div>

            <div className="space-y-2">
              {inviteCodes.filter((c: any) => !c.permanent && !(c.expiresAt && new Date(c.expiresAt) < new Date())).map((code) => (
                <div key={code.code} className="flex items-center justify-between p-4 bg-gray-50 rounded-lg">
                  <div>
                    <p className="text-gray-900">コード: {code.code}</p>
                    <p className="text-gray-600 text-sm mt-1">
                      有効期限: {formatDate(code.expiresAt)}
                    </p>
                  </div>
                  <button
                    onClick={() => handleCopyCode(code.code)}
                    className="px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all shadow-md hover:shadow-lg"
                  >
                    {copiedCode === code.code ? 'コピーしました' : 'コピー'}
                  </button>
                </div>
              ))}
            </div>

            {/* 無期限の招待リンク（団体ごとに1つ・何度でも使用可） */}
            <div className="border-t border-gray-200 pt-4 mt-4">
              {(() => {
                const permanentLink = inviteLinks.find((l: any) => l.permanent);
                const permUrl = permanentLink ? `${window.location.origin}${window.location.pathname}?invite=${permanentLink.token}` : '';
                return (
                  <>
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 rounded-lg" style={{ backgroundColor: '#ecfdf5' }}>
                      <div>
                        <div className="flex items-center gap-2">
                          <Link className="w-4 h-4" style={{ color: '#059669' }} />
                          <p className="text-gray-900">無期限の招待リンク</p>
                        </div>
                        <p className="text-gray-600 text-sm mt-1">
                          有効期限なし・何度でも使えるリンクです（団体につき1つ）。
                        </p>
                      </div>
                      <button
                        onClick={handleGeneratePermanentLink}
                        disabled={isGeneratingPermanentLink}
                        className="px-4 py-2 text-white rounded-lg transition-all shadow-md hover:shadow-lg whitespace-nowrap disabled:opacity-50"
                        style={{ backgroundColor: '#059669' }}
                      >
                        {isGeneratingPermanentLink ? '生成中...' : (permanentLink ? '再生成' : 'リンクを生成')}
                      </button>
                    </div>
                    {permanentLink && (
                      <div className="flex items-center justify-between gap-3 p-4 bg-gray-50 rounded-lg mt-2">
                        <p className="text-gray-900 text-sm truncate min-w-0 flex-1" title={permUrl}>{permUrl}</p>
                        <button
                          onClick={() => handleCopyLink(permanentLink.token)}
                          className="px-4 py-2 text-white rounded-lg transition-all shadow-md hover:shadow-lg whitespace-nowrap flex-shrink-0"
                          style={{ backgroundColor: '#059669' }}
                        >
                          {copiedLink === permanentLink.token ? 'コピー済み' : 'コピー'}
                        </button>
                      </div>
                    )}
                  </>
                );
              })()}
            </div>

            {/* 招待リンク生成 */}
            <div className="border-t border-gray-200 pt-4 mt-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 bg-green-50 rounded-lg">
                <div>
                  <div className="flex items-center gap-2">
                    <Link className="w-4 h-4 text-green-600" />
                    <p className="text-gray-900">一時的な招待リンク</p>
                  </div>
                  <p className="text-gray-600 text-sm mt-1">
                    24時間有効・何度でも使用可能なリンクを生成
                  </p>
                </div>
                <button
                  onClick={handleGenerateInviteLink}
                  className="px-4 py-2 bg-gradient-to-r from-green-500 to-emerald-600 text-white rounded-lg hover:from-green-600 hover:to-emerald-700 transition-all shadow-md hover:shadow-lg whitespace-nowrap"
                  disabled={isGeneratingLink}
                >
                  {isGeneratingLink ? '生成中...' : '招待リンク生成'}
                </button>
              </div>

              <div className="space-y-2 mt-2">
                {inviteLinks.filter((link: any) => !link.permanent && !(link.expiresAt && new Date(link.expiresAt) < new Date())).map((link) => (
                  <div key={link.token} className="flex items-center justify-between p-4 bg-gray-50 rounded-lg">
                    <div className="min-w-0 flex-1 mr-3">
                      <p className="text-gray-900 text-sm truncate">
                        ...?invite={link.token.slice(0, 8)}...
                      </p>
                      <p className="text-gray-600 text-sm mt-1">
                        有効期限: {formatDate(link.expiresAt)}
                      </p>
                    </div>
                    <button
                      onClick={() => handleCopyLink(link.token)}
                      className="px-4 py-2 bg-gradient-to-r from-green-500 to-emerald-600 text-white rounded-lg hover:from-green-600 hover:to-emerald-700 transition-all shadow-md hover:shadow-lg whitespace-nowrap flex-shrink-0"
                    >
                      {copiedLink === link.token ? 'コピー済み' : 'コピー'}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 団体削除（管理者のみ） */}
      {mode === 'admin' && isAdmin && (
        <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
          <div className="flex items-center gap-3 mb-6">
            <div className="w-10 h-10 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-xl flex items-center justify-center">
              <Trash2 className="w-5 h-5 text-white" />
            </div>
            <h3 className="text-gray-900">団体削除</h3>
          </div>

          <div className="space-y-4">
            <div className="p-4 bg-blue-50 rounded-lg">
              <div className="flex items-start gap-3">
                <AlertTriangle className="w-5 h-5 text-blue-600 flex-shrink-0 mt-0.5" />
                <div>
                  <p className="text-blue-800 font-medium">この操作は取り消せません</p>
                  <p className="text-blue-600 text-sm mt-1">
                    団体を削除すると、すべてのタスク、プロジェクト、チャット履歴、備品情報など、
                    この団体に関連するすべてのデータが完全に削除されます。
                  </p>
                </div>
              </div>
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 bg-gray-50 rounded-lg">
              <div>
                <p className="text-gray-900">団体の削除</p>
                <p className="text-gray-600 text-sm mt-1">
                  すべての管理者の承認が必要です
                </p>
              </div>
              <button
                onClick={() => {
                  setShowDeleteModal(true);
                  fetchDeleteStatus();
                }}
                className="px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all whitespace-nowrap"
              >
                削除手続きを開始
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 団体削除モーダル */}
      {deleteOrgModal.render && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className={`absolute inset-0 bg-black bg-opacity-50 ${deleteOrgModal.closing ? 'animate-modal-fade-out' : 'animate-modal-fade-in'}`}
            onClick={() => !isExecutingDelete && setShowDeleteModal(false)}
          />
          <div className={`bg-white rounded-2xl shadow-2xl max-w-lg w-full relative z-10 max-h-[90vh] overflow-y-auto ${deleteOrgModal.closing ? 'animate-modal-slide-down' : 'animate-modal-slide-up'}`}>
            <div className="p-6 border-b border-gray-200">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-full flex items-center justify-center">
                  <Trash2 className="w-5 h-5 text-white" />
                </div>
                <div>
                  <h3 className="text-lg font-bold text-gray-900">団体削除</h3>
                  <p className="text-gray-500 text-sm">{organizationName}</p>
                </div>
              </div>
            </div>

            <div className="p-6 space-y-6">
              {isLoadingDeleteStatus ? (
                <div className="flex items-center justify-center py-8">
                  <Loader2 className="w-6 h-6 animate-spin text-indigo-600" />
                </div>
              ) : deleteRequest ? (
                <>
                  {/* 削除リクエスト状態表示 */}
                  <div className="bg-blue-50 rounded-lg p-4">
                    <p className="text-blue-800 font-medium mb-2">削除リクエスト進行中</p>
                    <p className="text-blue-700 text-sm">
                      {deleteRequest.status === 'ready'
                        ? '全員の承認が完了しました。削除を実行できます。'
                        : `承認待ち: ${deleteRequest.approvals.length}/${deleteRequest.requiredApprovals.length}人が承認済み`}
                    </p>
                    {deleteRequest.expiresAt && (
                      <p className="text-blue-600 text-sm mt-2 flex items-center gap-1">
                        <Clock className="w-4 h-4" />
                        有効期限: {new Date(deleteRequest.expiresAt).toLocaleString('ja-JP', {
                          month: 'numeric',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}まで（24時間以内に全員の承認が必要）
                      </p>
                    )}
                  </div>

                  {/* 承認状況 */}
                  <div className="space-y-2">
                    <p className="text-gray-700 font-medium">承認状況:</p>
                    {approverNames.length > 0 && (
                      <div className="flex flex-wrap gap-2">
                        {approverNames.map((name, i) => (
                          <span key={i} className="px-3 py-1 bg-green-100 text-green-700 rounded-full text-sm flex items-center gap-1">
                            <CheckCircle2 className="w-4 h-4" />
                            {name}
                          </span>
                        ))}
                      </div>
                    )}
                    {pendingApproverNames.length > 0 && (
                      <div className="flex flex-wrap gap-2">
                        {pendingApproverNames.map((name, i) => (
                          <span key={i} className="px-3 py-1 bg-gray-100 text-gray-600 rounded-full text-sm flex items-center gap-1">
                            <Clock className="w-4 h-4" />
                            {name}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* 承認ボタン（まだ承認していない場合） */}
                  {!hasUserApproved && deleteRequest.status !== 'ready' && (
                    <button
                      onClick={handleApproveDelete}
                      disabled={isApprovingDelete}
                      className="w-full px-4 py-3 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all disabled:opacity-50 flex items-center justify-center gap-2"
                    >
                      {isApprovingDelete ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          承認中...
                        </>
                      ) : (
                        '削除を承認する'
                      )}
                    </button>
                  )}

                  {/* 削除実行（全員承認済みの場合） */}
                  {deleteRequest.status === 'ready' && (
                    <div className="space-y-4 pt-4 border-t border-gray-200">
                      <div className="bg-red-50 border border-red-300 rounded-lg p-4 space-y-3">
                        <p className="text-red-800 font-bold">削除すると元に戻せません</p>
                        <p className="text-red-700 text-sm">
                          会計の記録（予算・支出伺い・収入）や領収書の画像、議事録、マニュアル、チャットなど、団体のすべてのデータが完全に削除されます。
                        </p>
                        <p className="text-red-700 text-sm font-medium">
                          削除する前に、会計画面から支出伺い票などの Excel・PDF をダウンロードして、会計データの控えを保存してください。
                        </p>
                        <label className="flex items-start gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={accountingBackupConfirmed}
                            onChange={(e) => setAccountingBackupConfirmed(e.target.checked)}
                            disabled={isExecutingDelete}
                            className="mt-1 w-4 h-4"
                          />
                          <span className="text-sm text-red-800">会計データの控えを保存しました</span>
                        </label>
                      </div>
                      <div className="bg-blue-50 rounded-lg p-4">
                        <p className="text-blue-800 font-medium mb-2">最終確認</p>
                        <p className="text-blue-600 text-sm">
                          削除を実行するには、団体名「{organizationName}」を入力してください。
                        </p>
                      </div>
                      <input
                        type="text"
                        value={deleteConfirmText}
                        onChange={(e) => setDeleteConfirmText(e.target.value)}
                        placeholder={`「${organizationName}」と入力`}
                        className="w-full px-4 py-3 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      />
                      <button
                        onClick={handleExecuteDelete}
                        disabled={isExecutingDelete || deleteConfirmText !== organizationName || !accountingBackupConfirmed}
                        className="w-full px-4 py-3 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all disabled:opacity-50 flex items-center justify-center gap-2"
                      >
                        {isExecutingDelete ? (
                          <>
                            <Loader2 className="w-4 h-4 animate-spin" />
                            削除中...
                          </>
                        ) : (
                          '団体を完全に削除する'
                        )}
                      </button>
                    </div>
                  )}

                  {/* キャンセルボタン */}
                  <div className="flex gap-3 pt-4 border-t border-gray-200">
                    <button
                      onClick={handleCancelDelete}
                      disabled={isCancellingDelete || isExecutingDelete}
                      className="flex-1 px-4 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors disabled:opacity-50"
                    >
                      {isCancellingDelete ? '処理中...' : '削除リクエストをキャンセル'}
                    </button>
                    <button
                      onClick={() => setShowDeleteModal(false)}
                      disabled={isExecutingDelete}
                      className="flex-1 px-4 py-2 bg-gray-100 text-gray-700 rounded-lg hover:bg-gray-200 transition-colors disabled:opacity-50"
                    >
                      閉じる
                    </button>
                  </div>
                </>
              ) : (
                <>
                  {/* 削除リクエスト開始 */}
                  <div className="bg-blue-50 rounded-lg p-4">
                    <div className="flex items-start gap-3">
                      <AlertTriangle className="w-5 h-5 text-blue-600 flex-shrink-0 mt-0.5" />
                      <div>
                        <p className="text-blue-800 font-medium">この操作は取り消せません</p>
                        <p className="text-blue-600 text-sm mt-1">
                          団体「{organizationName}」を削除すると、会計の記録・領収書の画像を含むすべてのデータが完全に失われ、元に戻せません。事前に会計画面から会計データの控え（Excel・PDF）を保存してください。
                        </p>
                      </div>
                    </div>
                  </div>

                  <div className="bg-indigo-50 rounded-lg p-4">
                    <p className="text-indigo-800 font-medium mb-2">削除の流れ</p>
                    <ol className="text-indigo-700 text-sm space-y-1 list-decimal list-inside">
                      <li>削除リクエストを作成</li>
                      <li>すべての管理者が承認</li>
                      <li>団体名を入力して削除を実行</li>
                    </ol>
                  </div>

                  <div className="flex gap-3">
                    <button
                      onClick={() => setShowDeleteModal(false)}
                      className="flex-1 px-4 py-3 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors"
                    >
                      キャンセル
                    </button>
                    <button
                      onClick={handleRequestDelete}
                      disabled={isRequestingDelete}
                      className="flex-1 px-4 py-3 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all disabled:opacity-50 flex items-center justify-center gap-2"
                    >
                      {isRequestingDelete ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          処理中...
                        </>
                      ) : (
                        '削除リクエストを作成'
                      )}
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 規約・ポリシー（通常設定のみ） */}
      {mode === 'user' && (
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <h3 className="text-gray-900 mb-4">規約・ポリシー</h3>
        <div className="space-y-2">
          <button
            type="button"
            onClick={() => setOpenLegalDoc('terms')}
            className="w-full text-left p-3 bg-gray-50 rounded-lg hover:bg-gray-100 transition-colors text-gray-900"
          >
            利用規約
          </button>
          <button
            type="button"
            onClick={() => setOpenLegalDoc('privacy')}
            className="w-full text-left p-3 bg-gray-50 rounded-lg hover:bg-gray-100 transition-colors text-gray-900"
          >
            プライバシーポリシー
          </button>
        </div>
      </div>
      )}

      {openLegalDoc && (
        <LegalDocumentModal type={openLegalDoc} onClose={() => setOpenLegalDoc(null)} />
      )}
    </div>
  );
}
