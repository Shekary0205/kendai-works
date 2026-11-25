import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bell, X, MessageSquare, Calendar, Users, CheckCircle, Trash2, ChevronLeft, CheckCheck, MoreHorizontal, Check } from 'lucide-react';
import { useBackButtonClose } from '../hooks/useBackButtonClose';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { usePcLayout } from '../hooks/usePcLayout';

export interface Notification {
  id: string;
  type: 'chat_message' | 'task_assigned' | 'task_comment' | 'message' | 'comment' | 'schedule' | 'member' | 'task' | 'survey' | 'mention';
  title: string;
  description: string;
  timestamp: Date;
  read: boolean;
  sender?: string;
  link?: string;
  relatedId?: string;
}

interface NotificationsProps {
  notifications: Notification[];
  onMarkAsRead: (id: string) => void;
  onMarkAllAsRead: () => void;
  onDelete: (id: string) => void;
  onClose: () => void;
  onNotificationClick?: (notification: Notification) => void;
}

export function Notifications({ notifications, onMarkAsRead, onMarkAllAsRead, onDelete, onClose, onNotificationClick }: NotificationsProps) {
  const [filter, setFilter] = useState<'all' | 'unread'>('all');
  const [menuTarget, setMenuTarget] = useState<Notification | null>(null);
  // PC: 右上のベルの下に開く小さなパネル。閉じるときは少しだけ残して動きを見せる
  const isPc = usePcLayout();
  const [pcClosing, setPcClosing] = useState(false);
  const pcCloseTimer = useRef<number | null>(null);
  const closePc = () => {
    if (pcCloseTimer.current !== null) return;
    setPcClosing(true);
    pcCloseTimer.current = window.setTimeout(onClose, 150);
  };
  useEffect(() => () => { if (pcCloseTimer.current !== null) window.clearTimeout(pcCloseTimer.current); }, []);
  useEffect(() => {
    if (!isPc) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closePc(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPc]);
  useBackButtonClose(true, isPc ? closePc : onClose);
  const menu = useAnimatedModal(menuTarget !== null, () => setMenuTarget(null));

  const getIcon = (type: Notification['type']) => {
    switch (type) {
      case 'chat_message':
      case 'message':
      case 'task_comment':
      case 'comment':
        return <MessageSquare />;
      case 'task_assigned':
      case 'task':
        return <CheckCircle />;
      case 'schedule':
        return <Calendar />;
      case 'member':
        return <Users />;
      default:
        return <Bell />;
    }
  };

  const filteredNotifications = notifications.filter(n =>
    filter === 'all' || (filter === 'unread' && !n.read)
  );

  const unreadCount = notifications.filter(n => !n.read).length;

  // シートの表示中に一覧が更新されても対象の最新状態を使う
  const menuItem = menuTarget ? (notifications.find(n => n.id === menuTarget.id) || menuTarget) : null;

  const listBody = (
    <>
        <div className="kw-seg">
          <button className={filter === 'all' ? 'is-on' : ''} onClick={() => setFilter('all')}>
            すべて {notifications.length}
          </button>
          <button className={filter === 'unread' ? 'is-on' : ''} onClick={() => setFilter('unread')}>
            未読 {unreadCount}
          </button>
        </div>

        {filteredNotifications.length === 0 ? (
          <div className="kw-card kw-swap" key="empty" style={{ alignItems: 'center', padding: '40px 20px' }}>
            <span className="kw-ic" style={{ width: 56, height: 56 }}><Bell /></span>
            <p className="kw-sub">{filter === 'unread' ? '未読の通知はありません' : '通知はありません'}</p>
          </div>
        ) : (
          <div className="kw-group kw-swap" key={filter}>
            {filteredNotifications.map((notification) => (
              <div
                key={notification.id}
                className="kw-row"
                role="button"
                tabIndex={0}
                style={{ cursor: 'pointer', alignItems: 'center' }}
                onClick={() => {
                  if (!notification.read) {
                    onMarkAsRead(notification.id);
                  }
                  if (onNotificationClick) {
                    onNotificationClick(notification);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && e.target === e.currentTarget) e.currentTarget.click();
                }}
              >
                <span className={`kw-ic${!notification.read ? ' is-p' : ''}`}>{getIcon(notification.type)}</span>
                <span className="kw-row-main">
                  <b className="kw-ellip">{notification.title}</b>
                  <span className="kw-ellip">{notification.description}</span>
                  <span className="kw-ellip">
                    {notification.sender ? `送信者: ${notification.sender} ・ ` : ''}{formatTimestamp(notification.timestamp)}
                  </span>
                </span>
                {!notification.read && <span className="kw-unread" aria-label="未読" />}
                {isPc ? (
                  <>
                    {!notification.read && (
                      <button className="pc-notif-act" onClick={(e) => { e.stopPropagation(); onMarkAsRead(notification.id); }}>既読にする</button>
                    )}
                    <button
                      className="kw-icon-btn is-bare"
                      aria-label="削除"
                      title="削除"
                      style={{ marginRight: -10, color: 'var(--kw-sub)' }}
                      onClick={(e) => { e.stopPropagation(); onDelete(notification.id); }}
                    >
                      <Trash2 />
                    </button>
                  </>
                ) : notification.read ? (
                  <button
                    className="kw-icon-btn is-bare"
                    aria-label="削除"
                    style={{ marginRight: -10, color: 'var(--kw-sub)' }}
                    onClick={(e) => { e.stopPropagation(); onDelete(notification.id); }}
                  >
                    <Trash2 />
                  </button>
                ) : (
                  <button
                    className="kw-icon-btn is-bare"
                    aria-label="この通知の操作"
                    style={{ marginRight: -10 }}
                    onClick={(e) => { e.stopPropagation(); setMenuTarget(notification); }}
                  >
                    <MoreHorizontal />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
    </>
  );

  if (isPc) {
    return createPortal(
      <div className={`kw pc-notif${pcClosing ? ' is-closing' : ''}`}>
        <button className="pc-notif-away" aria-label="閉じる" tabIndex={-1} onClick={closePc} />
        <section className="pc-notif-panel" role="dialog" aria-label="通知">
          <header>
            <h2>通知</h2>
            {unreadCount > 0 && (
              <button className="kw-btn is-secondary is-sm" onClick={onMarkAllAsRead}><CheckCheck />すべて既読にする</button>
            )}
            <button className="kw-btn is-secondary is-sm" onClick={closePc}><X />閉じる</button>
          </header>
          <div className="pc-notif-list">
            {listBody}
          </div>
        </section>
      </div>,
      document.body
    );
  }

  return createPortal(
    <div className="kw kw-full kw-enter" style={{ position: 'fixed', top: 0, left: 0, right: 0, height: '100dvh', zIndex: 60, paddingTop: 'env(safe-area-inset-top, 0px)', overflow: 'hidden' }}>
      <header className="kw-top is-sub">
        <button className="kw-icon-btn" aria-label="戻る" onClick={onClose}><ChevronLeft /></button>
        <h1>通知</h1>
        {unreadCount > 0 ? (
          <button className="kw-icon-btn" aria-label="すべて既読にする" onClick={onMarkAllAsRead}><CheckCheck /></button>
        ) : (
          <span className="kw-top-space" />
        )}
      </header>

      <main className="kw-body" style={{ gap: 16, overflowY: 'auto', minHeight: 0, maxWidth: 672, width: '100%', margin: '0 auto', paddingBottom: 'calc(32px + env(safe-area-inset-bottom, 0px))' }}>
        {listBody}
      </main>

      {menu.render && menuItem && createPortal(
        <div className={`kw${menu.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 70, background: 'transparent', overflow: 'visible' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={menu.requestClose} />
          <div className="kw-sheet" style={{ gap: 16, maxHeight: '90%', paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <h2 className="kw-ellip" style={{ flex: 1 }}>{menuItem.title}</h2>
              <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={menu.requestClose}><X /></button>
            </div>
            <div className="kw-group" style={{ background: 'var(--kw-soft)' }}>
              {!menuItem.read && (
                <button
                  className="kw-row"
                  onClick={() => { onMarkAsRead(menuItem.id); menu.requestClose(); }}
                >
                  <Check />
                  <span className="kw-row-main"><b>既読にする</b></span>
                </button>
              )}
              <button
                className="kw-row"
                style={{ color: 'var(--kw-ng)' }}
                onClick={() => { onDelete(menuItem.id); menu.requestClose(); }}
              >
                <Trash2 />
                <span className="kw-row-main"><b>削除</b></span>
              </button>
            </div>
          </div>
        </div>, document.body)}
    </div>,
    document.body
  );
}

function formatTimestamp(timestamp: Date): string {
  const now = new Date();
  const diff = now.getTime() - timestamp.getTime();
  const minutes = Math.floor(diff / 60000);
  const hours = Math.floor(diff / 3600000);
  const days = Math.floor(diff / 86400000);

  if (minutes < 1) return 'たった今';
  if (minutes < 60) return `${minutes}分前`;
  if (hours < 24) return `${hours}時間前`;
  if (days < 7) return `${days}日前`;
  
  return timestamp.toLocaleDateString('ja-JP', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

interface NotificationBadgeProps {
  count: number;
  onClick: () => void;
}

export function NotificationBadge({ count, onClick }: NotificationBadgeProps) {
  return (
    <span className="kw" style={{ width: 'auto', background: 'transparent', overflow: 'visible', display: 'inline-flex' }}>
      <button className="kw-icon-btn" onClick={onClick} aria-label={count > 0 ? `通知 ${count}件` : '通知'}>
        <Bell />
        {count > 0 && (
          <span className="kw-badge" style={{ position: 'absolute', top: 2, right: 0 }}>
            {count > 9 ? '9+' : count}
          </span>
        )}
      </button>
    </span>
  );
}
