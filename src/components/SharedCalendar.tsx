import React, { useState, useEffect } from 'react';
import { ChevronLeft, ChevronRight, Plus, X, Users as UsersIcon, Building2, MessageCircle, Send, Pencil, Trash2, Loader2, User, ListTodo, Folder } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';

// 日付文字列（YYYY-MM-DD）をローカルタイムゾーンのDateオブジェクトに変換
const parseDateString = (dateString: string): Date => {
  const [year, month, day] = dateString.split('-').map(Number);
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
  description: string;
  participants: Participant[];
  color: string;
  sharedWith?: string[];
  participatingOrganizations?: string;
  createdBy?: string;
  createdByName?: string;
  isShared?: boolean;
  sharedFrom?: string;
}

interface Comment {
  id: string;
  event_id: string;
  user_id: string;
  content: string;
  created_at: string;
  userName: string;
  isOwn: boolean;
}

interface Member {
  id: string;
  name: string;
}

interface SharedCalendarProps {
  organizationName: string;
  organizationId: string;
  organizationMembers: Member[];
  currentUserId: string;
}

// 団体リスト（共有先選択用）
const ORGANIZATIONS = [
  { id: 'org-001', name: '学友会執行部' },
  { id: 'org-002', name: '藤龍祭実行委員会' },
  { id: 'org-003', name: '体育祭実行委員会' },
  { id: 'org-004', name: 'KPAL' },
  { id: 'org-005', name: '部長会' },
];

// タスク期限情報の型定義
interface TaskDeadline {
  id: string;
  title: string;
  due_date: string;
  type: 'todo' | 'project_task';
  projectTitle?: string;
  completed: boolean;
}

