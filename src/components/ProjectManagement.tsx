import React, { useState, useEffect, useRef, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { Plus, X, ChevronDown, ChevronRight, Edit2, Trash2, CheckCircle, Clock, AlertCircle, Folder, Calendar, User, List, MapPin, Loader2, Users, ArrowLeft, Send, Pencil, History, FileText, MessageCircle, ListTodo, CheckSquare, Square, Building2, ClipboardList, Pin, Bell, ChevronLeft, MoreHorizontal, Check, SlidersHorizontal } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { ConfirmDialog } from './ConfirmDialog';
import { fetchSWR, getCached, endpoints, updateCachedData } from '../utils/dataCache';
import { useMemberFilter } from './MemberFilterBar';
import { useBackButtonClose } from '../hooks/useBackButtonClose';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { useIOSPWA } from '../hooks/useIOSPWA';
import { usePcLayout } from '../hooks/usePcLayout';
import { PcPageHead } from './PcPageHead';
import { PcMenuButton } from './PcMenuButton';
import { withFiscalYear, PastYearNote, type FiscalYearState } from './FiscalYear';

interface Assignee {
  id: string;
  name: string;
}

export interface ProjectTask {
  id: string;
  todo_id?: string;
  title: string;
  description: string;
  completed: boolean;
  assignees: Assignee[];
  due_date: string | null;
  location: string;
  created_by: string;
  createdByName?: string;
}

interface Subtask {
  id: string;
  todo_id: string;
  title: string;
  description: string | null;
  completed: boolean;
  created_at: string;
  updated_at: string;
}

export interface Project {
  id: string;
  title: string;
  description: string;
  status: 'in-progress' | 'completed';
  priority: 'low' | 'medium' | 'high';
  start_date: string | null;
  due_date: string | null;
  assignees: Assignee[];
  tasks: ProjectTask[];
  progress: number;
  created_by: string;
  createdByName?: string;
  source_organization_id?: string;
  source_organization_name?: string;
  involved_orgs?: { id: string; name: string }[];
  // 担当部門 (任意・複数可)
  department?: string | null; // 後方互換: 旧単一カラム
  departments?: string[] | null; // 複数部門
  // Google Drive 連携 (任意)
  drive_folder_id?: string | null;
  drive_folder_url?: string | null;
  drive_folder_name?: string | null;
}

// 案件の担当部門を配列で取得（後方互換: 旧単一カラム department も考慮）
function getProjectDepartments(p: { departments?: string[] | null; department?: string | null }): string[] {
  if (p.departments && p.departments.length) return p.departments;
  if (p.department) return [p.department];
  return [];
}

interface Member {
  id: string;
  name: string;
  role?: string;
  position?: string;
}

interface TaskHistory {
  id: string;
  action: 'create' | 'edit' | 'status_change';
  field?: string;
  oldValue?: string;
  newValue?: string;
  userId: string;
  userName: string;
  changedAt: string;
}

interface UnreadTaskNotification {
  notificationId: string;
  relatedId: string;
}

interface ProjectManagementProps {
  organizationName: string;
  organizationId: string;
  organizationMembers: Member[];
  currentUserId: string;
  currentUserRole: 'admin' | 'member';
  initialSelectedTaskId?: string;
  initialSelectedProjectId?: string;
  onClearSelection?: () => void;
  unreadTaskNotifications?: UnreadTaskNotification[];
  onTaskNotificationsRead?: (notificationIds: string[]) => void;
  onModalOpenChange?: (open: boolean) => void;
  /** 年度（過去の年度を見ているときは見るだけにする） */
  fiscal?: FiscalYearState | null;
  onOpenFiscalYear?: () => void;
  /** 案件の画面がいま表に出ているか。PC 版で別の機能へ移ったとき、開いていた案件の画面を重ねたままにしないために使う */
  isActive?: boolean;
  /** 通知から開く案件 (この案件の画面を出す) */
  initialOpenProjectId?: string | null;
  onInitialOpenProjectHandled?: () => void;
}


/** タスクの完了・未完了を保存したあと、取得した一覧より画面の状態を優先する時間(通信の打ち切り20秒より長く) */
const PENDING_TOGGLE_KEEP_MS = 25 * 1000;

/** 案件一覧の中の1つのタスクの完了状態を変え、その案件の進捗も計算し直す */
function setTaskCompletedIn(list: Project[], projectIdForTask: string, taskId: string, completed: boolean): Project[] {
  return list.map(project => {
    if (project.id !== projectIdForTask) return project;
    if (!project.tasks?.some(t => t.id === taskId && t.completed !== completed)) return project;
    const tasks = project.tasks.map(t => t.id === taskId ? { ...t, completed } : t);
    const done = tasks.filter(t => t.completed).length;
    return { ...project, tasks, progress: tasks.length > 0 ? Math.round((done / tasks.length) * 100) : 0 };
  });
}

export function ProjectManagement({
  organizationName,
  organizationId,
  organizationMembers,
  currentUserId,
  currentUserRole,
  initialSelectedTaskId,
  initialSelectedProjectId,
  onClearSelection,
  unreadTaskNotifications = [],
  onTaskNotificationsRead,
  onModalOpenChange,
  fiscal,
  onOpenFiscalYear,
  isActive = true,
  initialOpenProjectId,
  onInitialOpenProjectHandled,
}: ProjectManagementProps) {
  // 幅 1024px 以上では、案件を開いた画面を左メニューと上のバーの内側に収める
  const isPc = usePcLayout();
  // 過去の年度を見ているか（一覧の取得先に年度を付け、作成や編集の入口を出さない）
  const readOnlyYear = !!fiscal?.isPast;
  const projectsListUrl = withFiscalYear(endpoints.projects(organizationId), fiscal);
  // キャッシュから初期値を同期取得（ロード時間ゼロ化）
  const initialProjects = (() => {
    const c = getCached<any>(projectsListUrl);
    return c?.data?.success && c.data.projects ? c.data.projects : [];
  })();
  const [projects, setProjects] = useState<Project[]>(initialProjects);
  const [loading, setLoading] = useState(initialProjects.length === 0);
  // デフォルトで全案件のタスク一覧を開いた状態にする。
  // 折りたたんだ案件のみを collapsedProjects で記録する（= 反転管理）。
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(new Set());
  const isProjectExpanded = (id: string) => !collapsedProjects.has(id);
  const [showAddProjectModal, setShowAddProjectModal] = useState(false);
  const [showEditProjectModal, setShowEditProjectModal] = useState(false);
  const [showAddTaskModal, setShowAddTaskModal] = useState(false);
  const [showTaskDetailModal, setShowTaskDetailModal] = useState(false);
  const [selectedProject, setSelectedProject] = useState<Project | null>(null);
  const [selectedTask, setSelectedTask] = useState<ProjectTask | null>(null);
  const [filterStatus, setFilterStatus] = useState<'all' | 'my-projects' | Project['status']>('in-progress');

  // ピン留め（ユーザー・団体ごとに localStorage で保持）
  const pinStorageKey = `kw-pinned-projects:${organizationId}:${currentUserId || 'anon'}`;
  const [pinnedIds, setPinnedIds] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem(pinStorageKey);
      return raw ? new Set(JSON.parse(raw) as string[]) : new Set();
    } catch { return new Set(); }
  });
  const togglePin = (projectIdToPin: string) => {
    setPinnedIds(prev => {
      const next = new Set(prev);
      if (next.has(projectIdToPin)) next.delete(projectIdToPin);
      else next.add(projectIdToPin);
      try { localStorage.setItem(pinStorageKey, JSON.stringify(Array.from(next))); } catch {}
      return next;
    });
  };
  // 完了トグル時の一瞬の膨らみフィードバック
  const [pulsingComplete, setPulsingComplete] = useState<Set<string>>(new Set());
  const triggerCompletePulse = (id: string) => {
    setPulsingComplete(prev => { const next = new Set(prev); next.add(id); return next; });
    setTimeout(() => {
      setPulsingComplete(prev => { const next = new Set(prev); next.delete(id); return next; });
    }, 350);
  };
  // 新デザイン: 開いている案件(詳細画面)、案件の操作の窓、部門で絞り込む窓
  const [openProjectId, setOpenProjectId] = useState<string | null>(null);
  const [showProjActions, setShowProjActions] = useState(false);
  const [showDeptSheet, setShowDeptSheet] = useState(false);
  const projActionsModal = useAnimatedModal(showProjActions, () => setShowProjActions(false));
  const deptSheetModal = useAnimatedModal(showDeptSheet, () => setShowDeptSheet(false));
  // 別のタブに移ったら、案件の操作の窓は閉じる
  useEffect(() => {
    if (!isActive) setShowProjActions(false);
  }, [isActive]);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ type: 'project' | 'task'; id: string; projectId?: string; name: string } | null>(null);

  // モーダル/詳細表示中はタブバーを非表示にする (Dashboard 経由)
  useEffect(() => {
    const anyOpen = showAddProjectModal || showEditProjectModal || showAddTaskModal
      || showTaskDetailModal || !!openProjectId;
    onModalOpenChange?.(anyOpen);
  }, [
    showAddProjectModal, showEditProjectModal, showAddTaskModal,
    showTaskDetailModal, openProjectId,
    onModalOpenChange,
  ]);

  // アンマウント時もOFFを通知
  useEffect(() => {
    return () => onModalOpenChange?.(false);
  }, [onModalOpenChange]);

  // タスク詳細を閉じる共通処理（UI内の戻る・システムの戻る両方で使用）。
  // カレンダーから開いた場合は onClearSelection 経由で選択が解除され、
  // オーバーレイが閉じてカレンダーが再表示される。
  const handleCloseTaskDetail = () => {
    setShowTaskDetailModal(false);
    setSelectedTask(null);
    setSelectedProject(null);
    fetchProjects();
    onClearSelection?.();
  };

  // 戻るボタンで現在開いているモーダル/詳細を閉じる
  // 開いている要素ごとに対応する閉じ処理を呼ぶ
  useBackButtonClose(!!openProjectId, () => setOpenProjectId(null));
  useBackButtonClose(showTaskDetailModal, handleCloseTaskDetail);
  useBackButtonClose(showAddProjectModal, () => setShowAddProjectModal(false));
  useBackButtonClose(showEditProjectModal, () => setShowEditProjectModal(false));
  useBackButtonClose(showAddTaskModal, () => setShowAddTaskModal(false));

  // 部門フィルタ（部門が登録されている団体のみ表示）
  const { departments: orgDepartments, hasDepartments, deptMap } = useMemberFilter({
    organizationId, organizationName, members: organizationMembers,
  });
  const [selectedDept, setSelectedDept] = useState<string | null>(null);

  const supabase = createClient();

  // 完了・未完了を切り替えたタスク。送信中と保存後しばらく(送信前に始まった取得が届き終わるまで)は、
  // 取得した一覧(切り替え前の状態のことがある)よりこちらを優先する。
  // savedAt: 保存が終わった時刻(送信中は未設定)
  const pendingTaskCompletedRef = useRef<Map<string, { projectId: string; completed: boolean; savedAt?: number }>>(new Map());

  // プロジェクト取得（キャッシュファースト）
  const fetchProjects = async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const init = { headers: { 'Authorization': `Bearer ${session.access_token}` } };
      const apply = (result: any) => {
        if (result?.success) {
          let list: Project[] = result.projects || [];
          pendingTaskCompletedRef.current.forEach(({ projectId: pid, completed, savedAt }, tid) => {
            // 保存から時間がたてば、届いた一覧は保存後のものなので優先しなくてよい
            if (savedAt !== undefined && Date.now() - savedAt > PENDING_TOGGLE_KEEP_MS) {
              pendingTaskCompletedRef.current.delete(tid);
              return;
            }
            list = setTaskCompletedIn(list, pid, tid, completed);
          });
          setProjects(list);
          setLoading(false);
        }
      };

      await fetchSWR<any>(
        projectsListUrl,
        init,
        { onCached: apply, onFresh: apply }
      ).then(apply).catch(() => { setLoading(false); });
    } catch (error) {
      console.error('Failed to fetch projects:', error);
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchProjects();
  }, [organizationId]);

  // 更新ボタン/プルダウン更新で再取得
  useEffect(() => {
    const onRefresh = () => fetchProjects();
    window.addEventListener('appRefresh', onRefresh);
    return () => window.removeEventListener('appRefresh', onRefresh);
  }, [organizationId]);

  // 初期選択タスクがある場合は自動的に詳細画面を開く（即時表示）。
  // 一覧(projects)のロード完了は待たず、キャッシュにあれば即オープン、
  // 無ければ単体タスクを高速取得して即オープンする。
  const openedTaskRef = useRef<string | null>(null);
  const fetchingTaskRef = useRef<string | null>(null);
  useEffect(() => {
    const tid = initialSelectedTaskId;
    const pid = initialSelectedProjectId;
    if (!tid) {
      openedTaskRef.current = null;
      fetchingTaskRef.current = null;
      return;
    }
    if (openedTaskRef.current === tid) return;

    // 1) 取得済み/キャッシュ済みの projects から探して即オープン
    // 案件が分からない (通知から開いた) ときは、手元の全案件からタスクを探す
    const cachedProject = pid
      ? projects.find(p => p.id === pid)
      : projects.find(p => p.tasks?.some(t => t.id === tid));
    const cachedTask = cachedProject?.tasks.find(t => t.id === tid);
    if (cachedProject && cachedTask) {
      openedTaskRef.current = tid;
      setSelectedProject(cachedProject);
      setSelectedTask(cachedTask);
      setShowTaskDetailModal(true);
      setCollapsedProjects(prev => {
        const next = new Set(prev);
        next.delete(cachedProject.id);
        return next;
      });
      return;
    }

    // 2) 無ければ単体タスクを高速取得して即オープン（重い一覧取得を待たない）
    if (fetchingTaskRef.current === tid) return;
    fetchingTaskRef.current = tid;
    let cancelled = false;
    (async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (cancelled || !session) return;
        const res = await fetch(
          `https://${projectId}.supabase.co/functions/v1/make-server-04680042/project-task/${organizationId}/${encodeURIComponent(tid)}`,
          { headers: { Authorization: `Bearer ${session.access_token}` } }
        );
        const json = await res.json();
        // フェッチ中に選択が変わった/解除された（戻る等）場合はオーバーレイを開かない
        if (cancelled) return;
        if (res.ok && json.success && json.task && json.project && openedTaskRef.current !== tid) {
          openedTaskRef.current = tid;
          setSelectedProject(json.project as Project);
          setSelectedTask(json.task as ProjectTask);
          setShowTaskDetailModal(true);
        }
      } catch (e) {
        console.error('Failed to fetch task detail:', e);
      }
    })();
    return () => { cancelled = true; };
  }, [initialSelectedTaskId, initialSelectedProjectId, projects, organizationId]);

  // 通知から開く案件: 一覧 (端末の控え) にあればすぐ開く。届いたばかりで無ければ、取り直した一覧に出たところで開く
  useEffect(() => {
    if (!initialOpenProjectId) return;
    if (projects.some(p => p.id === initialOpenProjectId)) {
      setOpenProjectId(initialOpenProjectId);
      onInitialOpenProjectHandled?.();
      return;
    }
    // 取り直しても出てこない (消された・別の年度) ときは、15秒であきらめて一覧のままにする
    const timer = setTimeout(() => onInitialOpenProjectHandled?.(), 15000);
    return () => clearTimeout(timer);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialOpenProjectId, projects]);

  // プロジェクト作成
  const createProject = async (projectData: {
    title: string;
    description: string;
    status: string;
    priority: string;
    startDate: string;
    dueDate: string;
    assigneeIds: string[];
    departments: string[];
    sendNotification: boolean;
  }) => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return false;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/projects/${organizationId}`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(projectData),
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        await fetchProjects();
        return true;
      } else {
        alert(result.error || 'プロジェクトの作成に失敗しました');
        return false;
      }
    } catch (error) {
      console.error('Failed to create project:', error);
      alert('プロジェクトの作成に失敗しました');
      return false;
    }
  };

  // プロジェクト更新
  const updateProject = async (targetProjectId: string, projectData: {
    title: string;
    description: string;
    status: string;
    priority: string;
    startDate: string;
    dueDate: string;
    assigneeIds: string[];
    departments: string[];
    sendNotification: boolean;
  }) => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return false;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/projects/${organizationId}/${targetProjectId}`,
        {
          method: 'PUT',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(projectData),
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        await fetchProjects();
        return true;
      } else {
        alert(result.error || 'プロジェクトの更新に失敗しました');
        return false;
      }
    } catch (error) {
      console.error('Failed to update project:', error);
      alert('プロジェクトの更新に失敗しました');
      return false;
    }
  };

  // 案件完了トグル（完了 ⇔ 進行中）- 楽観的UI
  // 注意: updateProject は fetchProjects() を呼び、キャッシュ（古い状態）を一瞬再適用して
  // 画面がちらつくため、ここでは PUT を直接実行し再フェッチしない。
  const toggleProjectComplete = async (project: Project) => {
    const newStatus: Project['status'] = project.status === 'completed' ? 'in-progress' : 'completed';
    // 楽観的更新（即時反映）
    setProjects(prev => prev.map(p => p.id === project.id ? { ...p, status: newStatus } : p));
    // キャッシュも更新して、再フェッチ時のちらつきを防止
    updateCachedData<any>(projectsListUrl, (cur) => {
      if (!cur?.projects) return cur;
      return { ...cur, projects: cur.projects.map((p: Project) => p.id === project.id ? { ...p, status: newStatus } : p) };
    });
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) throw new Error('no session');
      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/projects/${organizationId}/${project.id}`,
        {
          method: 'PUT',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          // 状態のみ送る（担当者などを丸ごと上書きしないため）
          body: JSON.stringify({ status: newStatus }),
        }
      );
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.success) throw new Error(result.error || 'update failed');
    } catch (error) {
      console.error('Failed to toggle project complete:', error);
      // 失敗時はロールバック（state とキャッシュ）
      setProjects(prev => prev.map(p => p.id === project.id ? { ...p, status: project.status } : p));
      updateCachedData<any>(projectsListUrl, (cur) => {
        if (!cur?.projects) return cur;
        return { ...cur, projects: cur.projects.map((p: Project) => p.id === project.id ? { ...p, status: project.status } : p) };
      });
      alert('案件の状態更新に失敗しました');
    }
  };

  // プロジェクト削除
  const deleteProject = async (projectIdToDelete: string) => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return false;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/projects/${organizationId}/${projectIdToDelete}`,
        {
          method: 'DELETE',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        await fetchProjects();
        return true;
      } else {
        alert(result.error || 'プロジェクトの削除に失敗しました');
        return false;
      }
    } catch (error) {
      console.error('Failed to delete project:', error);
      alert('プロジェクトの削除に失敗しました');
      return false;
    }
  };

  // タスク作成
  const createTask = async (projectIdForTask: string, taskData: {
    title: string;
    description: string;
    dueDate: string;
    location: string;
    assigneeIds: string[];
    sendNotification: boolean;
  }) => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return false;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/projects/${organizationId}/${projectIdForTask}/tasks`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(taskData),
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        await fetchProjects();
        return true;
      } else {
        alert(result.error || 'タスクの作成に失敗しました');
        return false;
      }
    } catch (error) {
      console.error('Failed to create task:', error);
      alert('タスクの作成に失敗しました');
      return false;
    }
  };

  // タスク更新（完了状態のトグル）- 最適化UI
  // 完了切り替え処理中のタスクID（二重送信防止）
  const togglingTaskIdsRef = useRef<Set<string>>(new Set());
  const [togglingTaskIds, setTogglingTaskIds] = useState<Set<string>>(new Set());

  const toggleTaskComplete = async (projectIdForTask: string, taskId: string, completed: boolean) => {
    if (readOnlyYear) return false;
    // 同じタスクの切り替えが処理中なら二重送信しない
    if (togglingTaskIdsRef.current.has(taskId)) return false;
    togglingTaskIdsRef.current.add(taskId);
    setTogglingTaskIds(new Set(togglingTaskIdsRef.current));
    try {
      return await toggleTaskCompleteInner(projectIdForTask, taskId, completed);
    } finally {
      togglingTaskIdsRef.current.delete(taskId);
      setTogglingTaskIds(new Set(togglingTaskIdsRef.current));
    }
  };

  const toggleTaskCompleteInner = async (projectIdForTask: string, taskId: string, completed: boolean) => {
    // 画面とキャッシュの両方を同じ状態にそろえる。
    // キャッシュを古いままにすると、タスク詳細を閉じたときの再取得で古い状態が一瞬戻り、
    // チェックが外れて進捗バーが縮んでから、また伸びるように見える。
    const apply = (value: boolean) => {
      setProjects(prev => setTaskCompletedIn(prev, projectIdForTask, taskId, value));
      updateCachedData<any>(projectsListUrl, (cur) => {
        if (!cur?.projects) return cur;
        return { ...cur, projects: setTaskCompletedIn(cur.projects, projectIdForTask, taskId, value) };
      });
    };
    // 送信中は、そのあいだに届いた一覧(送信前の状態のもの)で上書きされないように覚えておく
    pendingTaskCompletedRef.current.set(taskId, { projectId: projectIdForTask, completed });
    apply(completed);
    const rollback = (message: string) => {
      pendingTaskCompletedRef.current.delete(taskId);
      apply(!completed);
      alert(message);
      return false;
    };

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return rollback('ログイン状態が切れています。再度ログインしてください');

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/projects/${organizationId}/${projectIdForTask}/tasks/${taskId}`,
        {
          method: 'PUT',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ completed }),
        }
      );

      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.success) {
        return rollback(result?.error || 'タスクの完了状態の更新に失敗しました。もう一度お試しください');
      }
      pendingTaskCompletedRef.current.set(taskId, { projectId: projectIdForTask, completed, savedAt: Date.now() });
      // 送信中に届いた一覧が古い状態をキャッシュに書いていても、保存できた状態に直しておく
      apply(completed);
      return true;
    } catch (error) {
      console.error('Failed to toggle task:', error);
      return rollback('タスクの完了状態の更新に失敗しました。通信状況を確認してもう一度お試しください');
    }
  };

  // タスク削除
  const deleteTask = async (projectIdForTask: string, taskId: string) => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return false;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/projects/${organizationId}/${projectIdForTask}/tasks/${taskId}`,
        {
          method: 'DELETE',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        await fetchProjects();
        return true;
      } else {
        alert(result.error || 'タスクの削除に失敗しました');
        return false;
      }
    } catch (error) {
      console.error('Failed to delete task:', error);
      alert('タスクの削除に失敗しました');
      return false;
    }
  };

  const toggleProjectExpand = (projectIdToToggle: string) => {
    const newCollapsed = new Set(collapsedProjects);
    if (newCollapsed.has(projectIdToToggle)) {
      newCollapsed.delete(projectIdToToggle); // 折りたたみ解除 = 開く
    } else {
      newCollapsed.add(projectIdToToggle); // 折りたたむ = 閉じる
    }
    setCollapsedProjects(newCollapsed);
  };

  const handleDeleteConfirm = async () => {
    if (!deleteTarget) return;

    if (deleteTarget.type === 'project') {
      await deleteProject(deleteTarget.id);
      setOpenProjectId(prev => (prev === deleteTarget.id ? null : prev));
    } else if (deleteTarget.type === 'task' && deleteTarget.projectId) {
      await deleteTask(deleteTarget.projectId, deleteTarget.id);
    }

    setShowDeleteConfirm(false);
    setDeleteTarget(null);
  };

  // 他団体の案件（接続済み団体の案件が担当者経由で表示されているもの）か。
  // 他団体の案件はサーバー側でも案件の編集・完了切り替え・削除、タスクの追加/削除ができないため、操作ボタンを出さない
  const isCrossOrgProject = (p: Project) => readOnlyYear || !!p.source_organization_id && p.source_organization_id !== organizationId;

  // 旧データ（planning/on-hold 等）は完了以外をすべて「進行中」として扱う
  const isCompleted = (status: string) => status === 'completed';

  const getStatusIcon = (status: string) => {
    return isCompleted(status)
      ? <CheckCircle className="w-4 h-4 text-green-600" />
      : <AlertCircle className="w-4 h-4 text-orange-600" />;
  };

  const getStatusText = (status: string) => {
    return isCompleted(status) ? '完了' : '進行中';
  };

  const getStatusColor = (status: string) => {
    return isCompleted(status) ? 'bg-green-100 text-green-700' : 'bg-orange-100 text-orange-700';
  };

  // 自分が所属している部門（部門が未設定の団体では空）
  const myDepartments = currentUserId ? (deptMap.get(currentUserId) || []) : [];

  // 部門ごとの所属メンバーID一覧（deptMap の逆引き）
  const deptMembers = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const [userId, depts] of deptMap.entries()) {
      for (const d of depts) {
        const arr = m.get(d) || [];
        arr.push(userId);
        m.set(d, arr);
      }
    }
    return m;
  }, [deptMap]);

  // 担当者一覧を展開表示している案件ID
  const [expandedAssigneeProjects, setExpandedAssigneeProjects] = useState<Set<string>>(new Set());
  const toggleAssigneeExpand = (id: string) => {
    setExpandedAssigneeProjects(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  // 担当者の表示ラベルを算出
  // - 団体メンバー全員が担当 → ['全員']
  // - ある部門のメンバー全員が担当 → 「○○全員」にまとめる
  // - それ以外は個人名
  const getAssigneeLabels = (project: Project): { labels: string[]; isEveryone: boolean } => {
    const assignees = project.assignees || [];
    if (assignees.length === 0) return { labels: [], isEveryone: false };
    const assigneeIdSet = new Set(assignees.map(a => a.id));

    // 団体メンバー全員が担当者か
    const orgMemberIds = organizationMembers.map(m => m.id);
    if (orgMemberIds.length > 0 && orgMemberIds.every(id => assigneeIdSet.has(id))) {
      return { labels: ['全員'], isEveryone: true };
    }

    const labels: string[] = [];
    const coveredIds = new Set<string>();
    // 部門全員のまとめ
    for (const d of orgDepartments) {
      const memberIds = deptMembers.get(d) || [];
      if (memberIds.length > 0 && memberIds.every(id => assigneeIdSet.has(id))) {
        labels.push(`${d}全員`);
        memberIds.forEach(id => coveredIds.add(id));
      }
    }
    // 部門全員に含まれない個人
    for (const a of assignees) {
      if (!coveredIds.has(a.id)) labels.push(a.name);
    }
    return { labels, isEveryone: false };
  };

  // 部門タブはデフォルトで「すべて」(selectedDept === null) を選択した状態にする。
  // （以前は自分の所属部門を優先順位づけで自動選択していたが廃止）

  // 表示優先度: 0=自分が担当者 / 1=自分の所属部門の案件 / 2=その他
  const projectSortRank = (p: Project) => {
    if (p.assignees.some(a => a.id === currentUserId)) return 0;
    if (getProjectDepartments(p).some(d => myDepartments.includes(d))) return 1;
    return 2;
  };

  const filteredProjects = projects.filter(p => {
    // ステータス絞り込み（完了 / 進行中 の2種類）
    if (filterStatus === 'my-projects') {
      if (!p.assignees.some(a => a.id === currentUserId)) return false;
    } else if (filterStatus === 'completed') {
      if (!isCompleted(p.status)) return false;
    } else if (filterStatus === 'in-progress') {
      if (isCompleted(p.status)) return false;
    }
    // 部門絞り込み
    if (selectedDept && !getProjectDepartments(p).includes(selectedDept)) return false;
    return true;
  }).sort((a, b) => {
    // ピン留めした案件を最上部に
    const ap = pinnedIds.has(a.id) ? 0 : 1;
    const bp = pinnedIds.has(b.id) ? 0 : 1;
    if (ap !== bp) return ap - bp;
    // 次に担当者・所属部門の優先度
    return projectSortRank(a) - projectSortRank(b);
  });

  const statusCounts = {
    all: projects.length,
    'my-projects': projects.filter(p => p.assignees.some(a => a.id === currentUserId)).length,
    'in-progress': projects.filter(p => !isCompleted(p.status)).length,
    completed: projects.filter(p => isCompleted(p.status)).length,
  };

  // ---- 表示用の小さな部品 ----
  const fmtDay = (s: string | null | undefined) => {
    if (!s) return '';
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
    if (!m) return s;
    const y = Number(m[1]);
    return y === new Date().getFullYear() ? `${Number(m[2])}月${Number(m[3])}日` : `${y}年${Number(m[2])}月${Number(m[3])}日`;
  };
  const unreadForProject = (p: Project) => {
    const ids = p.tasks.map(t => t.todo_id).filter(Boolean);
    return unreadTaskNotifications.filter(n => ids.includes(n.relatedId)).length;
  };
  const unreadForTask = (t: ProjectTask) =>
    t.todo_id ? unreadTaskNotifications.filter(n => n.relatedId === t.todo_id).length : 0;
  const assigneeSummary = (p: Project) => {
    if (p.assignees.length === 0) return '担当者未設定';
    const { labels } = getAssigneeLabels(p);
    return labels.length > 2 ? `${labels[0]} 他${labels.length - 1}名` : labels.join('、');
  };
  const projectPills = (p: Project, withStatus: boolean) => (
    <>
      {withStatus && <span className={`kw-pill${isCompleted(p.status) ? '' : ' is-ok'}`}>{getStatusText(p.status)}</span>}
      {getProjectDepartments(p).map(d => <span key={d} className="kw-pill is-info">{d}</span>)}
      {/* 関係する他団体（現在閲覧中の団体は除外） */}
      {(p.involved_orgs || []).filter(o => o.id !== organizationId).map(o => (
        <span key={o.id} className="kw-pill is-wait">{o.name}</span>
      ))}
      {/* involved_orgs が無い旧データ用の fallback */}
      {(!p.involved_orgs || p.involved_orgs.length === 0) && p.source_organization_name && p.source_organization_id !== organizationId && (
        <span className="kw-pill is-wait">{p.source_organization_name}</span>
      )}
    </>
  );
  const progressBar = (p: Project) => {
    const done = p.tasks.filter(t => t.completed).length;
    const total = p.tasks.length;
    const w = total > 0 ? Math.round((done / total) * 100) : (isCompleted(p.status) ? 100 : 0);
    return { done, total, bar: <div className="kw-bar" style={{ flex: 1 }}><i style={{ width: `${w}%`, transition: 'width .5s cubic-bezier(.2,.8,.2,1)', background: isCompleted(p.status) ? 'var(--kw-ok)' : undefined }} /></div> };
  };
  const openTask = (project: Project, task: ProjectTask) => {
    setSelectedTask(task);
    setSelectedProject(project);
    setShowTaskDetailModal(true);
    // タスクに紐づく通知を既読にする
    if (task.todo_id && onTaskNotificationsRead) {
      const matching = unreadTaskNotifications.filter(n => n.relatedId === task.todo_id);
      if (matching.length > 0) onTaskNotificationsRead(matching.map(n => n.notificationId));
    }
  };

  const openProject = openProjectId ? projects.find(p => p.id === openProjectId) || null : null;

  // ---- 案件の詳細（全画面） ----
  const renderProjectDetail = (project: Project) => {
    const cross = isCrossOrgProject(project);
    const { done, total, bar } = progressBar(project);
    const { labels, isEveryone } = getAssigneeLabels(project);
    const longList = !isEveryone && project.assignees.length >= 5;
    const expanded = expandedAssigneeProjects.has(project.id);
    const kv = (label: string, value: React.ReactNode) => (
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16 }}>
        <span style={{ color: 'var(--kw-sub)', flex: 'none' }}>{label}</span>
        <b style={{ fontWeight: 600, textAlign: 'right', minWidth: 0, overflowWrap: 'anywhere' }}>{value}</b>
      </div>
    );
    return createPortal((
      <div
        className={`kw kw-enter${isPc ? ' pc-proj' : ''}`}
        style={isPc
          ? { position: 'fixed', top: 72, left: 272, right: 0, bottom: 0, width: 'auto', zIndex: 20, padding: '18px 16px 0' }
          : { position: 'fixed', inset: 0, zIndex: 40, paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}
      >
        {isPc ? (
          <div className="pc-proj-head">
            <PcPageHead title="案件の詳細" backLabel="案件" onBack={() => setOpenProjectId(null)}>
              <PcMenuButton
                label="メニュー"
                className="kw-btn is-secondary"
                style={{ background: 'var(--kw-surface)' }}
                items={[
                  ...(!cross ? [{ label: isCompleted(project.status) ? '進行中に戻す' : '案件を完了にする', icon: <CheckCircle />, onSelect: () => toggleProjectComplete(project) }] : []),
                  { label: pinnedIds.has(project.id) ? 'ピン留めを解除' : 'ピン留め', icon: <Pin />, onSelect: () => togglePin(project.id) },
                  ...(!cross ? [
                    { label: '編集', icon: <Pencil />, onSelect: () => { setSelectedProject(project); setShowEditProjectModal(true); } },
                    { label: '削除', icon: <Trash2 />, danger: true, onSelect: () => { setDeleteTarget({ type: 'project', id: project.id, name: project.title }); setShowDeleteConfirm(true); } },
                  ] : []),
                ]}
              />
            </PcPageHead>
          </div>
        ) : (
        <header className="kw-top is-sub" style={{ flex: 'none', maxWidth: 672, width: '100%', margin: '0 auto' }}>
          <button className="kw-icon-btn" aria-label="戻る" onClick={() => setOpenProjectId(null)}><ChevronLeft /></button>
          <h1></h1>
          <button className="kw-icon-btn" aria-label="この案件の操作" onClick={() => setShowProjActions(true)}><MoreHorizontal /></button>
        </header>
        )}
        <main className="kw-body" style={{ gap: 20, overflowY: 'auto', overscrollBehavior: 'contain', minHeight: 0, maxWidth: isPc ? 1240 : 672, width: '100%', margin: '0 auto' }}>
          <div className="kw-card" style={{ gap: 16 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, alignItems: 'flex-start' }}>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', alignSelf: 'stretch' }}>
                {projectPills(project, true)}
                {pinnedIds.has(project.id) && (
                  <span style={{ marginLeft: 'auto', color: 'var(--kw-p)', display: 'inline-flex' }} aria-label="ピン留め中"><Pin style={{ width: 18, height: 18, fill: 'currentColor' }} /></span>
                )}
              </div>
              <h2 style={{ fontSize: 22, fontWeight: 700, lineHeight: 1.4, overflowWrap: 'anywhere' }}>{project.title}</h2>
            </div>
            {project.description && (
              <p style={{ fontSize: 15, lineHeight: 1.8, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{project.description}</p>
            )}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
                <span className="kw-sub">進捗</span>
                <span className="kw-num" style={{ fontWeight: 700 }}>{done} / {total}</span>
              </div>
              <div style={{ display: 'flex' }}>{bar}</div>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, fontSize: 15 }}>
              {(project.start_date || project.due_date) && kv('期間', `${fmtDay(project.start_date) || '未設定'} 〜 ${fmtDay(project.due_date) || '未設定'}`)}
              {kv('担当者', project.assignees.length === 0 ? '担当者未設定' : longList ? (
                <button type="button" style={{ color: 'var(--kw-p)', fontWeight: 600, textAlign: 'right' }} aria-expanded={expanded} onClick={() => toggleAssigneeExpand(project.id)}>
                  {expanded ? labels.join('、') : `${project.assignees.length}人`}
                </button>
              ) : labels.join('、'))}
            </div>
          </div>

          <section className="kw-sec">
            <div className="kw-sec-h">
              <h2>タスク一覧</h2>
              {/* 他団体の案件にはタスクを追加できない */}
              {!cross && (
                <button className="kw-btn is-text" style={{ margin: '-8px -4px -8px 0' }} onClick={() => { setSelectedProject(project); setShowAddTaskModal(true); }}>
                  <Plus />追加
                </button>
              )}
            </div>
            <div className="kw-group">
              {project.tasks.length === 0 && (
                <div className="kw-row"><span className="kw-row-main"><span>タスクはまだありません</span></span></div>
              )}
              {project.tasks.map(task => {
                const meta = [
                  task.assignees.length > 2 ? `${task.assignees[0].name} 他${task.assignees.length - 1}名` : task.assignees.map(a => a.name).join('、'),
                  fmtDay(task.due_date),
                  task.location,
                ].filter(Boolean).join(' ・ ');
                const unread = unreadForTask(task);
                return (
                  <div
                    key={task.id}
                    role="button"
                    tabIndex={0}
                    className="kw-row"
                    style={{ cursor: 'pointer' }}
                    onClick={() => openTask(project, task)}
                    onKeyDown={e => { if (e.key === 'Enter') openTask(project, task); }}
                  >
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={task.completed}
                      aria-label={task.completed ? '未完了に戻す' : '完了にする'}
                      disabled={readOnlyYear || togglingTaskIds.has(task.id)}
                      style={{ padding: 8, margin: -8, display: 'grid', placeItems: 'center' }}
                      onClick={(e) => { e.stopPropagation(); toggleTaskComplete(project.id, task.id, !task.completed); }}
                    >
                      <span className={`kw-check${task.completed ? ' is-on' : ''}`} style={{ borderRadius: '50%' }}>{task.completed && <Check />}</span>
                    </button>
                    <span className="kw-row-main">
                      <b style={task.completed ? { color: 'var(--kw-sub)', textDecoration: 'line-through', fontWeight: 500 } : undefined}>{task.title}</b>
                      {meta && <span>{meta}</span>}
                    </span>
                    {unread > 0 && <span className="kw-badge">{unread > 99 ? '99+' : unread}</span>}
                    <ChevronRight style={{ width: 18, height: 18, color: '#A3A9B5' }} />
                  </div>
                );
              })}
            </div>
          </section>
        </main>

        {/* この案件の操作(PC で左メニュー・上のバーより手前に出すため body に出す) */}
        {projActionsModal.render && createPortal(
          <div className={`kw${projActionsModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 45, background: 'transparent' }}>
            <button className="kw-scrim" aria-label="閉じる" onClick={projActionsModal.requestClose} />
            <div className="kw-sheet" style={{ gap: 8, paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
              <span className="kw-grab" />
              <div>
                {!cross && (
                  <button className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => { setShowProjActions(false); toggleProjectComplete(project); }}>
                    <span className="kw-ic"><CheckCircle /></span>
                    <span className="kw-row-main"><b>{isCompleted(project.status) ? '進行中に戻す' : '案件を完了にする'}</b></span>
                  </button>
                )}
                <button className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => { setShowProjActions(false); togglePin(project.id); }}>
                  <span className="kw-ic"><Pin /></span>
                  <span className="kw-row-main"><b>{pinnedIds.has(project.id) ? 'ピン留めを解除' : 'ピン留め'}</b></span>
                </button>
                {!cross && (
                  <>
                    <button className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => { setShowProjActions(false); setSelectedProject(project); setShowEditProjectModal(true); }}>
                      <span className="kw-ic"><Pencil /></span>
                      <span className="kw-row-main"><b>編集</b></span>
                    </button>
                    <button className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => { setShowProjActions(false); setDeleteTarget({ type: 'project', id: project.id, name: project.title }); setShowDeleteConfirm(true); }}>
                      <span className="kw-ic is-ng"><Trash2 /></span>
                      <span className="kw-row-main"><b style={{ color: 'var(--kw-ng)' }}>削除</b></span>
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>, document.body)}
      </div>
    ), document.body);
  };

  const filterChips: { key: typeof filterStatus; label: string }[] = [
    { key: 'in-progress', label: '進行中' },
    { key: 'my-projects', label: '自分の担当' },
    { key: 'completed', label: '完了' },
    { key: 'all', label: 'すべて' },
  ];

  return (
    <div className="kw" style={{ background: 'transparent', overflow: 'visible', gap: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 48 }}>
        <h1 style={{ flex: 1, fontSize: isPc ? 28 : 22, fontWeight: 700 }}>案件</h1>
        {hasDepartments && (isPc ? (
          <button className="kw-btn is-secondary" style={{ height: 48, padding: '0 20px', fontSize: 15, flex: 'none', background: selectedDept ? 'var(--kw-p-soft)' : 'var(--kw-surface)', color: selectedDept ? 'var(--kw-p)' : undefined }} onClick={() => setShowDeptSheet(true)}>
            <SlidersHorizontal />{selectedDept ?? '部門で絞り込む'}
          </button>
        ) : (
          <button className="kw-icon-btn" aria-label="部門で絞り込む" onClick={() => setShowDeptSheet(true)} style={selectedDept ? { background: 'var(--kw-p-soft)', color: 'var(--kw-p)' } : undefined}>
            <SlidersHorizontal />
          </button>
        ))}
        {!readOnlyYear && (
          <button className="kw-btn is-primary" style={{ height: 48, padding: '0 18px', fontSize: 15, flex: 'none' }} onClick={() => setShowAddProjectModal(true)}>
            <Plus />新規案件
          </button>
        )}
      </div>

      <PastYearNote fiscal={fiscal} onOpen={onOpenFiscalYear} />

      <div className="kw-chips is-white is-scroll" style={{ margin: '0 -16px', padding: '0 16px' }}>
        {filterChips.map(c => (
          <button key={c.key} className={`kw-chip${filterStatus === c.key ? ' is-on' : ''}`} aria-pressed={filterStatus === c.key} onClick={() => setFilterStatus(c.key)}>
            {c.label} <span className="kw-num">{statusCounts[c.key]}</span>
          </button>
        ))}
      </div>

      {loading ? (
        <div style={{ display: 'grid', placeItems: 'center', minHeight: 240, color: 'var(--kw-sub)' }}><Loader2 className="animate-spin" /></div>
      ) : filteredProjects.length === 0 ? (
        <div style={{ display: 'grid', placeItems: 'center', minHeight: 240, color: 'var(--kw-sub)', fontSize: 15 }}>案件がありません</div>
      ) : (
        <div className="kw-swap" key={`${filterStatus}:${selectedDept || ''}`} style={isPc ? { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(380px, 1fr))', gap: 16, alignItems: 'start' } : { display: 'flex', flexDirection: 'column', gap: 12 }}>
          {filteredProjects.map(project => {
            const { done, total, bar } = progressBar(project);
            const unread = unreadForProject(project);
            const due = fmtDay(project.due_date);
            return (
              <button key={project.id} className="kw-card kw-press" style={{ gap: 12, textAlign: 'left', width: '100%' }} onClick={() => setOpenProjectId(project.id)}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minHeight: 24 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', flex: 1, minWidth: 0 }}>
                    {filterStatus === 'all' || filterStatus === 'my-projects' ? projectPills(project, true) : projectPills(project, false)}
                  </div>
                  {unread > 0 && <span className="kw-badge">{unread > 99 ? '99+' : unread}</span>}
                  {pinnedIds.has(project.id) && (
                    <span style={{ color: 'var(--kw-p)', display: 'inline-flex', flex: 'none' }} aria-label="ピン留め中"><Pin style={{ width: 18, height: 18, fill: 'currentColor' }} /></span>
                  )}
                </div>
                <b style={{ fontSize: 17, overflowWrap: 'anywhere' }}>{project.title}</b>
                <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                  {bar}
                  <span className="kw-num" style={{ fontSize: 13, fontWeight: 600 }}>{done} / {total}</span>
                </div>
                <span className="kw-sub">{assigneeSummary(project)}{due ? ` ・ ${due}まで` : ''}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* 案件の詳細 */}
      {openProject && (!isPc || isActive) && renderProjectDetail(openProject)}

      {/* 部門で絞り込む */}
      {deptSheetModal.render && createPortal(
        <div className={`kw${deptSheetModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={deptSheetModal.requestClose} />
          <div className="kw-sheet" style={{ maxHeight: '80vh', paddingBottom: 'calc(28px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <h2>部門</h2>
            <div className="kw-scroll">
              <div className="kw-group">
                {[null, ...orgDepartments].map(d => (
                  <button key={d ?? '__all'} type="button" role="radio" aria-checked={selectedDept === d} className="kw-row" style={{ width: '100%', textAlign: 'left', minHeight: 52 }} onClick={() => { setSelectedDept(d); setShowDeptSheet(false); }}>
                    <span className="kw-row-main"><b style={{ fontWeight: 500 }}>{d ?? 'すべて'}</b></span>
                    <span className={`kw-radio${selectedDept === d ? ' is-on' : ''}`} />
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* 新規案件追加モーダル */}
      {showAddProjectModal && createPortal(
        <ProjectModal
          mode="create"
          organizationId={organizationId}
          organizationName={organizationName}
          organizationMembers={organizationMembers}
          onClose={() => setShowAddProjectModal(false)}
          onSave={async (data) => {
            const success = await createProject(data);
            if (success) {
              setShowAddProjectModal(false);
            }
          }}
        />,
        document.body
      )}

      {/* 案件編集モーダル */}
      {showEditProjectModal && selectedProject && createPortal(
        <ProjectModal
          mode="edit"
          project={selectedProject}
          organizationId={organizationId}
          organizationName={organizationName}
          organizationMembers={organizationMembers}
          onClose={() => {
            setShowEditProjectModal(false);
            setSelectedProject(null);
          }}
          onSave={async (data) => {
            const success = await updateProject(selectedProject.id, data);
            if (success) {
              setShowEditProjectModal(false);
              setSelectedProject(null);
            }
          }}
        />,
        document.body
      )}

      {/* タスク追加モーダル */}
      {showAddTaskModal && selectedProject && createPortal(
        <TaskModal
          mode="create"
          organizationId={organizationId}
          organizationName={organizationName}
          organizationMembers={organizationMembers}
          onClose={() => {
            setShowAddTaskModal(false);
            setSelectedProject(null);
          }}
          onSave={async (data) => {
            const success = await createTask(selectedProject.id, data);
            if (success) {
              setShowAddTaskModal(false);
              setSelectedProject(null);
            }
          }}
        />,
        document.body
      )}

      {/* タスク詳細全画面表示 */}
      {showTaskDetailModal && selectedTask && selectedProject && createPortal(
        <TaskDetailView
          task={selectedTask}
          project={selectedProject}
          organizationId={organizationId}
          organizationName={organizationName}
          organizationMembers={organizationMembers}
          currentUserId={currentUserId}
          currentUserRole={currentUserRole}
          onClose={handleCloseTaskDetail}
          onDelete={(taskId) => deleteTask(selectedProject.id, taskId)}
          onToggleComplete={(taskId, completed) => toggleTaskComplete(selectedProject.id, taskId, completed)}
          readOnly={readOnlyYear}
        />,
        document.body
      )}

      {/* 削除確認ダイアログ */}
      <ConfirmDialog
        isOpen={showDeleteConfirm}
        title={deleteTarget?.type === 'project' ? '案件の削除' : 'タスクの削除'}
        message={`「${deleteTarget?.name}」を削除してもよろしいですか？${deleteTarget?.type === 'project' ? '\n関連するすべてのタスクも削除されます。' : ''}`}
        confirmText="削除"
        cancelText="キャンセル"
        onConfirm={handleDeleteConfirm}
        onCancel={() => {
          setShowDeleteConfirm(false);
          setDeleteTarget(null);
        }}
      />

    </div>
  );
}

// 担当者を選ぶ欄（案件とタスクの作成・編集で共通）
function AssigneePicker({ members, selected, onChange, filterMember, FilterBar }: {
  members: Member[];
  selected: string[];
  onChange: (next: string[]) => void;
  filterMember: (m: Member) => boolean;
  FilterBar: React.ComponentType;
}) {
  const toggle = (id: string) => onChange(selected.includes(id) ? selected.filter(x => x !== id) : [...selected, id]);
  const filtered = members.filter(filterMember);
  const filteredIds = filtered.map(m => m.id);
  const isAllSelected = filteredIds.length > 0 && filteredIds.every(id => selected.includes(id));
  const row = (m: { id: string; name: string }) => {
    const on = selected.includes(m.id);
    return (
      <button key={m.id} type="button" role="checkbox" aria-checked={on} className="kw-row" style={{ width: '100%', textAlign: 'left', minHeight: 52 }} onClick={() => toggle(m.id)}>
        <span className="kw-row-main"><b style={{ fontWeight: 500 }}>{m.name}</b></span>
        <span className={`kw-check${on ? ' is-on' : ''}`}>{on && <Check />}</span>
      </button>
    );
  };
  return (
    <section className="kw-sec">
      <div className="kw-sec-h">
        <h2>担当者{selected.length > 0 ? ` ${selected.length}名` : ''}</h2>
        <button
          type="button"
          className="kw-btn is-text"
          style={{ margin: '-8px -4px -8px 0' }}
          onClick={() => onChange(isAllSelected ? selected.filter(id => !filteredIds.includes(id)) : Array.from(new Set([...selected, ...filteredIds])))}
        >
          {isAllSelected ? '全解除' : '全員選択'}
        </button>
      </div>
      <FilterBar />
      <div className="kw-group" style={{ maxHeight: 280, overflowY: 'auto' }}>
        {filtered.length === 0
          ? <div className="kw-row"><span className="kw-row-main"><span>該当するメンバーがいません</span></span></div>
          : filtered.map(row)}
      </div>
    </section>
  );
}

// 作成・編集の全画面フォームの外枠
function FormScreen({ title, onClose, onSubmit, saving, submitLabel, height, wide, children }: {
  title: string;
  onClose: () => void;
  onSubmit: (e: React.FormEvent) => void;
  saving: boolean;
  submitLabel: string;
  height?: string;
  wide?: boolean;
  children: React.ReactNode;
}) {
  return (
    <form
      onSubmit={onSubmit}
      className={`kw kw-full kw-enter${wide ? ' is-wide' : ''}`}
      style={{ position: 'fixed', inset: 0, zIndex: 50, height, paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}
    >
      <header className="kw-top is-sub" style={{ flex: 'none', maxWidth: 672, width: '100%', margin: '0 auto' }}>
        <button type="button" className="kw-icon-btn" aria-label="キャンセル" onClick={onClose}><X /></button>
        <h1>{title}</h1>
        <span className="kw-top-space" />
      </header>
      <main className="kw-body" style={{ gap: 16, overflowY: 'auto', overscrollBehavior: 'contain', minHeight: 0, maxWidth: 672, width: '100%', margin: '0 auto' }}>
        {children}
      </main>
      <div className="kw-actionbar" style={{ flex: 'none', marginTop: 0, paddingBottom: 16, maxWidth: 672, width: '100%', marginLeft: 'auto', marginRight: 'auto' }}>
        <button type="submit" className="kw-btn is-primary" disabled={saving}>
          {saving && <Loader2 className="animate-spin" />}
          {saving ? '保存中...' : submitLabel}
        </button>
      </div>
    </form>
  );
}

// プロジェクト作成・編集モーダル
interface ProjectModalProps {
  mode: 'create' | 'edit';
  project?: Project;
  organizationMembers: Member[];
  onClose: () => void;
  onSave: (data: {
    title: string;
    description: string;
    status: string;
    priority: string;
    startDate: string;
    dueDate: string;
    assigneeIds: string[];
    departments: string[];
    sendNotification: boolean;
  }) => Promise<void>;
}

function ProjectModal({ mode, project, organizationId, organizationName, organizationMembers, onClose, onSave }: ProjectModalProps & { organizationId: string; organizationName: string }) {
  const { filterMember, FilterBar, departments, hasDepartments } = useMemberFilter({ organizationId, organizationName, members: organizationMembers });
  const { viewportHeight, isMobile } = useIOSPWA();
  const [title, setTitle] = useState(project?.title || '');
  const [description, setDescription] = useState(project?.description || '');
  const [status] = useState(project?.status === 'completed' ? 'completed' : 'in-progress');
  // 優先度UIは廃止。後方互換のため既存値（無ければ medium）を保持して送信する
  const [priority] = useState(project?.priority || 'medium');
  const [startDate, setStartDate] = useState(project?.start_date || '');
  const [dueDate, setDueDate] = useState(project?.due_date || '');
  const [selectedDepartments, setSelectedDepartments] = useState<string[]>(
    getProjectDepartments(project || {})
  );
  const toggleDepartment = (d: string) => {
    setSelectedDepartments(prev => prev.includes(d) ? prev.filter(x => x !== d) : [...prev, d]);
  };
  // 担当者への通知送信ON/OFF（デフォルトON）
  const [sendNotification, setSendNotification] = useState(true);
  const [selectedAssignees, setSelectedAssignees] = useState<string[]>(
    project?.assignees.map(a => a.id) || []
  );
  const [saving, setSaving] = useState(false);

  const toggleAssignee = (memberId: string) => {
    if (selectedAssignees.includes(memberId)) {
      setSelectedAssignees(selectedAssignees.filter(id => id !== memberId));
    } else {
      setSelectedAssignees([...selectedAssignees, memberId]);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;

    setSaving(true);
    await onSave({
      title,
      description,
      status,
      priority,
      startDate,
      dueDate,
      assigneeIds: selectedAssignees,
      departments: selectedDepartments,
      sendNotification,
    });
    setSaving(false);
  };

  return (
    <FormScreen
      title={mode === 'create' ? '新規案件追加' : '案件編集'}
      wide
      onClose={onClose}
      onSubmit={handleSubmit}
      saving={saving}
      submitLabel={mode === 'create' ? '追加' : '保存'}
      height={isMobile ? `${viewportHeight}px` : undefined}
    >
      <div className="kw-cols is-even">
<div>
      <input type="text" className="kw-input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="案件名" aria-label="案件名" required />
      <textarea className="kw-input" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="説明" aria-label="説明" style={{ height: 120, padding: '16px 18px', resize: 'none', lineHeight: 1.7 }} />

      {hasDepartments && (
        <div className="kw-field">
          <div className="kw-label">担当部門</div>
          <div className="kw-chips is-white">
            {departments.map((d) => (
              <button key={d} type="button" className={`kw-chip${selectedDepartments.includes(d) ? ' is-on' : ''}`} aria-pressed={selectedDepartments.includes(d)} onClick={() => toggleDepartment(d)}>
                {d}
              </button>
            ))}
          </div>
        </div>
      )}

</div>
<div>
      <div className="kw-form">
        <div className="kw-form-row">
          <label>開始日</label>
          <input type="date" aria-label="開始日" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
        </div>
        <div className="kw-form-row">
          <label>期限</label>
          <input type="date" aria-label="期限" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
        </div>
      </div>

      <AssigneePicker
        members={organizationMembers}
        selected={selectedAssignees}
        onChange={setSelectedAssignees}
        filterMember={filterMember}
        FilterBar={FilterBar}
      />

      {mode === 'create' && (
        <div className="kw-form">
          <div className="kw-form-row">
            <label style={{ width: 'auto', flex: 1 }}>担当者に通知を送信</label>
            <button type="button" role="switch" aria-checked={sendNotification} aria-label="担当者に通知を送信" className={`kw-switch${sendNotification ? ' is-on' : ''}`} onClick={() => setSendNotification(!sendNotification)} />
          </div>
        </div>
      )}
</div>
</div>
    </FormScreen>
  );
}

// タスク作成モーダル
interface TaskModalProps {
  mode: 'create' | 'edit';
  task?: ProjectTask;
  organizationId: string;
  organizationName: string;
  organizationMembers: Member[];
  onClose: () => void;
  onSave: (data: {
    title: string;
    description: string;
    dueDate: string;
    location: string;
    assigneeIds: string[];
    sendNotification: boolean;
  }) => Promise<void>;
}

function TaskModal({ mode, task, organizationId, organizationName, organizationMembers, onClose, onSave }: TaskModalProps) {
  const { filterMember, FilterBar } = useMemberFilter({ organizationId, organizationName, members: organizationMembers });
  const { viewportHeight, isMobile } = useIOSPWA();
  const [title, setTitle] = useState(task?.title || '');
  const [description, setDescription] = useState(task?.description || '');
  const [dueDate, setDueDate] = useState(task?.due_date || '');
  const [location, setLocation] = useState(task?.location || '');
  const [selectedAssignees, setSelectedAssignees] = useState<string[]>(
    task?.assignees.map(a => a.id) || []
  );
  const [saving, setSaving] = useState(false);
  const [sendNotification, setSendNotification] = useState(true);

  const toggleAssignee = (memberId: string) => {
    if (selectedAssignees.includes(memberId)) {
      setSelectedAssignees(selectedAssignees.filter(id => id !== memberId));
    } else {
      setSelectedAssignees([...selectedAssignees, memberId]);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;

    setSaving(true);
    await onSave({
      title,
      description,
      dueDate,
      location,
      assigneeIds: selectedAssignees,
      sendNotification,
    });
    setSaving(false);
  };

  return (
    <FormScreen
      title={mode === 'create' ? 'タスク追加' : 'タスク編集'}
      onClose={onClose}
      onSubmit={handleSubmit}
      saving={saving}
      submitLabel={mode === 'create' ? '追加' : '保存'}
      height={isMobile ? `${viewportHeight}px` : undefined}
    >
      <input type="text" className="kw-input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="タスク名" aria-label="タスク名" required />
      <textarea className="kw-input" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="説明" aria-label="説明" style={{ height: 120, padding: '16px 18px', resize: 'none', lineHeight: 1.7 }} />

      <div className="kw-form">
        <div className="kw-form-row">
          <label>期限</label>
          <input type="date" aria-label="期限" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
        </div>
        <div className="kw-form-row">
          <label>場所</label>
          <input type="text" aria-label="場所" value={location} onChange={(e) => setLocation(e.target.value)} placeholder="場所を入力" />
        </div>
      </div>

      <AssigneePicker
        members={organizationMembers}
        selected={selectedAssignees}
        onChange={setSelectedAssignees}
        filterMember={filterMember}
        FilterBar={FilterBar}
      />

      {mode === 'create' && (
        <div className="kw-form">
          <div className="kw-form-row">
            <label style={{ width: 'auto', flex: 1 }}>担当者に通知を送信</label>
            <button type="button" role="switch" aria-checked={sendNotification} aria-label="担当者に通知を送信" className={`kw-switch${sendNotification ? ' is-on' : ''}`} onClick={() => setSendNotification(!sendNotification)} />
          </div>
        </div>
      )}
    </FormScreen>
  );
}

interface TaskComment {
  id: string;
  task_id: string;
  user_id: string;
  content: string;
  created_at: string;
  updated_at: string;
  userName: string;
  isOwn: boolean;
}

// タスク詳細全画面表示
interface TaskDetailViewProps {
  task: ProjectTask;
  project: Project;
  organizationId: string;
  organizationName: string;
  organizationMembers: Member[];
  currentUserId: string;
  currentUserRole: 'admin' | 'member';
  onClose: () => void;
  onDelete: (taskId: string) => Promise<boolean>;
  onToggleComplete?: (taskId: string, completed: boolean) => Promise<boolean>;
  /** 過去の年度の案件（見るだけ） */
  readOnly?: boolean;
}

function TaskDetailView({
  task,
  project,
  organizationId,
  organizationName,
  organizationMembers,
  currentUserId,
  currentUserRole,
  onClose,
  onDelete,
  onToggleComplete,
  readOnly = false
}: TaskDetailViewProps) {
  const { filterMember, FilterBar } = useMemberFilter({ organizationId, organizationName, members: organizationMembers });
  const { viewportHeight, isMobile } = useIOSPWA();
  const [currentTask, setCurrentTask] = useState<ProjectTask>(task);
  const [comments, setComments] = useState<TaskComment[]>([]);
  const [loadingComments, setLoadingComments] = useState(true);
  const [newComment, setNewComment] = useState('');
  const [sendingComment, setSendingComment] = useState(false);
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null);
  const [editingContent, setEditingContent] = useState('');
  const [showDeleteCommentConfirm, setShowDeleteCommentConfirm] = useState(false);
  const [deleteCommentTarget, setDeleteCommentTarget] = useState<TaskComment | null>(null);
  const [isEditingTask, setIsEditingTask] = useState(false);
  const [editTitle, setEditTitle] = useState(task.title);
  const [editDescription, setEditDescription] = useState(task.description || '');
  const [editDueDate, setEditDueDate] = useState(task.due_date?.split('T')[0] || '');
  const [editLocation, setEditLocation] = useState(task.location || '');
  const [editAssignees, setEditAssignees] = useState<string[]>(task.assignees.map(a => a.id));
  const [savingTask, setSavingTask] = useState(false);
  const [showCrossOrgEdit, setShowCrossOrgEdit] = useState(false);
  const [showHistoryModal, setShowHistoryModal] = useState(false);
  // 新デザイン: タスクの操作の窓、自分のコメントの操作の窓
  const [showTaskActions, setShowTaskActions] = useState(false);
  const [commentMenu, setCommentMenu] = useState<TaskComment | null>(null);
  const taskActionsModal = useAnimatedModal(showTaskActions, () => setShowTaskActions(false));
  const commentMenuModal = useAnimatedModal(!!commentMenu, () => setCommentMenu(null));
  const historyModal = useAnimatedModal(showHistoryModal, () => setShowHistoryModal(false));
  const [history, setHistory] = useState<TaskHistory[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  // タスク削除関連state
  const [showDeleteTaskConfirm, setShowDeleteTaskConfirm] = useState(false);
  const [deletingTask, setDeletingTask] = useState(false);
  // サブタスク関連state
  const [subtasks, setSubtasks] = useState<Subtask[]>([]);
  const [loadingSubtasks, setLoadingSubtasks] = useState(true);
  const [showAddSubtaskForm, setShowAddSubtaskForm] = useState(false);
  const [newSubtaskTitle, setNewSubtaskTitle] = useState('');
  const [newSubtaskDescription, setNewSubtaskDescription] = useState('');
  const [savingSubtask, setSavingSubtask] = useState(false);
  const [showDeleteSubtaskConfirm, setShowDeleteSubtaskConfirm] = useState(false);
  const [deleteSubtaskTarget, setDeleteSubtaskTarget] = useState<Subtask | null>(null);
  // 削除アニメーション中のサブタスクID（退場アニメーションのため一時的に残す）
  const [removingSubtaskIds, setRemovingSubtaskIds] = useState<Set<string>>(new Set());
  const commentsEndRef = useRef<HTMLDivElement>(null);
  const supabase = createClient();
  // 他団体の案件のタスクは、完了状態の切り替え（サブタスク含む）とコメントのみできる（サーバー側と同じルール）
  const isCrossOrgProject = readOnly || (!!project.source_organization_id && project.source_organization_id !== organizationId);

  // 編集履歴取得
  const fetchHistory = async () => {
    try {
      setLoadingHistory(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/todos/${organizationId}/${task.id}/history`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        setHistory(result.history || []);
      }
    } catch (error) {
      console.error('Failed to fetch history:', error);
    } finally {
      setLoadingHistory(false);
    }
  };

  // コメント取得
  const fetchComments = async () => {
    try {
      setLoadingComments(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/projects/${organizationId}/${project.id}/tasks/${task.id}/comments`,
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
    fetchComments();
  }, [task.id]);

  // サブタスク取得
  const fetchSubtasks = async () => {
    if (!task.todo_id) {
      setLoadingSubtasks(false);
      return;
    }
    try {
      setLoadingSubtasks(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/todos/${organizationId}/${task.todo_id}/subtasks`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        setSubtasks(result.subtasks || []);
      }
    } catch (error) {
      console.error('Failed to fetch subtasks:', error);
    } finally {
      setLoadingSubtasks(false);
    }
  };

  // サブタスク作成
  const handleCreateSubtask = async () => {
    if (!newSubtaskTitle.trim() || savingSubtask || !task.todo_id) return;

    setSavingSubtask(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/todos/${organizationId}/${task.todo_id}/subtasks`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            title: newSubtaskTitle.trim(),
            description: newSubtaskDescription.trim() || null,
          }),
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        setSubtasks([...subtasks, result.subtask]);
        setNewSubtaskTitle('');
        setNewSubtaskDescription('');
        setShowAddSubtaskForm(false);
      } else {
        alert(result.error || 'Failed to create subtask');
      }
    } catch (error) {
      console.error('Failed to create subtask:', error);
      alert('Failed to create subtask');
    } finally {
      setSavingSubtask(false);
    }
  };

  // サブタスク完了切替（optimistic UI）
  const handleToggleSubtask = async (subtask: Subtask) => {
    if (!task.todo_id || readOnly) return;
    const newCompleted = !subtask.completed;

    setSubtasks(prev => prev.map(s => s.id === subtask.id ? { ...s, completed: newCompleted } : s));

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        setSubtasks(prev => prev.map(s => s.id === subtask.id ? { ...s, completed: !newCompleted } : s));
        return;
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/todos/${organizationId}/${task.todo_id}/subtasks/${subtask.id}`,
        {
          method: 'PUT',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ completed: newCompleted }),
        }
      );

      const result = await response.json();
      if (!response.ok || !result.success) {
        setSubtasks(prev => prev.map(s => s.id === subtask.id ? { ...s, completed: !newCompleted } : s));
      }
    } catch (error) {
      setSubtasks(prev => prev.map(s => s.id === subtask.id ? { ...s, completed: !newCompleted } : s));
      console.error('Failed to toggle subtask:', error);
    }
  };

  // サブタスク削除
  const handleDeleteSubtask = async () => {
    if (!deleteSubtaskTarget || !task.todo_id) return;
    const removedId = deleteSubtaskTarget.id;

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/todos/${organizationId}/${task.todo_id}/subtasks/${removedId}`,
        {
          method: 'DELETE',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        // 退場アニメーションを表示してから実際にリストから削除
        setRemovingSubtaskIds(prev => { const next = new Set(prev); next.add(removedId); return next; });
        setTimeout(() => {
          setSubtasks(prev => prev.filter(s => s.id !== removedId));
          setRemovingSubtaskIds(prev => { const next = new Set(prev); next.delete(removedId); return next; });
        }, 220);
      } else {
        alert(result.error || 'Failed to delete subtask');
      }
    } catch (error) {
      console.error('Failed to delete subtask:', error);
      alert('Failed to delete subtask');
    } finally {
      setShowDeleteSubtaskConfirm(false);
      setDeleteSubtaskTarget(null);
    }
  };

  useEffect(() => {
    fetchSubtasks();
  }, [task.id, task.todo_id]);

  // 初期表示時と追加時に最新コメントにスクロール
  const scrollToBottom = (behavior: ScrollBehavior = 'smooth') => {
    if (commentsEndRef.current) {
      commentsEndRef.current.scrollIntoView({ behavior });
    }
  };

  // 開いた直後はタスクの内容(先頭)を見せる。自分でコメントを足したときだけ最新までスクロールする。
  const commentsLoadedOnce = useRef(false);
  const prevCommentsLength = useRef(comments.length);
  useEffect(() => {
    if (commentsLoadedOnce.current && comments.length > prevCommentsLength.current) {
      scrollToBottom('smooth');
    }
    prevCommentsLength.current = comments.length;
    if (!loadingComments) commentsLoadedOnce.current = true;
  }, [comments.length, loadingComments]);

  // コメント送信
  const handleSendComment = async () => {
    if (!newComment.trim() || sendingComment) return;

    setSendingComment(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/projects/${organizationId}/${project.id}/tasks/${task.id}/comments`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ content: newComment }),
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        setComments([...comments, result.comment]);
        setNewComment('');
      } else {
        alert(result.error || 'コメントの送信に失敗しました');
      }
    } catch (error) {
      console.error('Failed to send comment:', error);
      alert('コメントの送信に失敗しました');
    } finally {
      setSendingComment(false);
    }
  };

  // コメント編集
  const handleEditComment = async (commentId: string) => {
    if (!editingContent.trim()) return;

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/projects/${organizationId}/${project.id}/tasks/${task.id}/comments/${commentId}`,
        {
          method: 'PUT',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ content: editingContent }),
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        setComments(comments.map(c =>
          c.id === commentId ? { ...c, content: editingContent, updated_at: new Date().toISOString() } : c
        ));
        setEditingCommentId(null);
        setEditingContent('');
      } else {
        alert(result.error || 'コメントの更新に失敗しました');
      }
    } catch (error) {
      console.error('Failed to edit comment:', error);
      alert('コメントの更新に失敗しました');
    }
  };

  // コメント削除
  const handleDeleteComment = async () => {
    if (!deleteCommentTarget) return;

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/projects/${organizationId}/${project.id}/tasks/${task.id}/comments/${deleteCommentTarget.id}`,
        {
          method: 'DELETE',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        setComments(comments.filter(c => c.id !== deleteCommentTarget.id));
      } else {
        alert(result.error || 'コメントの削除に失敗しました');
      }
    } catch (error) {
      console.error('Failed to delete comment:', error);
      alert('コメントの削除に失敗しました');
    } finally {
      setShowDeleteCommentConfirm(false);
      setDeleteCommentTarget(null);
    }
  };

  // 日時フォーマット
  const formatDateTime = (dateString: string) => {
    const date = new Date(dateString);
    return date.toLocaleString('ja-JP', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  };

  // 編集モード開始
  const startEditingTask = () => {
    setEditTitle(currentTask.title);
    setEditDescription(currentTask.description || '');
    setEditDueDate(currentTask.due_date?.split('T')[0] || '');
    setEditLocation(currentTask.location || '');
    setEditAssignees(currentTask.assignees.map(a => a.id));
    setIsEditingTask(true);
  };

  // 編集キャンセル
  const cancelEditingTask = () => {
    setIsEditingTask(false);
  };

  // 担当者トグル
  const toggleAssignee = (memberId: string) => {
    if (editAssignees.includes(memberId)) {
      setEditAssignees(editAssignees.filter(id => id !== memberId));
    } else {
      setEditAssignees([...editAssignees, memberId]);
    }
  };

  // タスク更新
  const handleSaveTask = async () => {
    if (!editTitle.trim()) {
      alert('タスク名を入力してください');
      return;
    }

    setSavingTask(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/projects/${organizationId}/${project.id}/tasks/${currentTask.id}`,
        {
          method: 'PUT',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            title: editTitle.trim(),
            description: editDescription.trim(),
            dueDate: editDueDate || null,
            location: editLocation.trim(),
            assigneeIds: editAssignees,
          }),
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        // 更新後のタスク情報を反映
        const updatedAssignees = editAssignees.map(id => {
          const member = organizationMembers.find(m => m.id === id);
          return { id, name: member?.name || 'Unknown' };
        });
        setCurrentTask({
          ...currentTask,
          title: editTitle.trim(),
          description: editDescription.trim(),
          due_date: editDueDate || null,
          location: editLocation.trim(),
          assignees: updatedAssignees,
        });
        setIsEditingTask(false);
      } else {
        alert(result.error || 'タスクの更新に失敗しました');
      }
    } catch (error) {
      console.error('Failed to update task:', error);
      alert('タスクの更新に失敗しました');
    } finally {
      setSavingTask(false);
    }
  };

  const toggleComplete = async () => {
    if (readOnly) return;
    const newCompleted = !currentTask.completed;
    // 楽観的UI更新
    setCurrentTask(prev => ({ ...prev, completed: newCompleted }));
    if (onToggleComplete) {
      const ok = await onToggleComplete(currentTask.id, newCompleted);
      // 失敗時はロールバック
      if (!ok) setCurrentTask(prev => ({ ...prev, completed: !newCompleted }));
    }
  };
  const metaRow = (icon: React.ReactNode, text: React.ReactNode) => (
    <div style={{ display: 'flex', gap: 14, alignItems: 'flex-start' }}>
      <span style={{ color: '#8A909C', display: 'inline-flex', paddingTop: 1 }}>{icon}</span>
      <span style={{ fontSize: 16, fontWeight: 500, minWidth: 0, overflowWrap: 'anywhere' }}>{text}</span>
    </div>
  );
  const historyText = (item: TaskHistory) => {
    if (item.action === 'create') return 'タスクを作成しました';
    if (item.action === 'status_change') {
      return `ステータスを変更: ${item.oldValue === 'true' ? '完了' : '未完了'} → ${item.newValue === 'true' ? '完了' : '未完了'}`;
    }
    const field = item.field === 'title' ? 'タイトル' : item.field === 'description' ? '説明' : item.field === 'due_date' ? '期限'
      : item.field === 'location' ? '場所' : item.field === 'assignees' ? '担当者' : item.field === 'completed' ? '完了状態' : '';
    return `${field}を変更: ${item.oldValue || '（なし）'} → ${item.newValue || '（なし）'}`;
  };
  const wide: React.CSSProperties = { maxWidth: 672, width: '100%', marginLeft: 'auto', marginRight: 'auto' };

  return (
    <div
      className="kw kw-full is-wide kw-enter"
      style={{ position: 'fixed', inset: 0, zIndex: 50, height: isMobile ? `${viewportHeight}px` : undefined, paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}
    >
      <header className="kw-top is-sub" style={{ flex: 'none', ...wide }}>
        <button className="kw-icon-btn" aria-label="戻る" onClick={onClose}><ChevronLeft /></button>
        <h1 className="kw-ellip">{project.title}</h1>
        {!isEditingTask
          ? <button className="kw-icon-btn" aria-label="このタスクの操作" onClick={() => setShowTaskActions(true)}><MoreHorizontal /></button>
          : <span className="kw-top-space" />}
      </header>

      <main className="kw-body" style={{ gap: 20, overflowY: 'auto', overscrollBehavior: 'contain', minHeight: 0, ...wide }}>
        <div className="kw-cols">
        <div>
        {isEditingTask ? (
          /* 編集モード */
          <div className="kw-swap" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <input type="text" className="kw-input" value={editTitle} onChange={(e) => setEditTitle(e.target.value)} placeholder="タスク名" aria-label="タスク名" required />
            <textarea className="kw-input" value={editDescription} onChange={(e) => setEditDescription(e.target.value)} placeholder="説明" aria-label="説明" style={{ height: 120, padding: '16px 18px', resize: 'none', lineHeight: 1.7 }} />
            <div className="kw-form">
              <div className="kw-form-row">
                <label>期限</label>
                <input type="date" aria-label="期限" value={editDueDate} onChange={(e) => setEditDueDate(e.target.value)} />
              </div>
              <div className="kw-form-row">
                <label>場所</label>
                <input type="text" aria-label="場所" value={editLocation} onChange={(e) => setEditLocation(e.target.value)} placeholder="場所を入力" />
              </div>
            </div>
            <AssigneePicker
              members={organizationMembers}
              selected={editAssignees}
              onChange={setEditAssignees}
              filterMember={filterMember}
              FilterBar={FilterBar}
            />
            <div style={{ display: 'flex', gap: 10 }}>
              <button className="kw-btn is-secondary" onClick={cancelEditingTask} disabled={savingTask}>キャンセル</button>
              <button className="kw-btn is-primary" style={{ flex: 1 }} onClick={handleSaveTask} disabled={savingTask || !editTitle.trim()}>
                {savingTask && <Loader2 className="animate-spin" />}
                {savingTask ? '保存中...' : '保存'}
              </button>
            </div>
          </div>
        ) : (
          /* 表示モード */
          <div className="kw-card" style={{ gap: 18 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, alignItems: 'flex-start' }}>
              <span className={`kw-pill${currentTask.completed ? ' is-ok' : ''}`}>{currentTask.completed ? '完了' : '未完了'}</span>
              <h2 style={{ fontSize: 22, fontWeight: 700, lineHeight: 1.4, overflowWrap: 'anywhere' }}>{currentTask.title}</h2>
            </div>
            {currentTask.description && (
              <p style={{ fontSize: 15, lineHeight: 1.8, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{currentTask.description}</p>
            )}
            {currentTask.due_date && metaRow(<Calendar />, (() => { const m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(currentTask.due_date!); return m ? `${Number(m[1])}年${Number(m[2])}月${Number(m[3])}日` : currentTask.due_date; })())}
            {currentTask.location && metaRow(<MapPin />, currentTask.location)}
            {currentTask.assignees.length > 0 && metaRow(<User />, currentTask.assignees.map(a => a.name).join('、'))}
            {currentTask.createdByName && <span className="kw-sub">作成者: {currentTask.createdByName}</span>}
            <button className={`kw-btn is-block ${currentTask.completed ? 'is-secondary' : 'is-primary'}`} onClick={toggleComplete} disabled={readOnly}>
              {currentTask.completed ? '未完了に戻す' : '完了にする'}
            </button>
          </div>
        )}

        </div>
        <div>
        {/* サブタスク */}
        {task.todo_id && (
          <section className="kw-sec">
            <div className="kw-sec-h">
              <h2>サブタスク{subtasks.length > 0 ? ` ${subtasks.length}` : ''}</h2>
              {!showAddSubtaskForm && !isCrossOrgProject && (
                <button className="kw-btn is-text" style={{ margin: '-8px -4px -8px 0' }} onClick={() => setShowAddSubtaskForm(true)}>
                  <Plus />追加
                </button>
              )}
            </div>

            {showAddSubtaskForm && (
              <div className="kw-card kw-swap" style={{ gap: 12 }}>
                <input type="text" className="kw-input" value={newSubtaskTitle} onChange={(e) => setNewSubtaskTitle(e.target.value)} placeholder="サブタスクのタイトル" aria-label="サブタスクのタイトル" />
                <textarea className="kw-input" value={newSubtaskDescription} onChange={(e) => setNewSubtaskDescription(e.target.value)} placeholder="説明" aria-label="サブタスクの説明" style={{ height: 88, padding: '14px 18px', resize: 'none', lineHeight: 1.6 }} />
                <div style={{ display: 'flex', gap: 10 }}>
                  <button
                    className="kw-btn is-secondary is-sm"
                    onClick={() => { setShowAddSubtaskForm(false); setNewSubtaskTitle(''); setNewSubtaskDescription(''); }}
                    disabled={savingSubtask}
                  >
                    キャンセル
                  </button>
                  <button className="kw-btn is-tonal is-sm" style={{ flex: 1 }} onClick={handleCreateSubtask} disabled={savingSubtask || !newSubtaskTitle.trim()}>
                    {savingSubtask && <Loader2 className="animate-spin" />}
                    {savingSubtask ? '作成中...' : '作成'}
                  </button>
                </div>
              </div>
            )}

            <div className="kw-group">
              {loadingSubtasks ? (
                <div className="kw-row" style={{ justifyContent: 'center', color: 'var(--kw-sub)' }}><Loader2 className="animate-spin" style={{ width: 20, height: 20 }} /></div>
              ) : subtasks.length === 0 ? (
                <div className="kw-row"><span className="kw-row-main"><span>サブタスクはありません</span></span></div>
              ) : subtasks.map(subtask => (
                <div key={subtask.id} className={`kw-row ${removingSubtaskIds.has(subtask.id) ? 'animate-subtask-exit pointer-events-none' : ''}`}>
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={subtask.completed}
                    aria-label={subtask.completed ? '未完了に戻す' : '完了にする'}
                    style={{ padding: 8, margin: -8, display: 'grid', placeItems: 'center' }}
                    onClick={() => handleToggleSubtask(subtask)}
                    disabled={readOnly}
                  >
                    <span className={`kw-check${subtask.completed ? ' is-on' : ''}`} style={{ borderRadius: '50%' }}>{subtask.completed && <Check />}</span>
                  </button>
                  <span className="kw-row-main">
                    <b style={subtask.completed ? { color: 'var(--kw-sub)', textDecoration: 'line-through', fontWeight: 500 } : undefined}>{subtask.title}</b>
                    {subtask.description && <span style={{ whiteSpace: 'pre-wrap' }}>{subtask.description}</span>}
                  </span>
                  {!isCrossOrgProject && (
                    <button
                      className="kw-icon-btn is-bare"
                      aria-label="サブタスクを削除"
                      style={{ marginRight: -10, color: '#A3A9B5' }}
                      onClick={() => { setDeleteSubtaskTarget(subtask); setShowDeleteSubtaskConfirm(true); }}
                    >
                      <Trash2 style={{ width: 20, height: 20 }} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          </section>
        )}

        {/* コメント */}
        <section className="kw-sec">
          <div className="kw-sec-h"><h2>コメント{comments.length > 0 ? ` ${comments.length}` : ''}</h2></div>
          <div className="kw-card" style={{ gap: 20 }}>
            {loadingComments ? (
              <div style={{ display: 'grid', placeItems: 'center', color: 'var(--kw-sub)' }}><Loader2 className="animate-spin" style={{ width: 20, height: 20 }} /></div>
            ) : comments.length === 0 ? (
              <span className="kw-sub" style={{ fontSize: 14 }}>まだコメントがありません</span>
            ) : comments.map(comment => {
              const canEditComment = comment.isOwn && !readOnly;
              const canDeleteComment = !readOnly && (comment.isOwn || (currentUserRole === 'admin' && !isCrossOrgProject));
              return (
                <div key={comment.id} style={{ display: 'flex', gap: 12 }}>
                  <span className="kw-avatar" style={{ width: 36, height: 36, fontSize: 14 }}>{(comment.userName || 'メ').charAt(0)}</span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <b style={{ fontSize: 14 }}>{comment.userName}</b>
                      <span className="kw-sub kw-ellip" style={{ flex: 1, minWidth: 0 }}>
                        {formatDateTime(comment.created_at)}{comment.updated_at !== comment.created_at ? ' (編集済み)' : ''}
                      </span>
                      {editingCommentId !== comment.id && canEditComment && (
                        <button className="kw-icon-btn is-bare" aria-label="コメントの操作" style={{ margin: '-10px -10px -10px 0', color: '#A3A9B5' }} onClick={() => setCommentMenu(comment)}>
                          <MoreHorizontal style={{ width: 20, height: 20 }} />
                        </button>
                      )}
                      {editingCommentId !== comment.id && !canEditComment && canDeleteComment && (
                        <button
                          className="kw-icon-btn is-bare"
                          aria-label="コメントを削除"
                          style={{ margin: '-10px -10px -10px 0', color: '#A3A9B5' }}
                          onClick={() => { setDeleteCommentTarget(comment); setShowDeleteCommentConfirm(true); }}
                        >
                          <Trash2 style={{ width: 18, height: 18 }} />
                        </button>
                      )}
                    </div>
                    {editingCommentId === comment.id ? (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 6 }}>
                        <textarea className="kw-input" value={editingContent} onChange={(e) => setEditingContent(e.target.value)} aria-label="コメントを編集" style={{ height: 96, padding: '12px 16px', resize: 'none', lineHeight: 1.6 }} />
                        <div style={{ display: 'flex', gap: 8 }}>
                          <button className="kw-btn is-secondary is-sm" style={{ height: 40 }} onClick={() => { setEditingCommentId(null); setEditingContent(''); }}>キャンセル</button>
                          <button className="kw-btn is-tonal is-sm" style={{ height: 40 }} onClick={() => handleEditComment(comment.id)}>保存</button>
                        </div>
                      </div>
                    ) : (
                      <p style={{ fontSize: 15, lineHeight: 1.7, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{comment.content}</p>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          <div ref={commentsEndRef} />
        </section>
        </div>
        </div>
      </main>

      {/* コメント入力 - 画面下部に固定 */}
      {!isEditingTask && !readOnly && (
        <div style={{ flex: 'none', background: 'var(--kw-surface)' }}>
          <div className="kw-actionbar" style={{ padding: '10px 12px 12px', alignItems: 'flex-end', marginTop: 0, ...wide }}>
            <textarea
              className="kw-input"
              value={newComment}
              onChange={(e) => setNewComment(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  handleSendComment();
                }
              }}
              placeholder="コメントを入力"
              aria-label="コメントを入力"
              rows={1}
              style={{ background: 'var(--kw-soft)', height: 'auto', minHeight: 48, maxHeight: 120, borderRadius: 24, padding: '12px 18px', resize: 'none', lineHeight: 1.5 }}
            />
            <button
              className="kw-icon-btn"
              aria-label="送信"
              style={{ flex: 'none', width: 48, height: 48, background: 'var(--kw-p)', color: '#fff' }}
              onClick={handleSendComment}
              disabled={!newComment.trim() || sendingComment}
            >
              {sendingComment ? <Loader2 className="animate-spin" /> : <Send style={{ width: 20, height: 20 }} />}
            </button>
          </div>
        </div>
      )}

      {/* このタスクの操作 */}
      {taskActionsModal.render && (
        <div className={`kw${taskActionsModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 55, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={taskActionsModal.requestClose} />
          <div className="kw-sheet" style={{ gap: 8, paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <div>
              <button className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => { setShowTaskActions(false); fetchHistory(); setShowHistoryModal(true); }}>
                <span className="kw-ic"><History /></span>
                <span className="kw-row-main"><b>編集履歴</b></span>
              </button>
              {!isCrossOrgProject && (
                <>
                  <button className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => { setShowTaskActions(false); startEditingTask(); }}>
                    <span className="kw-ic"><Pencil /></span>
                    <span className="kw-row-main"><b>編集</b></span>
                  </button>
                  <button className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => { setShowTaskActions(false); setShowDeleteTaskConfirm(true); }}>
                    <span className="kw-ic is-ng"><Trash2 /></span>
                    <span className="kw-row-main"><b style={{ color: 'var(--kw-ng)' }}>削除</b></span>
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 自分のコメントの操作 */}
      {commentMenuModal.render && (
        <div className={`kw${commentMenuModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 55, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={commentMenuModal.requestClose} />
          <div className="kw-sheet" style={{ gap: 8, paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <div>
              <button className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => { if (commentMenu) { setEditingCommentId(commentMenu.id); setEditingContent(commentMenu.content); } setCommentMenu(null); }}>
                <span className="kw-ic"><Pencil /></span>
                <span className="kw-row-main"><b>編集</b></span>
              </button>
              <button className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => { if (commentMenu) { setDeleteCommentTarget(commentMenu); setShowDeleteCommentConfirm(true); } setCommentMenu(null); }}>
                <span className="kw-ic is-ng"><Trash2 /></span>
                <span className="kw-row-main"><b style={{ color: 'var(--kw-ng)' }}>削除</b></span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* コメント削除確認ダイアログ */}
      <ConfirmDialog
        isOpen={showDeleteCommentConfirm}
        title="コメントの削除"
        message="このコメントを削除してもよろしいですか？"
        confirmText="削除"
        cancelText="キャンセル"
        onConfirm={handleDeleteComment}
        onCancel={() => {
          setShowDeleteCommentConfirm(false);
          setDeleteCommentTarget(null);
        }}
      />

      {/* 編集履歴 */}
      {historyModal.render && (
        <div className={`kw${historyModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 60, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={historyModal.requestClose} />
          <div className="kw-sheet" style={{ maxHeight: '80vh', gap: 16, paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flex: 'none' }}>
              <h2>編集履歴</h2>
              <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={historyModal.requestClose}><X /></button>
            </div>
            <div className="kw-scroll">
              <div className="kw-group">
                {loadingHistory ? (
                  <div className="kw-row" style={{ justifyContent: 'center', color: 'var(--kw-sub)' }}><Loader2 className="animate-spin" style={{ width: 20, height: 20 }} /></div>
                ) : history.length === 0 ? (
                  <div className="kw-row"><span className="kw-row-main"><span>編集履歴がありません</span></span></div>
                ) : history.map(item => (
                  <div key={item.id} className="kw-row" style={{ alignItems: 'flex-start' }}>
                    <span className="kw-row-main" style={{ gap: 4 }}>
                      <b style={{ overflowWrap: 'anywhere' }}>{historyText(item)}</b>
                      <span>
                        {item.userName} ・ {new Date(item.changedAt).toLocaleString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}
                      </span>
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* タスク削除確認ダイアログ */}
      <ConfirmDialog
        isOpen={showDeleteTaskConfirm}
        title="タスクの削除"
        message={`「${currentTask.title}」を削除してもよろしいですか？この操作は取り消せません。`}
        confirmText="削除"
        cancelText="キャンセル"
        onConfirm={async () => {
          setDeletingTask(true);
          const success = await onDelete(currentTask.id);
          setDeletingTask(false);
          if (success) {
            setShowDeleteTaskConfirm(false);
            onClose();
          }
        }}
        onCancel={() => setShowDeleteTaskConfirm(false)}
      />

      {/* サブタスク削除確認ダイアログ */}
      <ConfirmDialog
        isOpen={showDeleteSubtaskConfirm}
        title="サブタスクの削除"
        message={`「${deleteSubtaskTarget?.title || ''}」を削除してもよろしいですか？この操作は取り消せません。`}
        confirmText="削除"
        cancelText="キャンセル"
        onConfirm={async () => {
          await handleDeleteSubtask();
          setShowDeleteSubtaskConfirm(false);
          setDeleteSubtaskTarget(null);
        }}
        onCancel={() => {
          setShowDeleteSubtaskConfirm(false);
          setDeleteSubtaskTarget(null);
        }}
      />
    </div>
  );
}

