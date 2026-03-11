import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Calendar, MessageCircle, Users, Settings, LogOut, ArrowLeft, ListTodo, Plus, Folder, BookOpen, Megaphone, X, Check, Trash2, Clock, Loader2, Package, ClipboardList, Building2, Wallet } from 'lucide-react';
import { ConfirmDialog } from './ConfirmDialog';
import { SharedCalendar } from './SharedCalendar';
import { TodoList } from './TodoList';
import { Settings as SettingsComponent } from './Settings';
import { MemberManagement } from './MemberManagement';
import { Chat } from './Chat';
import { Notifications, NotificationBadge, type Notification } from './Notifications';
import { ProjectManagement } from './ProjectManagement';
import { ManualManagement } from './ManualManagement';
import { EquipmentManagement } from './EquipmentManagement';
import { Survey } from './Survey';
import { AccountingManagement } from './AccountingManagement';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { useIOSPWA } from '../hooks/useIOSPWA';

interface Organization {
  id: string;
  name: string;
  role?: 'admin' | 'member' | 'accountant';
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
}

export function Dashboard({
  organizationName,
  organizationId,
  userName,
  userId,
  onBackToOrganizationSelector,
  onLogout,
  onPasswordReset,
  onOrganizationJoined
}: DashboardProps) {
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
  // タスクナビゲーション用のstate
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [navigatedFromCalendar, setNavigatedFromCalendar] = useState(false);
  const [showTasksOnCalendar, setShowTasksOnCalendar] = useState(false);
  // プッシュ通知からのチャットナビゲーション用
  const [chatTargetId, setChatTargetId] = useState<string | null>(null);
  // プッシュ通知からの支出伺い詳細ナビゲーション用
  const [initialExpenseId, setInitialExpenseId] = useState<string | null>(null);
  const [currentView, setCurrentViewState] = useState<'dashboard' | 'calendar' | 'todo' | 'settings' | 'members' | 'chat' | 'projects' | 'manual' | 'equipment' | 'survey' | 'accounting'>(() => {
    // URLから初期ビューを取得
    const params = new URLSearchParams(window.location.search);
    const view = params.get('view');
    if (view && ['dashboard', 'calendar', 'todo', 'settings', 'members', 'chat', 'projects', 'manual', 'equipment', 'survey', 'accounting'].includes(view)) {
      return view as typeof currentView;
    }
    return 'dashboard';
  });
  const [currentUserRole, setCurrentUserRole] = useState<'admin' | 'member' | 'accountant'>('member');
  const { isIOSPWA, viewportHeight } = useIOSPWA();

  // スクロール位置を管理するためのスタック
  const scrollStackRef = useRef<{ view: string; scrollY: number }[]>([]);

  // ビュー変更時にブラウザ履歴を更新（スクロール位置を保存）
  const setCurrentView = useCallback((view: typeof currentView, saveScroll = true) => {
    if (saveScroll && currentView !== view) {
      // 現在のスクロール位置を保存
      scrollStackRef.current.push({
        view: currentView,
        scrollY: window.scrollY,
      });
    }
    setCurrentViewState(view);
    const url = new URL(window.location.href);
    if (view === 'dashboard') {
      url.searchParams.delete('view');
    } else {
      url.searchParams.set('view', view);
    }
    window.history.pushState({ view }, '', url.toString());
    // 新しいビューに遷移したら画面トップへ
    if (saveScroll) {
      requestAnimationFrame(() => {
        window.scrollTo(0, 0);
      });
    }
  }, [currentView]);

  // 前の画面に戻る（スクロール位置を復元）
  const goBackWithScroll = useCallback(() => {
    const previous = scrollStackRef.current.pop();
    if (previous) {
      setCurrentViewState(previous.view as typeof currentView);
      const url = new URL(window.location.href);
      if (previous.view === 'dashboard') {
        url.searchParams.delete('view');
      } else {
        url.searchParams.set('view', previous.view);
      }
      window.history.replaceState({ view: previous.view }, '', url.toString());
      requestAnimationFrame(() => {
        window.scrollTo(0, previous.scrollY);
      });
    } else {
      setCurrentView('dashboard', false);
    }
  }, [setCurrentView]);

  // ブラウザの戻る・進むボタンに対応
  useEffect(() => {
    const handlePopState = (event: PopStateEvent) => {
      if (event.state?.view) {
        setCurrentViewState(event.state.view);
      } else {
        // viewがない場合はURLから取得
        const params = new URLSearchParams(window.location.search);
        const view = params.get('view');
        if (view && ['dashboard', 'calendar', 'todo', 'settings', 'members', 'chat', 'projects', 'manual', 'equipment', 'survey'].includes(view)) {
          setCurrentViewState(view as typeof currentView);
        } else {
          setCurrentViewState('dashboard');
        }
      }
    };

    window.addEventListener('popstate', handlePopState);

    // 初回ロード時に現在の状態を履歴に追加
    const params = new URLSearchParams(window.location.search);
    const view = params.get('view') || 'dashboard';
    window.history.replaceState({ view }, '', window.location.href);

    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, []);

  // プッシュ通知クリック時のナビゲーション処理
  const handleNotificationNavigation = useCallback((link: string) => {
    if (link.startsWith('chat:')) {
      // chat:member:ID or chat:group:ID 形式
      const targetId = link.replace('chat:', '');
      setChatTargetId(targetId);
      setCurrentView('chat');
    } else if (link === 'chat') {
      setCurrentView('chat');
    } else if (link === 'todo') {
      setCurrentView('todo');
    } else if (link === 'calendar') {
      setCurrentView('calendar');
    } else if (link === 'members') {
      setCurrentView('members');
    } else if (link === 'accounting') {
      setCurrentView('accounting');
    } else if (link.startsWith('accounting:')) {
      const expenseId = link.replace('accounting:', '');
      setInitialExpenseId(expenseId);
      setCurrentView('accounting');
    }
  }, [setCurrentView]);

  // Service Workerからのプッシュ通知クリックメッセージを受信
  useEffect(() => {
    const handleServiceWorkerMessage = (event: MessageEvent) => {
      if (event.data?.type === 'NOTIFICATION_CLICK' && event.data?.notificationData?.link) {
        handleNotificationNavigation(event.data.notificationData.link);
      }
    };

    navigator.serviceWorker?.addEventListener('message', handleServiceWorkerMessage);

    // URLパラメータからのプッシュ通知ナビゲーション（アプリが閉じていた場合）
    const params = new URLSearchParams(window.location.search);
    const notificationLink = params.get('notificationLink');
    if (notificationLink) {
      handleNotificationNavigation(notificationLink);
      // パラメータをクリーンアップ
      const url = new URL(window.location.href);
      url.searchParams.delete('notificationLink');
      window.history.replaceState(null, '', url.toString());
    }

    return () => {
      navigator.serviceWorker?.removeEventListener('message', handleServiceWorkerMessage);
    };
  }, [handleNotificationNavigation]);

  // タスクへのナビゲーションハンドラ
  const handleNavigateToTask = useCallback((taskType: 'todo' | 'project', taskId: string, projectId?: string) => {
    setSelectedTaskId(taskId);
    setNavigatedFromCalendar(true);
    setShowTasksOnCalendar(true);
    if (taskType === 'project' && projectId) {
      setSelectedProjectId(projectId);
      setCurrentView('projects');
    } else {
      setSelectedProjectId(null);
      setCurrentView('todo');
    }
  }, [setCurrentView]);

  // タスク選択をクリアし、カレンダーから遷移した場合はカレンダーに戻る
  const handleClearTaskSelection = useCallback(() => {
    setSelectedTaskId(null);
    setSelectedProjectId(null);
    if (navigatedFromCalendar) {
      setNavigatedFromCalendar(false);
      setCurrentView('calendar');
    }
  }, [navigatedFromCalendar, setCurrentView]);

  // メンバー情報（APIから取得）
  interface Member {
    id: string;
    name: string;
  }
  const [members, setMembers] = useState<Member[]>([]);

  // ユーザーのロールとメンバー情報を取得
  useEffect(() => {
    const fetchMembersAndRole = async () => {
      try {
        const supabase = createClient();
        const { data: { session } } = await supabase.auth.getSession();

        if (session?.access_token) {
          const response = await fetch(
            `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/members`,
            {
              headers: {
                'Authorization': `Bearer ${session.access_token}`,
              },
            }
          );

          const result = await response.json();
          if (response.ok) {
            if (result.currentUserRole) {
              setCurrentUserRole(result.currentUserRole);
            }
            if (result.members) {
              setMembers(result.members.map((m: { id: string; name: string }) => ({
                id: m.id,
                name: m.name,
              })));
            }
          }
        }
      } catch (error) {
        console.error('Failed to fetch members:', error);
      }
    };

    fetchMembersAndRole();
  }, [organizationId]);
  const [showNotifications, setShowNotifications] = useState(false);
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [notificationsLoading, setNotificationsLoading] = useState(false);

  // 未読通知数を各カテゴリごとに計算
  const unreadChatCount = notifications.filter(
    n => !n.read && (n.type === 'chat_message' || n.type === 'mention')
  ).length;
  const unreadTaskCount = notifications.filter(
    n => !n.read && (n.type === 'task_assigned' || n.type === 'task_comment')
  ).length;
  const unreadSurveyCount = notifications.filter(
    n => !n.read && n.type === 'survey'
  ).length;

  // 会計管理バッジ用カウント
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
  }, [organizationId, currentView]);

  // 特定タイプの通知を一括既読にする関数
  const markNotificationsByTypeAsRead = async (types: string[]) => {
    const targetNotifications = notifications.filter(
      n => !n.read && types.includes(n.type)
    );
    if (targetNotifications.length === 0) return;

    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) return;

      // 各通知を既読にする
      await Promise.all(
        targetNotifications.map(n =>
          fetch(
            `https://${projectId}.supabase.co/functions/v1/make-server-04680042/notifications/${n.id}/read`,
            {
              method: 'PUT',
              headers: { 'Authorization': `Bearer ${session.access_token}` },
            }
          )
        )
      );

      // ローカルステートを更新
      setNotifications(prev =>
        prev.map(n =>
          types.includes(n.type) ? { ...n, read: true } : n
        )
      );
    } catch (error) {
      console.error('Failed to mark notifications as read:', error);
    }
  };

  // 特定の通知IDリストを既読にする関数
  const markNotificationsByIdsAsRead = async (ids: string[]) => {
    if (ids.length === 0) return;

    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) return;

      await Promise.all(
        ids.map(id =>
          fetch(
            `https://${projectId}.supabase.co/functions/v1/make-server-04680042/notifications/${id}/read`,
            {
              method: 'PUT',
              headers: { 'Authorization': `Bearer ${session.access_token}` },
            }
          )
        )
      );

      setNotifications(prev =>
        prev.map(n =>
          ids.includes(n.id) ? { ...n, read: true } : n
        )
      );
    } catch (error) {
      console.error('Failed to mark notifications as read:', error);
    }
  };

  // 通知を取得
  const fetchNotifications = async () => {
    try {
      setNotificationsLoading(true);
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();

      if (!session?.access_token) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/notifications/${organizationId}`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.notifications) {
        setNotifications(result.notifications.map((n: any) => ({
          id: n.id,
          type: n.type,
          title: n.title,
          description: n.message,
          timestamp: new Date(n.created_at),
          read: n.is_read,
          sender: n.sender_name,
          link: n.link,
          relatedId: n.related_id,
        })));
      }
    } catch (error) {
      console.error('Failed to fetch notifications:', error);
    } finally {
      setNotificationsLoading(false);
    }
  };

  // 初回取得と定期的な更新
  useEffect(() => {
    fetchNotifications();
    const interval = setInterval(fetchNotifications, 30000); // 30秒ごとに更新
    return () => clearInterval(interval);
  }, [organizationId]);

  // 全体通知（お知らせ）用の状態
  interface Announcement {
    id: string;
    title: string;
    description: string;
    color: string;
    created_by: string;
    created_by_name: string;
    is_approved: boolean;
    created_at: string;
  }

  const [announcements, setAnnouncements] = useState<Announcement[]>([]);
  const [announcementsLoading, setAnnouncementsLoading] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const [showAnnouncementDetail, setShowAnnouncementDetail] = useState<Announcement | null>(null);
  const [showAddAnnouncementModal, setShowAddAnnouncementModal] = useState(false);
  const [newAnnouncementTitle, setNewAnnouncementTitle] = useState('');
  const [newAnnouncementDescription, setNewAnnouncementDescription] = useState('');
  const [newAnnouncementColor, setNewAnnouncementColor] = useState('blue');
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
  ];

  const getColorClass = (color: string) => {
    const found = colorOptions.find(c => c.value === color);
    return found ? found.bg : 'bg-blue-500';
  };

  // 全体通知を取得
  const fetchAnnouncements = async (includePending = false) => {
    try {
      setAnnouncementsLoading(true);
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();

      if (!session?.access_token) return;

      const url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/announcements/${organizationId}${includePending ? '?includePending=true' : ''}`;
      const response = await fetch(url, {
        headers: {
          'Authorization': `Bearer ${session.access_token}`,
        },
      });

      const result = await response.json();
      if (response.ok && result.announcements) {
        setAnnouncements(result.announcements);
        setPendingCount(result.pendingCount || 0);
      }
    } catch (error) {
      console.error('Failed to fetch announcements:', error);
    } finally {
      setAnnouncementsLoading(false);
    }
  };

  // 初回取得
  useEffect(() => {
    fetchAnnouncements(currentUserRole === 'admin');
  }, [organizationId, currentUserRole]);

  const handleLogoutClick = () => {
    setShowLogoutConfirm(true);
  };

  const handleConfirmLogout = () => {
    setShowLogoutConfirm(false);
    onLogout();
  };

  const handleCancelLogout = () => {
    setShowLogoutConfirm(false);
  };

  // 全体通知を作成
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
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${session.access_token}`,
          },
          body: JSON.stringify({
            title: newAnnouncementTitle.trim(),
            description: newAnnouncementDescription.trim(),
            color: newAnnouncementColor,
          }),
        }
      );

      const result = await response.json();
      if (response.ok) {
        if (result.needsApproval) {
          alert('通知を申請しました。管理者の承認後に公開されます。');
        } else {
          // 管理者の場合は直接追加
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

  // 全体通知を承認
  const handleApproveAnnouncement = async (announcementId: string) => {
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();

      if (!session?.access_token) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/announcements/${organizationId}/${announcementId}/approve`,
        {
          method: 'PUT',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      if (response.ok) {
        // 承認済みに更新
        setAnnouncements(announcements.map(a =>
          a.id === announcementId ? { ...a, is_approved: true } : a
        ));
        setPendingCount(Math.max(0, pendingCount - 1));
      }
    } catch (error) {
      console.error('Failed to approve announcement:', error);
    }
  };

  // 全体通知を却下
  const handleRejectAnnouncement = async (announcementId: string) => {
    if (!confirm('この通知を却下しますか？')) return;

    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();

      if (!session?.access_token) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/announcements/${organizationId}/${announcementId}/reject`,
        {
          method: 'DELETE',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      if (response.ok) {
        setAnnouncements(announcements.filter(a => a.id !== announcementId));
        setPendingCount(Math.max(0, pendingCount - 1));
      }
    } catch (error) {
      console.error('Failed to reject announcement:', error);
    }
  };

  // 全体通知を削除
  const handleDeleteAnnouncement = async (announcementId: string) => {
    if (!confirm('この通知を削除しますか？')) return;

    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();

      if (!session?.access_token) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/announcements/${organizationId}/${announcementId}`,
        {
          method: 'DELETE',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      if (response.ok) {
        setAnnouncements(announcements.filter(a => a.id !== announcementId));
        setShowAnnouncementDetail(null);
      }
    } catch (error) {
      console.error('Failed to delete announcement:', error);
    }
  };

  // 時間フォーマット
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

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/notifications/${id}/read`,
        {
          method: 'PUT',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      if (response.ok) {
        setNotifications(notifications.map(n =>
          n.id === id ? { ...n, read: true } : n
        ));
      }
    } catch (error) {
      console.error('Failed to mark notification as read:', error);
    }
  };

  const handleMarkAllAsRead = async () => {
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();

      if (!session?.access_token) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/notifications/${organizationId}/read-all`,
        {
          method: 'PUT',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      if (response.ok) {
        setNotifications(notifications.map(n => ({ ...n, read: true })));
      }
    } catch (error) {
      console.error('Failed to mark all notifications as read:', error);
    }
  };

  const handleDeleteNotification = (id: string) => {
    // 削除はUI上でのみ行う（APIには削除エンドポイントを追加しない場合）
    setNotifications(notifications.filter(n => n.id !== id));
  };

  const handleNotificationClick = (notification: Notification) => {
    // 通知のリンクに基づいてナビゲート
    if (notification.link) {
      handleNotificationNavigation(notification.link);
    }
    setShowNotifications(false);
  };

  const unreadCount = notifications.filter(n => !n.read).length;

  return (
    <div
      className="bg-gradient-to-br from-blue-50 via-indigo-50 to-purple-50"
      style={{ minHeight: isIOSPWA ? `${viewportHeight}px` : '100vh' }}
    >
      {/* ヘッダー */}
      <header className="bg-white shadow-sm">
        <div className="max-w-7xl mx-auto px-4 py-4 flex items-center justify-between">
          <div className="flex items-center">
            {/* 前の画面に戻るボタン（ダッシュボード以外で表示） */}
            {currentView !== 'dashboard' && (
              <button
                onClick={goBackWithScroll}
                className="mr-2 p-2 text-gray-500 hover:text-gray-900 hover:bg-gray-100 rounded-lg transition-colors"
                title="ダッシュボードに戻る"
              >
                <ArrowLeft className="w-5 h-5" />
              </button>
            )}
            {/* 団体選択に戻るボタン */}
            <button
              onClick={onBackToOrganizationSelector}
              className="mr-3 p-2 text-gray-500 hover:text-indigo-600 hover:bg-indigo-50 rounded-lg transition-colors"
              title="団体選択に戻る"
            >
              <Building2 className="w-5 h-5" />
            </button>
            <h1 className="text-gray-900">{organizationName}</h1>
          </div>
          <div className="flex items-center gap-4">
            <span className="text-gray-700">{userName}</span>
            <NotificationBadge 
              count={unreadCount}
              onClick={() => setShowNotifications(true)}
            />
            <button
              onClick={handleLogoutClick}
              className="text-gray-600 hover:text-gray-900 transition-colors"
            >
              <LogOut className="w-5 h-5" />
            </button>
          </div>
        </div>
      </header>

      {/* メインコンテンツ */}
      <main className="max-w-7xl mx-auto px-4 py-8">
        {currentView === 'dashboard' && (
          <>
            <div className="mb-8">
              <h2 className="text-gray-900 mb-2">ダッシュボード</h2>
              <p className="text-gray-600">
                {organizationName}の活動を管理しましょう
              </p>
            </div>

            {/* 機能カードグリッド */}
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
              {/* スケジュール管理 */}
              <div 
                onClick={() => setCurrentView('calendar')}
                className="bg-white rounded-2xl shadow-lg p-6 hover:shadow-xl transition-shadow cursor-pointer"
              >
                <div className="w-12 h-12 bg-blue-100 rounded-xl flex items-center justify-center mb-4">
                  <Calendar className="w-6 h-6 text-blue-600" />
                </div>
                <h3 className="text-gray-900 mb-2">スケジュール管理</h3>
                <p className="text-gray-600">
                  イベントやミーティングの予定を確認・追加できます
                </p>
              </div>

              {/* メッセージ */}
              <div
                onClick={() => setCurrentView('chat')}
                className="relative bg-white rounded-2xl shadow-lg p-6 hover:shadow-xl transition-shadow cursor-pointer"
              >
                {unreadChatCount > 0 && (
                  <span className="absolute -top-2 -left-2 bg-red-500 text-white text-xs font-bold rounded-full min-w-[22px] h-[22px] flex items-center justify-center px-1.5 shadow-md">
                    {unreadChatCount > 99 ? '99+' : unreadChatCount}
                  </span>
                )}
                <div className="w-12 h-12 bg-indigo-100 rounded-xl flex items-center justify-center mb-4">
                  <MessageCircle className="w-6 h-6 text-indigo-600" />
                </div>
                <h3 className="text-gray-900 mb-2">メッセージ</h3>
                <p className="text-gray-600">
                  メンバーとチャットでコミュニケーションを取れます
                </p>
              </div>

              {/* メンバー管理 */}
              <div 
                onClick={() => setCurrentView('members')}
                className="bg-white rounded-2xl shadow-lg p-6 hover:shadow-xl transition-shadow cursor-pointer"
              >
                <div className="w-12 h-12 bg-purple-100 rounded-xl flex items-center justify-center mb-4">
                  <Users className="w-6 h-6 text-purple-600" />
                </div>
                <h3 className="text-gray-900 mb-2">メンバー管理</h3>
                <p className="text-gray-600">
                  団体のメンバー情報を確認・管理できます
                </p>
              </div>

              {/* Todoリスト（一時的に非表示） */}
              {/* <div
                onClick={() => setCurrentView('todo')}
                className="relative bg-white rounded-2xl shadow-lg p-6 hover:shadow-xl transition-shadow cursor-pointer"
              >
                {unreadTaskCount > 0 && (
                  <span className="absolute -top-2 -left-2 bg-red-500 text-white text-xs font-bold rounded-full min-w-[22px] h-[22px] flex items-center justify-center px-1.5 shadow-md">
                    {unreadTaskCount > 99 ? '99+' : unreadTaskCount}
                  </span>
                )}
                <div className="w-12 h-12 bg-green-100 rounded-xl flex items-center justify-center mb-4">
                  <ListTodo className="w-6 h-6 text-green-600" />
                </div>
                <h3 className="text-gray-900 mb-2">Todoリスト</h3>
                <p className="text-gray-600">
                  タスクを追加・管理できます
                </p>
              </div> */}

              {/* プロジェクト管理 */}
              <div 
                onClick={() => setCurrentView('projects')}
                className="bg-white rounded-2xl shadow-lg p-6 hover:shadow-xl transition-shadow cursor-pointer"
              >
                <div className="w-12 h-12 bg-yellow-100 rounded-xl flex items-center justify-center mb-4">
                  <Folder className="w-6 h-6 text-yellow-600" />
                </div>
                <h3 className="text-gray-900 mb-2">プロジェクト管理</h3>
                <p className="text-gray-600">
                  プロジェクトを追加・管理できます
                </p>
              </div>

              {/* マニュアル管理 */}
              <div
                onClick={() => setCurrentView('manual')}
                className="bg-white rounded-2xl shadow-lg p-6 hover:shadow-xl transition-shadow cursor-pointer"
              >
                <div className="w-12 h-12 bg-gray-100 rounded-xl flex items-center justify-center mb-4">
                  <BookOpen className="w-6 h-6 text-gray-600" />
                </div>
                <h3 className="text-gray-900 mb-2">マニュアル管理</h3>
                <p className="text-gray-600">
                  マニュアルを追加・管理できます
                </p>
              </div>

              {/* 備品管理 */}
              <div
                onClick={() => setCurrentView('equipment')}
                className="bg-white rounded-2xl shadow-lg p-6 hover:shadow-xl transition-shadow cursor-pointer"
              >
                <div className="w-12 h-12 bg-orange-100 rounded-xl flex items-center justify-center mb-4">
                  <Package className="w-6 h-6 text-orange-600" />
                </div>
                <h3 className="text-gray-900 mb-2">備品管理</h3>
                <p className="text-gray-600">
                  団体の備品を表形式で登録・管理できます
                </p>
              </div>

              {/* アンケート */}
              <div
                onClick={() => setCurrentView('survey')}
                className="relative bg-white rounded-2xl shadow-lg p-6 hover:shadow-xl transition-shadow cursor-pointer"
              >
                {unreadSurveyCount > 0 && (
                  <span className="absolute -top-2 -left-2 bg-red-500 text-white text-xs font-bold rounded-full min-w-[22px] h-[22px] flex items-center justify-center px-1.5 shadow-md">
                    {unreadSurveyCount > 99 ? '99+' : unreadSurveyCount}
                  </span>
                )}
                <div className="w-12 h-12 bg-red-100 rounded-xl flex items-center justify-center mb-4">
                  <ClipboardList className="w-6 h-6 text-red-600" />
                </div>
                <h3 className="text-gray-900 mb-2">アンケート</h3>
                <p className="text-gray-600">
                  メンバーにアンケートを実施できます
                </p>
              </div>

              {/* 会計管理 */}
              <div
                onClick={() => setCurrentView('accounting')}
                className="relative bg-white rounded-2xl shadow-lg p-6 hover:shadow-xl transition-shadow cursor-pointer"
              >
                {accountingBadgeCount > 0 && (
                  <span className="absolute -top-2 -left-2 bg-red-500 text-white text-xs font-bold rounded-full min-w-[22px] h-[22px] flex items-center justify-center px-1.5 shadow-md">
                    {accountingBadgeCount > 99 ? '99+' : accountingBadgeCount}
                  </span>
                )}
                <div className="w-12 h-12 bg-emerald-100 rounded-xl flex items-center justify-center mb-4">
                  <Wallet className="w-6 h-6 text-emerald-600" />
                </div>
                <h3 className="text-gray-900 mb-2">会計管理</h3>
                <p className="text-gray-600">
                  予算管理と支出伺いの提出・承認を行います
                </p>
              </div>

              {/* 設定 */}
              <div
                onClick={() => setCurrentView('settings')}
                className="bg-white rounded-2xl shadow-lg p-6 hover:shadow-xl transition-shadow cursor-pointer"
              >
                <div className="w-12 h-12 bg-gray-100 rounded-xl flex items-center justify-center mb-4">
                  <Settings className="w-6 h-6 text-gray-600" />
                </div>
                <h3 className="text-gray-900 mb-2">設定</h3>
                <p className="text-gray-600">
                  アカウント設定や通知設定を変更できます
                </p>
              </div>
            </div>

            {/* 全体通知 */}
            <div className="mt-8 bg-white rounded-2xl shadow-lg p-6">
              <div className="flex items-center justify-between mb-4">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-xl flex items-center justify-center">
                    <Megaphone className="w-5 h-5 text-white" />
                  </div>
                  <h3 className="text-gray-900">全体通知</h3>
                  {currentUserRole === 'admin' && pendingCount > 0 && (
                    <button
                      onClick={() => setShowPendingAnnouncements(!showPendingAnnouncements)}
                      className="flex items-center gap-1 px-2 py-1 bg-orange-100 text-orange-700 rounded-lg text-sm hover:bg-orange-200 transition-colors"
                    >
                      <Clock className="w-3 h-3" />
                      承認待ち {pendingCount}件
                    </button>
                  )}
                </div>
                <button
                  onClick={() => setShowAddAnnouncementModal(true)}
                  className="flex items-center gap-2 px-3 py-1 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all text-sm"
                >
                  <Plus className="w-4 h-4" />
                  通知追加
                </button>
              </div>

              {announcementsLoading ? (
                <div className="flex items-center justify-center py-8">
                  <Loader2 className="w-6 h-6 animate-spin text-blue-500" />
                </div>
              ) : (
                <div className="space-y-3">
                  {/* 承認待ち通知（管理者のみ表示） */}
                  {showPendingAnnouncements && currentUserRole === 'admin' && (
                    <div className="mb-4 p-4 bg-orange-50 rounded-lg border border-orange-200">
                      <h4 className="text-orange-800 text-sm font-medium mb-3">承認待ちの通知</h4>
                      <div className="space-y-2">
                        {announcements.filter(a => !a.is_approved).map(announcement => (
                          <div key={announcement.id} className="flex items-center justify-between p-3 bg-white rounded-lg border border-orange-200">
                            <div className="flex items-center gap-3 flex-1 min-w-0">
                              <div className={`w-3 h-3 ${getColorClass(announcement.color)} rounded-full flex-shrink-0`}></div>
                              <div className="min-w-0">
                                <p className="text-gray-900 text-sm truncate">{announcement.title}</p>
                                <p className="text-gray-500 text-xs">申請者: {announcement.created_by_name}</p>
                              </div>
                            </div>
                            <div className="flex items-center gap-2 flex-shrink-0">
                              <button
                                onClick={() => setShowAnnouncementDetail(announcement)}
                                className="px-2 py-1 text-gray-600 hover:bg-gray-100 rounded text-xs"
                              >
                                詳細
                              </button>
                              <button
                                onClick={() => handleApproveAnnouncement(announcement.id)}
                                className="p-1 text-blue-600 hover:bg-blue-100 rounded"
                                title="承認"
                              >
                                <Check className="w-4 h-4" />
                              </button>
                              <button
                                onClick={() => handleRejectAnnouncement(announcement.id)}
                                className="p-1 text-red-600 hover:bg-red-100 rounded"
                                title="却下"
                              >
                                <X className="w-4 h-4" />
                              </button>
                            </div>
                          </div>
                        ))}
                        {announcements.filter(a => !a.is_approved).length === 0 && (
                          <p className="text-orange-600 text-sm text-center py-2">承認待ちの通知はありません</p>
                        )}
                      </div>
                    </div>
                  )}

                  {/* 承認済み通知 */}
                  {announcements.filter(a => a.is_approved).length === 0 ? (
                    <div className="text-center py-8">
                      <Megaphone className="w-12 h-12 text-gray-300 mx-auto mb-2" />
                      <p className="text-gray-500">通知はありません</p>
                    </div>
                  ) : (
                    announcements.filter(a => a.is_approved).map(announcement => (
                      <div
                        key={announcement.id}
                        onClick={() => setShowAnnouncementDetail(announcement)}
                        className="flex items-center p-3 bg-gray-50 rounded-lg hover:bg-gray-100 cursor-pointer transition-colors"
                      >
                        <div className={`w-3 h-3 ${getColorClass(announcement.color)} rounded-full mr-3 flex-shrink-0`}></div>
                        <p className="text-gray-900 flex-1 truncate">{announcement.title}</p>
                        <span className="ml-auto text-gray-500 text-sm flex-shrink-0">{formatAnnouncementTime(announcement.created_at)}</span>
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          </>
        )}

        {currentView === 'calendar' && (
          <>
            <button
              onClick={goBackWithScroll}
              className="mb-4 flex items-center text-gray-600 hover:text-gray-900 transition-colors"
            >
              <ArrowLeft className="w-4 h-4 mr-2" />
              ダッシュボードに戻る
            </button>
            <SharedCalendar
              organizationName={organizationName}
              organizationId={organizationId}
              organizationMembers={members}
              currentUserId={userId}
              userRole={currentUserRole}
              onNavigateToTask={handleNavigateToTask}
              initialShowTasks={showTasksOnCalendar}
              onShowTasksChange={setShowTasksOnCalendar}
            />
          </>
        )}

        {currentView === 'todo' && (
          <>
            <button
              onClick={goBackWithScroll}
              className="mb-4 flex items-center text-gray-600 hover:text-gray-900 transition-colors"
            >
              <ArrowLeft className="w-4 h-4 mr-2" />
              ダッシュボードに戻る
            </button>
            <TodoList
              organizationName={organizationName}
              organizationId={organizationId}
              organizationMembers={members.map(m => ({ id: m.id, name: m.name }))}
              currentUserId={userId}
              currentUserRole={currentUserRole}
              initialSelectedTodoId={selectedTaskId || undefined}
              onClearSelection={handleClearTaskSelection}
              onTaskDetailOpen={(taskId) => {
                const taskNotifications = notifications.filter(
                  n => !n.read && (n.type === 'task_assigned' || n.type === 'task_comment') && n.link === 'todo'
                );
                if (taskNotifications.length > 0) {
                  markNotificationsByIdsAsRead(taskNotifications.map(n => n.id));
                }
              }}
            />
          </>
        )}

        {currentView === 'settings' && (
          <SettingsComponent
            organizationName={organizationName}
            organizationId={organizationId}
            currentUser={userName}
            currentUserId={userId}
            currentUserRole={currentUserRole}
            onBack={goBackWithScroll}
            onOrganizationJoined={onOrganizationJoined}
            onOrganizationDeleted={onBackToOrganizationSelector}
          />
        )}

        {currentView === 'members' && (
          <MemberManagement
            organizationName={organizationName}
            organizationId={organizationId}
            currentUser={userName}
            currentUserId={userId}
            currentUserRole={currentUserRole}
            onBack={goBackWithScroll}
          />
        )}

        {currentView === 'chat' && (
          <Chat
            organizationName={organizationName}
            organizationId={organizationId}
            currentUserId={userId}
            currentUserName={userName}
            onBack={goBackWithScroll}
            initialChatTargetId={chatTargetId || undefined}
            onClearInitialTarget={() => setChatTargetId(null)}
            onMessagesRead={() => markNotificationsByTypeAsRead(['chat_message', 'mention'])}
          />
        )}

        {currentView === 'projects' && (
          <>
            <button
              onClick={goBackWithScroll}
              className="mb-4 flex items-center text-gray-600 hover:text-gray-900 transition-colors"
            >
              <ArrowLeft className="w-4 h-4 mr-2" />
              ダッシュボードに戻る
            </button>
            <ProjectManagement
              organizationName={organizationName}
              organizationId={organizationId}
              organizationMembers={members.map(m => ({ id: m.id, name: m.name }))}
              currentUserId={userId}
              currentUserRole={currentUserRole}
              initialSelectedTaskId={selectedTaskId || undefined}
              initialSelectedProjectId={selectedProjectId || undefined}
              onClearSelection={handleClearTaskSelection}
              unreadTaskNotifications={notifications
                .filter(n => !n.read && (n.type === 'task_assigned' || n.type === 'task_comment') && n.relatedId)
                .map(n => ({ notificationId: n.id, relatedId: n.relatedId! }))}
              onTaskNotificationsRead={(ids) => markNotificationsByIdsAsRead(ids)}
            />
          </>
        )}

        {currentView === 'manual' && (
          <>
            <button
              onClick={goBackWithScroll}
              className="mb-4 flex items-center text-gray-600 hover:text-gray-900 transition-colors"
            >
              <ArrowLeft className="w-4 h-4 mr-2" />
              ダッシュボードに戻る
            </button>
            <ManualManagement
              organizationName={organizationName}
              organizationId={organizationId}
              organizationMembers={members}
              currentUserId={userId}
              currentUserRole={currentUserRole}
            />
          </>
        )}

        {currentView === 'equipment' && (
          <EquipmentManagement
            organizationName={organizationName}
            organizationId={organizationId}
            onBack={goBackWithScroll}
          />
        )}

        {currentView === 'survey' && (
          <Survey
            organizationName={organizationName}
            organizationId={organizationId}
            currentUserId={userId}
            currentUserName={userName}
            onBack={goBackWithScroll}
            onSurveyResponded={(surveyId) => {
              const surveyNotifications = notifications.filter(
                n => !n.read && n.type === 'survey' && n.relatedId === surveyId
              );
              if (surveyNotifications.length > 0) {
                markNotificationsByIdsAsRead(surveyNotifications.map(n => n.id));
              }
            }}
          />
        )}

        {currentView === 'accounting' && (
          <AccountingManagement
            organizationName={organizationName}
            organizationId={organizationId}
            currentUserId={userId}
            currentUserName={userName}
            currentUserRole={currentUserRole}
            onBack={goBackWithScroll}
            initialExpenseId={initialExpenseId}
            onInitialExpenseHandled={() => setInitialExpenseId(null)}
          />
        )}
      </main>

      <ConfirmDialog
        isOpen={showLogoutConfirm}
        title="ログアウト確認"
        message="ログアウトしますか？"
        confirmText="ログアウト"
        cancelText="キャンセル"
        onConfirm={handleConfirmLogout}
        onCancel={handleCancelLogout}
      />

      {/* 通知モーダル */}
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
          <div
            className="absolute inset-0 bg-black bg-opacity-50"
            onClick={() => {
              setShowAddAnnouncementModal(false);
              setNewAnnouncementTitle('');
              setNewAnnouncementDescription('');
              setNewAnnouncementColor('blue');
            }}
          />
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full relative z-10 p-6">
            <div className="flex items-center gap-3 mb-6">
              <div className="w-10 h-10 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-xl flex items-center justify-center">
                <Megaphone className="w-5 h-5 text-white" />
              </div>
              <div>
                <h3 className="text-gray-900 font-bold">通知を追加</h3>
                {currentUserRole !== 'admin' && (
                  <p className="text-gray-500 text-xs">管理者の承認後に公開されます</p>
                )}
              </div>
            </div>

            <div className="space-y-4">
              {/* 色選択 */}
              <div>
                <label className="block text-gray-700 text-sm mb-2">通知の色</label>
                <div className="flex flex-wrap gap-2">
                  {colorOptions.map(color => (
                    <button
                      key={color.value}
                      onClick={() => setNewAnnouncementColor(color.value)}
                      className={`w-8 h-8 ${color.bg} rounded-full transition-all ${
                        newAnnouncementColor === color.value
                          ? 'ring-2 ring-offset-2 ring-blue-500 scale-110'
                          : 'hover:scale-105'
                      }`}
                      title={color.label}
                    />
                  ))}
                </div>
              </div>

              {/* タイトル */}
              <div>
                <label className="block text-gray-700 text-sm mb-2">タイトル <span className="text-red-500">*</span></label>
                <input
                  type="text"
                  value={newAnnouncementTitle}
                  onChange={(e) => setNewAnnouncementTitle(e.target.value)}
                  className="w-full p-3 border-2 border-gray-200 rounded-lg focus:border-blue-500 focus:outline-none"
                  placeholder="通知のタイトルを入力"
                  maxLength={100}
                />
              </div>

              {/* 説明 */}
              <div>
                <label className="block text-gray-700 text-sm mb-2">説明</label>
                <textarea
                  value={newAnnouncementDescription}
                  onChange={(e) => setNewAnnouncementDescription(e.target.value)}
                  className="w-full p-3 border-2 border-gray-200 rounded-lg focus:border-blue-500 focus:outline-none resize-none"
                  placeholder="詳細な説明を入力（任意）"
                  rows={4}
                  maxLength={1000}
                />
              </div>

              {/* ボタン */}
              <div className="flex gap-3 pt-2">
                <button
                  onClick={() => {
                    setShowAddAnnouncementModal(false);
                    setNewAnnouncementTitle('');
                    setNewAnnouncementDescription('');
                    setNewAnnouncementColor('blue');
                  }}
                  className="flex-1 px-4 py-2.5 border-2 border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors font-medium"
                >
                  キャンセル
                </button>
                <button
                  onClick={handleCreateAnnouncement}
                  disabled={!newAnnouncementTitle.trim() || creatingAnnouncement}
                  className="flex-1 px-4 py-2.5 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all disabled:opacity-50 font-medium flex items-center justify-center gap-2"
                >
                  {creatingAnnouncement ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      送信中...
                    </>
                  ) : currentUserRole === 'admin' ? (
                    '追加'
                  ) : (
                    '申請'
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 通知詳細モーダル */}
      {showAnnouncementDetail && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="absolute inset-0 bg-black bg-opacity-50"
            onClick={() => setShowAnnouncementDetail(null)}
          />
          <div className="bg-white rounded-2xl shadow-2xl max-w-lg w-full relative z-10 overflow-hidden">
            {/* ヘッダー */}
            <div className={`${getColorClass(showAnnouncementDetail.color)} p-6`}>
              <div className="flex items-start justify-between">
                <div className="flex items-center gap-3">
                  <Megaphone className="w-8 h-8 text-white" />
                  <div>
                    <h3 className="text-white font-bold text-lg">{showAnnouncementDetail.title}</h3>
                    {!showAnnouncementDetail.is_approved && (
                      <span className="inline-block mt-1 px-2 py-0.5 bg-white bg-opacity-30 text-white rounded text-xs">
                        承認待ち
                      </span>
                    )}
                  </div>
                </div>
                <button
                  onClick={() => setShowAnnouncementDetail(null)}
                  className="p-1 text-white hover:bg-white hover:bg-opacity-20 rounded"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            {/* コンテンツ */}
            <div className="p-6">
              <div className="mb-4">
                <p className="text-gray-500 text-sm mb-1">通知者</p>
                <p className="text-gray-900">{showAnnouncementDetail.created_by_name}</p>
              </div>

              <div className="mb-4">
                <p className="text-gray-500 text-sm mb-1">投稿日時</p>
                <p className="text-gray-900">
                  {new Date(showAnnouncementDetail.created_at).toLocaleString('ja-JP', {
                    year: 'numeric',
                    month: 'long',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </p>
              </div>

              {showAnnouncementDetail.description && (
                <div className="mb-4">
                  <p className="text-gray-500 text-sm mb-1">説明</p>
                  <p className="text-gray-900 whitespace-pre-wrap">{showAnnouncementDetail.description}</p>
                </div>
              )}

              {/* アクションボタン */}
              <div className="flex gap-2 pt-4 border-t border-gray-200">
                {/* 未承認の場合、管理者は承認/却下ボタンを表示 */}
                {!showAnnouncementDetail.is_approved && currentUserRole === 'admin' && (
                  <>
                    <button
                      onClick={() => {
                        handleApproveAnnouncement(showAnnouncementDetail.id);
                        setShowAnnouncementDetail(null);
                      }}
                      className="flex-1 px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-colors flex items-center justify-center gap-2"
                    >
                      <Check className="w-4 h-4" />
                      承認
                    </button>
                    <button
                      onClick={() => {
                        handleRejectAnnouncement(showAnnouncementDetail.id);
                        setShowAnnouncementDetail(null);
                      }}
                      className="flex-1 px-4 py-2 bg-red-500 text-white rounded-lg hover:bg-red-600 transition-colors flex items-center justify-center gap-2"
                    >
                      <X className="w-4 h-4" />
                      却下
                    </button>
                  </>
                )}

                {/* 承認済みの場合、管理者または作成者は削除ボタンを表示 */}
                {showAnnouncementDetail.is_approved && (currentUserRole === 'admin' || showAnnouncementDetail.created_by === userId) && (
                  <button
                    onClick={() => handleDeleteAnnouncement(showAnnouncementDetail.id)}
                    className="px-4 py-2 text-red-600 hover:bg-red-50 rounded-lg transition-colors flex items-center gap-2"
                  >
                    <Trash2 className="w-4 h-4" />
                    削除
                  </button>
                )}

                <button
                  onClick={() => setShowAnnouncementDetail(null)}
                  className="flex-1 px-4 py-2 border-2 border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors"
                >
                  閉じる
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}