export function SharedCalendar({ organizationName, organizationId, organizationMembers, currentUserId }: SharedCalendarProps) {
  const [currentDate, setCurrentDate] = useState(new Date());
  const [events, setEvents] = useState<Event[]>([]);
  const [sharedEvents, setSharedEvents] = useState<Event[]>([]);
  const [loading, setLoading] = useState(true);
  const [showEventModal, setShowEventModal] = useState(false);
  const [selectedDate, setSelectedDate] = useState<Date | null>(null);
  const [selectedEvent, setSelectedEvent] = useState<Event | null>(null);
  const [showTaskDeadlines, setShowTaskDeadlines] = useState(false);
  const [taskDeadlines, setTaskDeadlines] = useState<TaskDeadline[]>([]);
  const [loadingDeadlines, setLoadingDeadlines] = useState(false);
  const supabase = createClient();

  // イベント取得
  const fetchEvents = async () => {
    try {
      setLoading(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const year = currentDate.getFullYear();
      const month = currentDate.getMonth() + 1;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/events/${organizationId}?year=${year}&month=${month}`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        // APIレスポンスをEvent形式に変換
        const convertedEvents = (result.events || []).map((e: {
          id: string;
          title: string;
          event_date: string;
          start_time: string;
          end_time: string;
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
          description: e.description,
          color: e.color,
          createdBy: e.created_by,
          createdByName: e.createdByName,
          participants: e.participants || [],
          sharedWith: e.sharedWith || [],
          participatingOrganizations: e.participating_organizations || '',
        }));

        const convertedSharedEvents = (result.sharedEvents || []).map((e: {
          id: string;
          title: string;
          event_date: string;
          start_time: string;
          end_time: string;
          description: string;
          color: string;
          created_by: string;
          createdByName: string;
          participants: Participant[];
          sharedFrom: string;
          participating_organizations?: string;
        }) => ({
          id: e.id,
          title: e.title,
          date: parseDateString(e.event_date),
          startTime: e.start_time?.substring(0, 5) || '',
          endTime: e.end_time?.substring(0, 5) || '',
          description: e.description,
          color: e.color,
          createdBy: e.created_by,
          createdByName: e.createdByName,
          participants: e.participants || [],
          isShared: true,
          sharedFrom: e.sharedFrom,
          participatingOrganizations: e.participating_organizations || '',
        }));

        setEvents(convertedEvents);
        setSharedEvents(convertedSharedEvents);
      }
    } catch (error) {
      console.error('Failed to fetch events:', error);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchEvents();
  }, [currentDate, organizationId]);

  // タスク期限を取得
  const fetchTaskDeadlines = async () => {
    try {
      setLoadingDeadlines(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      // 自分のTodoリストの期限を取得
      const myTodosResponse = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/todos/${organizationId}?filter=my`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      // 割り当て済みTodoリストの期限を取得
      const assignedTodosResponse = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/todos/${organizationId}?filter=assigned`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      // プロジェクト管理のタスクを取得
      const projectsResponse = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/projects/${organizationId}`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const deadlines: TaskDeadline[] = [];
      const addedTodoIds = new Set<string>();

      // 自分のTodoリストの期限を追加
      const myTodosResult = await myTodosResponse.json();
      console.log('myTodosResult:', myTodosResult);
      if (myTodosResponse.ok && myTodosResult.success) {
        const todos = myTodosResult.todos || [];
        todos.forEach((todo: { id: string; title: string; due_date: string | null; completed: boolean }) => {
          if (todo.due_date && !addedTodoIds.has(todo.id)) {
            addedTodoIds.add(todo.id);
            // due_dateをYYYY-MM-DD形式に統一
            let dueDate = todo.due_date;
            if (dueDate.includes('T')) {
              dueDate = dueDate.split('T')[0];
            }
            console.log(`Todo ${todo.title}: due_date = ${dueDate}`);
            deadlines.push({
              id: todo.id,
              title: todo.title,
              due_date: dueDate,
              type: 'todo',
              completed: todo.completed,
            });
          }
        });
      }

      // 割り当て済みTodoリストの期限を追加（重複を避ける）
      const assignedTodosResult = await assignedTodosResponse.json();
      console.log('assignedTodosResult:', assignedTodosResult);
      if (assignedTodosResponse.ok && assignedTodosResult.success) {
        const todos = assignedTodosResult.todos || [];
        todos.forEach((todo: { id: string; title: string; due_date: string | null; completed: boolean }) => {
          if (todo.due_date && !addedTodoIds.has(todo.id)) {
            addedTodoIds.add(todo.id);
            // due_dateをYYYY-MM-DD形式に統一
            let dueDate = todo.due_date;
            if (dueDate.includes('T')) {
              dueDate = dueDate.split('T')[0];
            }
            deadlines.push({
              id: todo.id,
              title: todo.title,
              due_date: dueDate,
              type: 'todo',
              completed: todo.completed,
            });
          }
        });
      }

      // プロジェクトタスクの期限を追加
      const projectsResult = await projectsResponse.json();
      console.log('projectsResult:', projectsResult);
      if (projectsResponse.ok && projectsResult.success) {
        const projects = projectsResult.projects || [];
        projects.forEach((project: { id: string; title: string; tasks: Array<{ id: string; title: string; due_date: string | null; completed: boolean }> }) => {
          if (project.tasks) {
            project.tasks.forEach((task) => {
              if (task.due_date) {
                // due_dateをYYYY-MM-DD形式に統一
                let dueDate = task.due_date;
                if (dueDate.includes('T')) {
                  dueDate = dueDate.split('T')[0];
                }
                console.log(`Project task ${task.title}: due_date = ${dueDate}`);
                deadlines.push({
                  id: task.id,
                  title: task.title,
                  due_date: dueDate,
                  type: 'project_task',
                  projectTitle: project.title,
                  completed: task.completed,
                });
              }
            });
          }
        });
      }

      console.log('Fetched task deadlines:', deadlines);
      setTaskDeadlines(deadlines);
    } catch (error) {
      console.error('Failed to fetch task deadlines:', error);
    } finally {
      setLoadingDeadlines(false);
    }
  };

  // タスク期限表示切り替え時に取得
  useEffect(() => {
    if (showTaskDeadlines) {
      fetchTaskDeadlines();
    }
  }, [showTaskDeadlines, currentDate, organizationId]);

  // イベント作成
  const createEvent = async (eventData: {
    title: string;
    date: string;
    startTime: string;
    endTime: string;
    description: string;
    color: string;
    participantIds: string[];
    sharedOrganizationIds: string[];
  }) => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return false;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/events/${organizationId}`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(eventData),
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        await fetchEvents();
        return true;
      } else {
        alert(result.error || 'イベントの作成に失敗しました');
        return false;
      }
    } catch (error) {
      console.error('Failed to create event:', error);
      alert('イベントの作成に失敗しました');
      return false;
    }
  };

  // イベント更新
  const updateEvent = async (eventId: string, eventData: {
    title: string;
    date: string;
    startTime: string;
    endTime: string;
    description: string;
    color: string;
    participantIds: string[];
    sharedOrganizationIds: string[];
  }) => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return false;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/events/${organizationId}/${eventId}`,
        {
          method: 'PUT',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(eventData),
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        await fetchEvents();
        return true;
      } else {
        alert(result.error || 'イベントの更新に失敗しました');
        return false;
      }
    } catch (error) {
      console.error('Failed to update event:', error);
      alert('イベントの更新に失敗しました');
      return false;
    }
  };

  // イベント削除
  const deleteEvent = async (eventId: string) => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return false;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/events/${organizationId}/${eventId}`,
        {
          method: 'DELETE',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        await fetchEvents();
        return true;
      } else {
        alert(result.error || 'イベントの削除に失敗しました');
        return false;
      }
    } catch (error) {
      console.error('Failed to delete event:', error);
      alert('イベントの削除に失敗しました');
      return false;
    }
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
    const allEvents = [...events, ...sharedEvents];
    return allEvents.filter(event =>
      event.date.getFullYear() === date.getFullYear() &&
      event.date.getMonth() === date.getMonth() &&
      event.date.getDate() === date.getDate()
    );
  };

  // 指定日のタスク期限を取得
  const getDeadlinesForDate = (date: Date) => {
    if (!showTaskDeadlines) return [];
    const dateString = formatDateToString(date);
    const matched = taskDeadlines.filter(task => task.due_date === dateString);
    if (matched.length > 0) {
      console.log(`Date ${dateString}: found ${matched.length} deadlines`, matched);
    }
    return matched;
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

  const handleDateClick = (date: Date) => {
    setSelectedDate(date);
    setSelectedEvent(null);
    setShowEventModal(true);
  };

  const handleEventClick = (event: Event, e: React.MouseEvent) => {
    e.stopPropagation();
    setSelectedEvent(event);
    setSelectedDate(event.date);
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
            onClick={() => setShowTaskDeadlines(!showTaskDeadlines)}
            className={`flex items-center justify-center gap-2 px-4 py-2 rounded-lg transition-all shadow-md hover:shadow-lg text-sm sm:text-base ${
              showTaskDeadlines
                ? 'bg-gradient-to-r from-orange-500 to-amber-600 text-white hover:from-orange-600 hover:to-amber-700'
                : 'bg-white text-gray-700 border border-gray-300 hover:bg-gray-50'
            }`}
          >
            <ListTodo className="w-4 h-4" />
            タスク期限
            {loadingDeadlines && <Loader2 className="w-3 h-3 animate-spin" />}
          </button>
          <button
            onClick={() => handleDateClick(new Date())}
            className="flex items-center justify-center gap-2 px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all shadow-md hover:shadow-lg text-sm sm:text-base"
          >
            <Plus className="w-4 h-4" />
            イベント追加
          </button>
        </div>
      </div>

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
              const dayDeadlines = getDeadlinesForDate(date);
              const isCurrentMonthDay = isCurrentMonth(date);
              const isTodayDate = isToday(date);
              const totalItems = dayEvents.length + dayDeadlines.length;
              const maxVisibleItems = 3;

              return (
                <div
                  key={index}
                  onClick={() => handleDateClick(date)}
                  className={`min-h-24 sm:min-h-36 p-1 sm:p-2 border rounded-lg cursor-pointer transition-all ${
                    isCurrentMonthDay ? 'bg-white hover:bg-gray-50' : 'bg-gray-50 text-gray-400'
                  } ${isTodayDate ? 'ring-2 ring-blue-500' : 'border-gray-200'}`}
                >
                  <div className={`text-right text-xs sm:text-sm mb-0.5 sm:mb-1 ${
                    index % 7 === 0 && isCurrentMonthDay ? 'text-red-600' :
                    index % 7 === 6 && isCurrentMonthDay ? 'text-blue-600' : ''
                  }`}>
                    {date.getDate()}
                  </div>
                  <div className="space-y-0">
                    {/* イベント表示 */}
                    {dayEvents.slice(0, maxVisibleItems).map((event) => {
                      const isParticipant = event.participants.some(p => p.id === currentUserId);
                      return (
                        <div
                          key={event.id}
                          onClick={(e) => handleEventClick(event, e)}
                          className={`${event.color} text-white px-1 py-0.5 rounded leading-tight hover:opacity-80 transition-opacity flex items-center gap-0.5 ${
                            event.isShared ? 'border border-dashed border-white/50' : ''
                          }`}
                          style={{ fontSize: '8px' }}
                          title={event.isShared ? `${event.title} (${event.sharedFrom}から共有)` : event.title}
                        >
                          {isParticipant && (
                            <User className="flex-shrink-0" style={{ width: '8px', height: '8px' }} />
                          )}
                          <span className="truncate min-w-0" style={{ fontSize: '8px' }}>{event.title}</span>
                        </div>
                      );
                    })}
                    {/* タスク期限表示 */}
                    {showTaskDeadlines && dayDeadlines.slice(0, Math.max(0, maxVisibleItems - dayEvents.length)).map((task) => (
                      <div
                        key={`task-${task.id}`}
                        onClick={(e) => e.stopPropagation()}
                        className={`px-1 py-0.5 rounded leading-tight flex items-center gap-0.5 ${
                          task.completed
                            ? 'bg-gray-300 text-gray-600 line-through'
                            : task.type === 'todo'
                              ? 'bg-orange-500 text-white'
                              : 'bg-emerald-500 text-white'
                        }`}
                        style={{ fontSize: '8px' }}
                        title={task.type === 'project_task' ? `${task.projectTitle}: ${task.title}` : task.title}
                      >
                        {task.type === 'todo' ? (
                          <ListTodo className="flex-shrink-0" style={{ width: '8px', height: '8px' }} />
                        ) : (
                          <Folder className="flex-shrink-0" style={{ width: '8px', height: '8px' }} />
                        )}
                        <span className="truncate min-w-0" style={{ fontSize: '8px' }}>{task.title}</span>
                      </div>
                    ))}
                    {totalItems > maxVisibleItems && (
                      <div className="text-gray-500 text-center" style={{ fontSize: '8px' }}>
                        +{totalItems - maxVisibleItems}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

      {/* イベント作成・編集モーダル */}
      {showEventModal && (
        <EventModal
          date={selectedDate}
          event={selectedEvent}
          organizationId={organizationId}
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
        />
      )}
    </div>
  );
}

interface EventModalProps {
  date: Date | null;
  event: Event | null;
  organizationId: string;
  organizationMembers: Member[];
  currentUserId: string;
  onClose: () => void;
  onSave: (eventData: {
    title: string;
    date: string;
    startTime: string;
    endTime: string;
    description: string;
    color: string;
    participantIds: string[];
    sharedOrganizationIds: string[];
  }) => Promise<void>;
  onDelete: (eventId: string) => Promise<void>;
}

function EventModal({ date, event, organizationId, organizationMembers, currentUserId, onClose, onSave, onDelete }: EventModalProps) {
  const [title, setTitle] = useState(event?.title || '');
  const [eventDate, setEventDate] = useState(event?.date || date || new Date());
  const [startTime, setStartTime] = useState(event?.startTime || '09:00');
  const [endTime, setEndTime] = useState(event?.endTime || '10:00');
  const [description, setDescription] = useState(event?.description || '');
  const [selectedParticipants, setSelectedParticipants] = useState<string[]>(
    event?.participants?.map(p => p.id) || []
  );
  const [color, setColor] = useState(event?.color || 'bg-blue-500');
  const [sharedWith, setSharedWith] = useState<string[]>(event?.sharedWith || []);
  const [participatingOrganizations, setParticipatingOrganizations] = useState(event?.participatingOrganizations || '');
  const [saving, setSaving] = useState(false);

  // コメント関連
  const [comments, setComments] = useState<Comment[]>([]);
  const [newComment, setNewComment] = useState('');
  const [loadingComments, setLoadingComments] = useState(false);
  const [sendingComment, setSendingComment] = useState(false);
  const supabase = createClient();

  // 他の団体リスト（自分の団体を除く）
  const availableOrganizations = ORGANIZATIONS.filter(org => org.id !== organizationId);

  const colorOptions = [
    { value: 'bg-blue-500', label: '青' },
    { value: 'bg-purple-500', label: '紫' },
    { value: 'bg-green-500', label: '緑' },
    { value: 'bg-red-500', label: '赤' },
    { value: 'bg-yellow-500', label: '黄' },
    { value: 'bg-pink-500', label: 'ピンク' },
  ];

  // コメント取得
  const fetchComments = async () => {
    if (!event) return;
    try {
      setLoadingComments(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/events/${organizationId}/${event.id}/comments`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        setComments(result.comments || []);
      }
    } catch (error) {
      console.error('Failed to fetch comments:', error);
    } finally {
      setLoadingComments(false);
    }
  };

  useEffect(() => {
    if (event) {
      fetchComments();
    }
  }, [event?.id]);

  // コメント追加
  const addComment = async () => {
    if (!event || !newComment.trim()) return;
    try {
      setSendingComment(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/events/${organizationId}/${event.id}/comments`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ content: newComment.trim() }),
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        setComments([...comments, result.comment]);
        setNewComment('');
      }
    } catch (error) {
      console.error('Failed to add comment:', error);
    } finally {
      setSendingComment(false);
    }
  };

  // コメント削除
  const deleteComment = async (commentId: string) => {
    if (!event || !window.confirm('このコメントを削除しますか？')) return;
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/events/${organizationId}/${event.id}/comments/${commentId}`,
        {
          method: 'DELETE',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      if (response.ok) {
        setComments(comments.filter(c => c.id !== commentId));
      }
    } catch (error) {
      console.error('Failed to delete comment:', error);
    }
  };

  const toggleParticipant = (memberId: string) => {
    if (selectedParticipants.includes(memberId)) {
      setSelectedParticipants(selectedParticipants.filter(p => p !== memberId));
    } else {
      setSelectedParticipants([...selectedParticipants, memberId]);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;

    setSaving(true);
    await onSave({
      title,
      date: formatDateToString(eventDate),
      startTime,
      endTime,
      description,
      color,
      participantIds: selectedParticipants,
      sharedOrganizationIds: sharedWith,
      participatingOrganizations,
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

  const canEdit = !event?.isShared && (!event || event.createdBy === currentUserId);

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4">
      <div className="absolute inset-0 bg-black opacity-50" onClick={onClose}></div>
      <div className="bg-white rounded-t-2xl sm:rounded-2xl shadow-2xl w-full sm:max-w-2xl max-h-[90vh] overflow-y-auto relative z-10">
        <div className="sticky top-0 bg-white border-b border-gray-200 px-4 sm:px-6 py-3 sm:py-4 flex items-center justify-between rounded-t-2xl">
          <div>
            <h3 className="text-gray-900 text-sm sm:text-base font-medium">{event ? (event.isShared ? 'イベント詳細' : 'イベント編集') : '新規イベント作成'}</h3>
            {event?.isShared && (
              <p className="text-xs sm:text-sm text-gray-500">{event.sharedFrom}から共有</p>
            )}
          </div>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-700 p-1">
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
              disabled={!canEdit}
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
              disabled={!canEdit}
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
                disabled={!canEdit}
              />
            </div>
            <div>
              <label className="block text-gray-700 text-sm sm:text-base mb-1 sm:mb-2">終了時刻</label>
              <input
                type="time"
                value={endTime}
                onChange={(e) => setEndTime(e.target.value)}
                className="w-full px-1 sm:px-2 py-1.5 text-sm text-center border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                required
                disabled={!canEdit}
              />
            </div>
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
              disabled={!canEdit}
            />
          </div>

          {/* カラー選択 */}
          {canEdit && (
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
          )}

          {/* 参加者選択 */}
          <div>
            <label className="block text-gray-700 text-sm sm:text-base mb-1 sm:mb-2 flex items-center gap-2">
              <UsersIcon className="w-4 h-4" />
              参加者{canEdit ? '選択' : ''}
            </label>
            <div className="w-[90%] border border-gray-300 rounded-lg p-3 sm:p-4 max-h-36 sm:max-h-48 overflow-y-auto">
              {organizationMembers.map((member) => (
                <label key={member.id} className={`flex items-center py-1.5 sm:py-2 hover:bg-gray-50 rounded px-2 ${canEdit ? 'cursor-pointer' : ''}`}>
                  <input
                    type="checkbox"
                    checked={selectedParticipants.includes(member.id)}
                    onChange={() => toggleParticipant(member.id)}
                    className="w-4 h-4 text-blue-600 rounded focus:ring-2 focus:ring-blue-500"
                    disabled={!canEdit}
                  />
                  <span className="ml-3 text-gray-700 text-sm sm:text-base">{member.name}</span>
                </label>
              ))}
            </div>
            {selectedParticipants.length > 0 && (
              <div className="mt-1.5 sm:mt-2 text-gray-600 text-sm">
                選択中: {selectedParticipants.length}名
              </div>
            )}
          </div>

          {/* 参加団体 */}
          <div>
            <label className="block text-gray-700 text-sm sm:text-base mb-1 sm:mb-2 flex items-center gap-2">
              <Building2 className="w-4 h-4" />
              参加団体
            </label>
            {canEdit ? (
              <>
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
              </>
            ) : (
              <p className="w-full text-gray-600 text-sm sm:text-base px-3 sm:px-4 py-2 bg-gray-50 rounded-lg">
                {participatingOrganizations || '（未設定）'}
              </p>
            )}
          </div>

          {/* コメントセクション（既存イベントの場合のみ） */}
          {event && (
            <div className="border-t pt-3 sm:pt-4">
              <label className="block text-gray-700 text-sm sm:text-base mb-1.5 sm:mb-2 flex items-center gap-2">
                <MessageCircle className="w-4 h-4" />
                コメント ({comments.length})
              </label>

              {/* コメント一覧 */}
              <div className="border border-gray-300 rounded-lg p-3 sm:p-4 max-h-36 sm:max-h-48 overflow-y-auto mb-2 sm:mb-3 space-y-2 sm:space-y-3">
                {loadingComments ? (
                  <div className="flex justify-center py-4">
                    <Loader2 className="w-5 h-5 animate-spin text-gray-400" />
                  </div>
                ) : comments.length === 0 ? (
                  <p className="text-gray-500 text-center py-4 text-sm">コメントはありません</p>
                ) : (
                  comments.map((comment) => (
                    <div key={comment.id} className="flex gap-2 sm:gap-3">
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-medium text-gray-900 text-sm">{comment.userName}</span>
                          <span className="text-[10px] sm:text-xs text-gray-500">
                            {new Date(comment.created_at).toLocaleString('ja-JP')}
                          </span>
                        </div>
                        <p className="text-gray-700 mt-0.5 sm:mt-1 text-sm break-words">{comment.content}</p>
                      </div>
                      {comment.isOwn && (
                        <button
                          type="button"
                          onClick={() => deleteComment(comment.id)}
                          className="text-gray-400 hover:text-red-500 transition-colors flex-shrink-0"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  ))
                )}
              </div>

              {/* コメント入力 */}
              <div className="flex gap-2">
                <input
                  type="text"
                  value={newComment}
                  onChange={(e) => setNewComment(e.target.value)}
                  placeholder="コメントを入力..."
                  className="flex-1 px-3 sm:px-4 py-2 text-sm sm:text-base border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      addComment();
                    }
                  }}
                />
                <button
                  type="button"
                  onClick={addComment}
                  disabled={!newComment.trim() || sendingComment}
                  className="px-3 sm:px-4 py-2 bg-blue-500 text-white rounded-lg hover:bg-blue-600 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                >
                  {sendingComment ? (
                    <Loader2 className="w-4 h-4 sm:w-5 sm:h-5 animate-spin" />
                  ) : (
                    <Send className="w-4 h-4 sm:w-5 sm:h-5" />
                  )}
                </button>
              </div>
            </div>
          )}

          {/* ボタン */}
          <div className="flex gap-2 sm:gap-3 pt-3 sm:pt-4">
            {event && canEdit && (
              <button
                type="button"
                onClick={handleDelete}
                disabled={saving}
                className="px-4 sm:px-6 py-2 text-sm sm:text-base border border-red-500 text-red-600 rounded-lg hover:bg-red-50 transition-colors disabled:opacity-50"
              >
                削除
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="flex-1 px-4 sm:px-6 py-2 text-sm sm:text-base border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors"
            >
              {event?.isShared ? '閉じる' : 'キャンセル'}
            </button>
            {canEdit && (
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
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
