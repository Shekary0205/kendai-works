import React, { useState } from 'react';
import { Bell, X, MessageSquare, Calendar, Users, CheckCircle, Trash2, ClipboardList } from 'lucide-react';
import { useBackButtonClose } from '../hooks/useBackButtonClose';

export interface Notification {
  id: string;
  type: 'chat_message' | 'task_assigned' | 'task_comment' | 'message' | 'comment' | 'schedule' | 'member' | 'task' | 'survey' | 'survey_response' | 'mention';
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
  useBackButtonClose(true, onClose);

  const getIcon = (type: Notification['type']) => {
    switch (type) {
      case 'chat_message':
      case 'message':
        return <MessageSquare className="w-5 h-5 text-blue-600" />;
      case 'task_comment':
      case 'comment':
        return <MessageSquare className="w-5 h-5 text-green-600" />;
      case 'task_assigned':
      case 'task':
        return <CheckCircle className="w-5 h-5 text-indigo-600" />;
      case 'schedule':
        return <Calendar className="w-5 h-5 text-purple-600" />;
      case 'member':
        return <Users className="w-5 h-5 text-orange-600" />;
      case 'survey':
      case 'survey_response':
        return <ClipboardList className="w-5 h-5 text-red-600" />;
      default:
        return <Bell className="w-5 h-5 text-gray-600" />;
    }
  };

  const filteredNotifications = notifications.filter(n => 
    filter === 'all' || (filter === 'unread' && !n.read)
  );

  const unreadCount = notifications.filter(n => !n.read).length;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center p-4 sm:pt-20">
      <div
        className="absolute inset-0 bg-black bg-opacity-50 animate-modal-fade-in"
        onClick={onClose}
      />
      <div className="bg-white rounded-2xl shadow-2xl max-w-2xl w-full max-h-[85vh] overflow-hidden relative z-10 flex flex-col animate-modal-slide-up">
        {/* ヘッダー */}
        <div className="sticky top-0 bg-white border-b border-gray-200 px-4 sm:px-6 py-4">
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-lg">
                <Bell className="w-6 h-6 text-white" />
              </div>
              <div>
                <h3 className="text-gray-900">通知</h3>
                {unreadCount > 0 && (
                  <p className="text-gray-600 text-sm">{unreadCount}件の未読通知</p>
                )}
              </div>
            </div>
            <button
              onClick={onClose}
              className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
            >
              <X className="w-5 h-5 text-gray-600" />
            </button>
          </div>

          {/* フィルターとアクション */}
          <div className="flex items-center justify-between gap-4">
            <div className="flex gap-2">
              <button
                onClick={() => setFilter('all')}
                className={`px-4 py-2 rounded-lg transition-colors text-sm ${
                  filter === 'all'
                    ? 'bg-blue-500 text-white'
                    : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                }`}
              >
                すべて ({notifications.length})
              </button>
              <button
                onClick={() => setFilter('unread')}
                className={`px-4 py-2 rounded-lg transition-colors text-sm ${
                  filter === 'unread'
                    ? 'bg-blue-500 text-white'
                    : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                }`}
              >
                未読 ({unreadCount})
              </button>
            </div>
            {unreadCount > 0 && (
              <button
                onClick={onMarkAllAsRead}
                className="text-blue-600 hover:text-blue-700 text-sm whitespace-nowrap"
              >
                すべて既読にする
              </button>
            )}
          </div>
        </div>

        {/* 通知リスト */}
        <div className="flex-1 overflow-y-auto">
          {filteredNotifications.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 px-4">
              <div className="p-4 bg-gray-100 rounded-full mb-4">
                <Bell className="w-8 h-8 text-gray-400" />
              </div>
              <p className="text-gray-600 text-center">
                {filter === 'unread' ? '未読の通知はありません' : '通知はありません'}
              </p>
            </div>
          ) : (
            <div className="divide-y divide-gray-200">
              {filteredNotifications.map((notification) => (
                <div
                  key={notification.id}
                  className={`p-4 sm:p-6 transition-colors hover:bg-gray-50 cursor-pointer ${
                    !notification.read ? 'bg-blue-50' : ''
                  }`}
                  onClick={() => {
                    if (!notification.read) {
                      onMarkAsRead(notification.id);
                    }
                    if (onNotificationClick) {
                      onNotificationClick(notification);
                    }
                  }}
                >
                  <div className="flex gap-4">
                    {/* アイコン */}
                    <div className="flex-shrink-0 mt-1">
                      <div className={`p-2 rounded-lg ${
                        !notification.read ? 'bg-white' : 'bg-gray-100'
                      }`}>
                        {getIcon(notification.type)}
                      </div>
                    </div>

                    {/* コンテンツ */}
                    <div className="flex-1 min-w-0">
                      <div className="flex items-start justify-between gap-2 mb-1">
                        <h4 className={`text-gray-900 ${!notification.read ? '' : ''}`}>
                          {notification.title}
                        </h4>
                        {!notification.read && (
                          <div className="w-2 h-2 bg-blue-600 rounded-full flex-shrink-0 mt-2" />
                        )}
                      </div>
                      <p className="text-gray-600 text-sm mb-2 line-clamp-2">
                        {notification.description}
                      </p>
                      {notification.sender && (
                        <p className="text-gray-500 text-xs mb-2">
                          送信者: {notification.sender}
                        </p>
                      )}
                      <div className="flex items-center justify-between gap-4">
                        <p className="text-gray-500 text-xs">
                          {formatTimestamp(notification.timestamp)}
                        </p>
                        <div className="flex items-center gap-2">
                          {!notification.read && (
                            <button
                              onClick={() => onMarkAsRead(notification.id)}
                              className="text-blue-600 hover:text-blue-700 text-xs"
                            >
                              既読にする
                            </button>
                          )}
                          <button
                            onClick={() => onDelete(notification.id)}
                            className="p-1 text-gray-400 hover:text-red-600 transition-colors"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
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
    <button
      onClick={onClick}
      className="relative p-2 hover:bg-gray-100 rounded-lg transition-colors"
    >
      <Bell className="w-6 h-6 text-gray-700" />
      {count > 0 && (
        <span className="absolute -top-1 -right-1 w-5 h-5 bg-red-500 text-white text-xs rounded-full flex items-center justify-center">
          {count > 9 ? '9+' : count}
        </span>
      )}
    </button>
  );
}
