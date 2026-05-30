import React, { useState, useEffect, useRef, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { Plus, X, ChevronDown, ChevronRight, Edit2, Trash2, CheckCircle, Clock, AlertCircle, Folder, Calendar, User, List, MapPin, Loader2, Users, ArrowLeft, Send, StickyNote, Pencil, History, FileText, MessageCircle, ListTodo, CheckSquare, Square, Building2, Share2, ClipboardList, Pin, Bell } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { ConfirmDialog } from './ConfirmDialog';
import { fetchSWR, getCached, endpoints, updateCachedData } from '../utils/dataCache';
import { useMemberFilter } from './MemberFilterBar';
import { useBackButtonClose } from '../hooks/useBackButtonClose';
import { useIOSPWA } from '../hooks/useIOSPWA';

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

interface ProjectNote {
  id: string;
  project_id: string;
  user_id: string;
  content: string;
  created_at: string;
  updated_at: string;
  userName: string;
  isOwn: boolean;
}

interface UnreadTaskNotification {
  notificationId: string;
  relatedId: string;
}

interface CrossOrgMemberGroup {
  organizationName: string;
  members: Member[];
}

interface ProjectManagementProps {
  organizationName: string;
  organizationId: string;
  organizationMembers: Member[];
  crossOrgMemberGroups?: CrossOrgMemberGroup[];
  currentUserId: string;
  currentUserRole: 'admin' | 'member';
  initialSelectedTaskId?: string;
  initialSelectedProjectId?: string;
  onClearSelection?: () => void;
  unreadTaskNotifications?: UnreadTaskNotification[];
  onTaskNotificationsRead?: (notificationIds: string[]) => void;
  onModalOpenChange?: (open: boolean) => void;
}

export function ProjectManagement({
  organizationName,
  organizationId,
  organizationMembers,
  crossOrgMemberGroups = [],
  currentUserId,
  currentUserRole,
  initialSelectedTaskId,
  initialSelectedProjectId,
  onClearSelection,
  unreadTaskNotifications = [],
  onTaskNotificationsRead,
  onModalOpenChange
}: ProjectManagementProps) {
  // キャッシュから初期値を同期取得（ロード時間ゼロ化）
  const initialProjects = (() => {
    const c = getCached<any>(endpoints.projects(organizationId));
    return c?.data?.success && c.data.projects ? c.data.projects : [];
  })();
  const [projects, setProjects] = useState<Project[]>(initialProjects);
  const [loading, setLoading] = useState(initialProjects.length === 0);
  // キーボード表示時にビューポート高さへ追従させる（入力欄がキーボード上に残る）
  const { viewportHeight, isMobile } = useIOSPWA();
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
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ type: 'project' | 'task'; id: string; projectId?: string; name: string } | null>(null);

  // 案件ノート関連ステート
  const [showProjectNotesModal, setShowProjectNotesModal] = useState(false);
  const [notesProject, setNotesProject] = useState<Project | null>(null);
  const [projectNotes, setProjectNotes] = useState<ProjectNote[]>([]);
  const [loadingProjectNotes, setLoadingProjectNotes] = useState(false);
  const [newProjectNote, setNewProjectNote] = useState('');
  const [sendingProjectNote, setSendingProjectNote] = useState(false);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [editingNoteContent, setEditingNoteContent] = useState('');

  // タスクをチャットに共有するステート
  interface ShareMemberEntry { id: string; name: string; profileImageUrl?: string; organizationName?: string; organizationId?: string }
  interface ShareGroupEntry { id: string; name: string; memberCount: number }
  const [showTaskShareModal, setShowTaskShareModal] = useState(false);
  const [sharingTask, setSharingTask] = useState<ProjectTask | null>(null);

  // モーダル/詳細表示中はタブバーを非表示にする (Dashboard 経由)
  useEffect(() => {
    const anyOpen = showAddProjectModal || showEditProjectModal || showAddTaskModal
      || showTaskDetailModal || showProjectNotesModal || showTaskShareModal;
    onModalOpenChange?.(anyOpen);
  }, [
    showAddProjectModal, showEditProjectModal, showAddTaskModal,
    showTaskDetailModal, showProjectNotesModal, showTaskShareModal,
    onModalOpenChange,
  ]);

  // アンマウント時もOFFを通知
  useEffect(() => {
    return () => onModalOpenChange?.(false);
  }, [onModalOpenChange]);

  // 戻るボタンで現在開いているモーダル/詳細を閉じる
  // 開いている要素ごとに対応する setShow~(false) を呼ぶ
  useBackButtonClose(showProjectNotesModal, () => setShowProjectNotesModal(false));
  useBackButtonClose(showTaskDetailModal, () => setShowTaskDetailModal(false));
  useBackButtonClose(showTaskShareModal, () => setShowTaskShareModal(false));
  useBackButtonClose(showAddProjectModal, () => setShowAddProjectModal(false));
  useBackButtonClose(showEditProjectModal, () => setShowEditProjectModal(false));
  useBackButtonClose(showAddTaskModal, () => setShowAddTaskModal(false));

  const [sharingTaskProject, setSharingTaskProject] = useState<Project | null>(null);
  const [shareTab, setShareTab] = useState<'members' | 'groups'>('members');
  const [shareTargetMembers, setShareTargetMembers] = useState<ShareMemberEntry[]>([]);
  const [shareTargetGroups, setShareTargetGroups] = useState<ShareGroupEntry[]>([]);
  const [shareLoading, setShareLoading] = useState(false);
  const [shareSending, setShareSending] = useState(false);

  // 部門フィルタ（部門が登録されている団体のみ表示）
  const { departments: orgDepartments, hasDepartments, deptMap } = useMemberFilter({
    organizationId, organizationName, members: organizationMembers,
  });
  const [selectedDept, setSelectedDept] = useState<string | null>(null);

  const supabase = createClient();

  // プロジェクト取得（キャッシュファースト）
  const fetchProjects = async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const init = { headers: { 'Authorization': `Bearer ${session.access_token}` } };
      const apply = (result: any) => {
        if (result?.success) {
          setProjects(result.projects || []);
          setLoading(false);
        }
      };

      await fetchSWR<any>(
        endpoints.projects(organizationId),
        init,
        { onCached: apply, onFresh: apply }
      ).then(apply).catch(() => { setLoading(false); });
    } catch (error) {
      console.error('Failed to fetch projects:', error);
      setLoading(false);
    }
  };

  // タスク共有モーダルを開く
  const openTaskShareModal = async (task: ProjectTask, project: Project) => {
    setSharingTask(task);
    setSharingTaskProject(project);
    setShowTaskShareModal(true);
    setShareTab('members');
    setShareLoading(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      // メンバー一覧（自団体）
      const membersResponse = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/members`,
        { headers: { 'Authorization': `Bearer ${session.access_token}` } }
      );
      const membersResult = await membersResponse.json();
      const allMembers: ShareMemberEntry[] = [];
      if (membersResponse.ok && membersResult.members) {
        for (const m of membersResult.members) {
          if (m.id !== currentUserId) {
            allMembers.push({ id: m.id, name: m.name, profileImageUrl: m.profileImageUrl });
          }
        }
      }
      // 他団体メンバーも追加
      for (const group of crossOrgMemberGroups) {
        for (const m of group.members) {
          allMembers.push({ id: m.id, name: m.name, organizationName: group.organizationName });
        }
      }
      setShareTargetMembers(allMembers);

      // グループ一覧
      const groupsResponse = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/groups`,
        { headers: { 'Authorization': `Bearer ${session.access_token}` } }
      );
      const groupsResult = await groupsResponse.json();
      if (groupsResponse.ok && groupsResult.success) {
        setShareTargetGroups(groupsResult.groups || []);
      }
    } catch (e) {
      console.error('Failed to fetch share targets:', e);
    } finally {
      setShareLoading(false);
    }
  };

  // タスクをチャットに共有
  const handleShareTaskToChat = async (targetType: 'member' | 'group', targetId: string, targetName: string) => {
    if (!sharingTask || !sharingTaskProject || shareSending) return;
    setShareSending(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const taskPayload = JSON.stringify({
        taskId: sharingTask.id,
        todoId: sharingTask.todo_id || null,
        taskTitle: sharingTask.title,
        projectId: sharingTaskProject.id,
        projectTitle: sharingTaskProject.title,
        assigneeNames: sharingTask.assignees.map(a => a.name),
        dueDate: sharingTask.due_date || null,
      });

      let url: string;
      if (targetType === 'group') {
        url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/groups/${targetId}/messages`;
      } else {
        // 他団体メンバーか判定
        const member = shareTargetMembers.find(m => m.id === targetId);
        if (member?.organizationName) {
          // クロスオーグチャットとして送信
          url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/cross-org-chats/${organizationId}/${targetId}/messages`;
        } else {
          url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/${targetId}/messages`;
        }
      }

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${session.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ type: 'task_share', content: taskPayload }),
      });

      const result = await response.json();
      if (response.ok && (result.success || result.message)) {
        alert(`${targetName}にタスクを共有しました`);
        setShowTaskShareModal(false);
        setSharingTask(null);
        setSharingTaskProject(null);
      } else {
        alert(result.error || '共有に失敗しました');
      }
    } catch (e) {
      console.error('Failed to share task:', e);
      alert('共有に失敗しました');
    } finally {
      setShareSending(false);
    }
  };

  useEffect(() => {
    fetchProjects();
  }, [organizationId]);

  // 初期選択タスクがある場合は自動的に詳細画面を開く
  useEffect(() => {
    if (initialSelectedTaskId && initialSelectedProjectId && !loading) {
      const project = projects.find(p => p.id === initialSelectedProjectId);
      if (project) {
        const task = project.tasks.find(t => t.id === initialSelectedTaskId);
        if (task) {
          setSelectedProject(project);
          setSelectedTask(task);
          setShowTaskDetailModal(true);
          // プロジェクトを展開（折りたたみ解除）
          setCollapsedProjects(prev => {
            const next = new Set(prev);
            next.delete(project.id);
            return next;
          });
        }
      }
    }
  }, [initialSelectedTaskId, initialSelectedProjectId, loading, projects]);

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
    updateCachedData<any>(endpoints.projects(organizationId), (cur) => {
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
          body: JSON.stringify({
            title: project.title,
            description: project.description,
            status: newStatus,
            priority: project.priority,
            startDate: project.start_date || '',
            dueDate: project.due_date || '',
            assigneeIds: project.assignees.map(a => a.id),
            departments: getProjectDepartments(project),
          }),
        }
      );
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.success) throw new Error(result.error || 'update failed');
    } catch (error) {
      console.error('Failed to toggle project complete:', error);
      // 失敗時はロールバック（state とキャッシュ）
      setProjects(prev => prev.map(p => p.id === project.id ? { ...p, status: project.status } : p));
      updateCachedData<any>(endpoints.projects(organizationId), (cur) => {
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
  const toggleTaskComplete = async (projectIdForTask: string, taskId: string, completed: boolean) => {
    // 即座にローカルステートを更新（最適化UI）
    setProjects(prevProjects => prevProjects.map(project => {
      if (project.id !== projectIdForTask) return project;

      const updatedTasks = project.tasks.map(task =>
        task.id === taskId ? { ...task, completed } : task
      );

      // 進捗を再計算
      const completedCount = updatedTasks.filter(t => t.completed).length;
      const progress = updatedTasks.length > 0
        ? Math.round((completedCount / updatedTasks.length) * 100)
        : 0;

      return { ...project, tasks: updatedTasks, progress };
    }));

    // バックグラウンドでAPIを呼び出し
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        // セッションがない場合はロールバック
        setProjects(prevProjects => prevProjects.map(project => {
          if (project.id !== projectIdForTask) return project;
          const updatedTasks = project.tasks.map(task =>
            task.id === taskId ? { ...task, completed: !completed } : task
          );
          const completedCount = updatedTasks.filter(t => t.completed).length;
          const progress = updatedTasks.length > 0
            ? Math.round((completedCount / updatedTasks.length) * 100)
            : 0;
          return { ...project, tasks: updatedTasks, progress };
        }));
        return false;
      }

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

      const result = await response.json();
      if (!response.ok || !result.success) {
        // APIエラー時はロールバック
        setProjects(prevProjects => prevProjects.map(project => {
          if (project.id !== projectIdForTask) return project;
          const updatedTasks = project.tasks.map(task =>
            task.id === taskId ? { ...task, completed: !completed } : task
          );
          const completedCount = updatedTasks.filter(t => t.completed).length;
          const progress = updatedTasks.length > 0
            ? Math.round((completedCount / updatedTasks.length) * 100)
            : 0;
          return { ...project, tasks: updatedTasks, progress };
        }));
        return false;
      }
      return true;
    } catch (error) {
      console.error('Failed to toggle task:', error);
      // エラー時はロールバック
      setProjects(prevProjects => prevProjects.map(project => {
        if (project.id !== projectIdForTask) return project;
        const updatedTasks = project.tasks.map(task =>
          task.id === taskId ? { ...task, completed: !completed } : task
        );
        const completedCount = updatedTasks.filter(t => t.completed).length;
        const progress = updatedTasks.length > 0
          ? Math.round((completedCount / updatedTasks.length) * 100)
          : 0;
        return { ...project, tasks: updatedTasks, progress };
      }));
      return false;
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

  // ===== 案件ノート関連関数 =====

  // 案件ノート取得
  const fetchProjectNotes = async (targetProjectId: string) => {
    try {
      setLoadingProjectNotes(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        console.error('No session found');
        return;
      }

      const url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/projects/${organizationId}/${targetProjectId}/comments`;
      console.log('Fetching notes from:', url);

      const response = await fetch(url, {
        headers: {
          'Authorization': `Bearer ${session.access_token}`,
        },
      });

      const result = await response.json();
      console.log('Notes fetch result:', result);

      if (response.ok && result.success) {
        setProjectNotes(result.comments || []);
      } else {
        console.error('Notes fetch error:', result.error);
      }
    } catch (error) {
      console.error('Failed to fetch project notes:', error);
    } finally {
      setLoadingProjectNotes(false);
    }
  };

  // 案件ノート送信
  const sendProjectNote = async () => {
    if (!notesProject || !newProjectNote.trim() || sendingProjectNote) return;

    setSendingProjectNote(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/projects/${organizationId}/${notesProject.id}/comments`;
      console.log('Sending note to:', url);

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${session.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ content: newProjectNote }),
      });

      const result = await response.json();
      console.log('Send note result:', result);

      if (response.ok && result.success) {
        setProjectNotes([...projectNotes, result.comment]);
        setNewProjectNote('');
      } else {
        console.error('Send note error:', result.error);
        alert(result.error || 'ノートの送信に失敗しました');
      }
    } catch (error) {
      console.error('Failed to send project note:', error);
      alert('ノートの送信に失敗しました');
    } finally {
      setSendingProjectNote(false);
    }
  };

  // 案件ノート編集
  const updateProjectNote = async (noteId: string) => {
    if (!notesProject || !editingNoteContent.trim()) return;

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/projects/${organizationId}/${notesProject.id}/comments/${noteId}`,
        {
          method: 'PUT',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ content: editingNoteContent }),
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        setProjectNotes(projectNotes.map(note =>
          note.id === noteId ? { ...note, content: editingNoteContent, updated_at: new Date().toISOString() } : note
        ));
        setEditingNoteId(null);
        setEditingNoteContent('');
      } else {
        alert(result.error || 'ノートの更新に失敗しました');
      }
    } catch (error) {
      console.error('Failed to update project note:', error);
      alert('ノートの更新に失敗しました');
    }
  };

  // ノート編集開始
  const startEditingNote = (note: ProjectNote) => {
    setEditingNoteId(note.id);
    setEditingNoteContent(note.content);
  };

  // ノート編集キャンセル
  const cancelEditingNote = () => {
    setEditingNoteId(null);
    setEditingNoteContent('');
  };

  // 案件ノートモーダルを開く
  const openProjectNotesModal = (project: Project) => {
    setNotesProject(project);
    setProjectNotes([]);
    fetchProjectNotes(project.id);
    setShowProjectNotesModal(true);
  };

  // 案件ノートモーダルを閉じる
  const closeProjectNotesModal = () => {
    setShowProjectNotesModal(false);
    setNotesProject(null);
    setProjectNotes([]);
    setNewProjectNote('');
    setEditingNoteId(null);
    setEditingNoteContent('');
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
    } else if (deleteTarget.type === 'task' && deleteTarget.projectId) {
      await deleteTask(deleteTarget.projectId, deleteTarget.id);
    }

    setShowDeleteConfirm(false);
    setDeleteTarget(null);
  };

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

  // 初回のみ: 自分の所属部門をデフォルトの絞り込みタブとして選択
  // 複数所属している場合の優先順位:
  //   1) 自分が担当する「進行中」案件数が多い部門
  //   2) 登録されている「進行中」案件数が多い部門
  //   3) 自分が担当する「完了済み」案件数が多い部門
  //   4) 登録されている「完了済み」案件数が多い部門
  //   5) いずれも同数ならタブ順（左から早い方）の部門
  const didInitDeptRef = useRef(false);
  useEffect(() => {
    if (didInitDeptRef.current) return;
    if (!hasDepartments) return;
    if (loading) return; // 案件データが揃ってから判定
    // 自分の所属部門（タブ表示順を保持）
    const candidates = orgDepartments.filter(d => myDepartments.includes(d));
    if (candidates.length === 0) return;
    didInitDeptRef.current = true;
    const isMine = (p: Project) => p.assignees.some(a => a.id === currentUserId);
    const scored = candidates.map((d, idx) => {
      const inDept = projects.filter(p => getProjectDepartments(p).includes(d));
      const active = inDept.filter(p => !isCompleted(p.status));
      const done = inDept.filter(p => isCompleted(p.status));
      return {
        dept: d,
        order: idx,
        myActiveCount: active.filter(isMine).length,
        totalActiveCount: active.length,
        myDoneCount: done.filter(isMine).length,
        totalDoneCount: done.length,
      };
    });
    scored.sort((a, b) =>
      (b.myActiveCount - a.myActiveCount) ||
      (b.totalActiveCount - a.totalActiveCount) ||
      (b.myDoneCount - a.myDoneCount) ||
      (b.totalDoneCount - a.totalDoneCount) ||
      (a.order - b.order)
    );
    setSelectedDept(scored[0].dept);
  }, [hasDepartments, loading, orgDepartments, myDepartments, projects, currentUserId]);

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

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <div className="text-center">
          <Loader2 className="w-8 h-8 animate-spin text-indigo-600 mx-auto mb-2" />
          <p className="text-gray-600">プロジェクトを読み込み中...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* ヘッダー */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h2 className="text-gray-900 mb-1">案件管理</h2>
          <p className="text-gray-600">案件の進捗状況とタスクを管理</p>
        </div>
        <button
          onClick={() => setShowAddProjectModal(true)}
          className="inline-flex items-center gap-2 px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all shadow-md"
        >
          <Plus className="w-5 h-5" />
          新規案件
        </button>
      </div>

      {/* フィルター */}
      <div className="flex flex-wrap gap-2">
        {(['in-progress', 'completed', 'all', 'my-projects'] as const).map((status) => (
          <button
            key={status}
            onClick={() => setFilterStatus(status)}
            className={`px-4 py-2 rounded-lg text-sm transition-colors ${
              filterStatus === status
                ? 'bg-blue-500 text-white'
                : 'bg-white text-gray-700 hover:bg-gray-50'
            }`}
          >
            {status === 'all' ? 'すべて' : status === 'my-projects' ? '自分の担当' : getStatusText(status)} ({statusCounts[status]})
          </button>
        ))}
      </div>

      {/* 部門で絞り込み（部門が登録されている団体のみ） */}
      {hasDepartments && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1 text-xs font-bold text-gray-500">
            <Building2 className="w-3.5 h-3.5" />
            部門
          </span>
          <button
            onClick={() => setSelectedDept(null)}
            className={`px-3 py-1 rounded-full text-xs transition-colors border ${
              selectedDept === null
                ? 'bg-purple-100 text-purple-800 border-purple-400 font-bold'
                : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'
            }`}
          >
            すべて
          </button>
          {orgDepartments.map((d) => (
            <button
              key={d}
              onClick={() => setSelectedDept(selectedDept === d ? null : d)}
              className={`px-3 py-1 rounded-full text-xs transition-colors border ${
                selectedDept === d
                  ? 'bg-purple-100 text-purple-800 border-purple-400 font-bold'
                  : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-100'
              }`}
            >
              {d}
            </button>
          ))}
        </div>
      )}

      {/* 案件リスト */}
      <div className="space-y-4">
        {filteredProjects.length === 0 ? (
          <div className="bg-white rounded-xl p-12 text-center">
            <div className="inline-flex items-center justify-center w-16 h-16 bg-gray-100 rounded-full mb-4">
              <Folder className="w-8 h-8 text-gray-400" />
            </div>
            <p className="text-gray-600">案件がありません</p>
          </div>
        ) : (
          filteredProjects.map((project) => (
            <div key={project.id} className="bg-white rounded-xl shadow-sm overflow-hidden">
              {/* 案件ヘッダー */}
              <div className="p-4 sm:p-6">
                <div className="flex items-start gap-3 sm:gap-4">
                  <button
                    onClick={() => toggleProjectExpand(project.id)}
                    className={`mt-1 p-1.5 rounded-lg transition-all flex-shrink-0 ${
                      isProjectExpanded(project.id)
                        ? 'bg-blue-100 text-blue-600'
                        : 'bg-gray-100 text-gray-500 hover:bg-gray-200'
                    }`}
                    title={isProjectExpanded(project.id) ? 'タスクを非表示' : 'タスクを表示'}
                  >
                    {isProjectExpanded(project.id) ? (
                      <ChevronDown className="w-5 h-5" />
                    ) : (
                      <ChevronRight className="w-5 h-5" />
                    )}
                  </button>

                  <div className="flex-1 min-w-0">
                    <div className="flex flex-wrap items-start gap-3 mb-3">
                      <div className="relative">
                        <h3 className="text-gray-900">{project.title}</h3>
                        {(() => {
                          const projectTaskIds = project.tasks.map(t => t.todo_id).filter(Boolean);
                          const unreadCount = unreadTaskNotifications.filter(n => projectTaskIds.includes(n.relatedId)).length;
                          return unreadCount > 0 ? (
                            <span className="absolute -top-2 -right-6 bg-red-500 text-white text-xs font-bold rounded-full min-w-[20px] h-[20px] flex items-center justify-center px-1 shadow-md">
                              {unreadCount > 99 ? '99+' : unreadCount}
                            </span>
                          ) : null;
                        })()}
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <span className={`px-3 py-1 rounded-full text-xs flex items-center gap-1 transition-colors duration-300 ${getStatusColor(project.status)}`}>
                          {getStatusIcon(project.status)}
                          {getStatusText(project.status)}
                        </span>
                        {getProjectDepartments(project).map((d) => (
                          <span key={d} className="px-3 py-1 rounded-full text-xs bg-purple-100 text-purple-700 flex items-center gap-1">
                            <Building2 className="w-3 h-3" />
                            {d}
                          </span>
                        ))}
                        {/* 関係する他団体（現在閲覧中の団体は除外） */}
                        {(project.involved_orgs || [])
                          .filter(o => o.id !== organizationId)
                          .map(o => (
                            <span key={o.id} className="px-3 py-1 rounded-full text-xs bg-purple-100 text-purple-700 flex items-center gap-1">
                              <Building2 className="w-3 h-3" />
                              {o.name}
                            </span>
                          ))}
                        {/* involved_orgs が無い旧データ用の fallback */}
                        {(!project.involved_orgs || project.involved_orgs.length === 0) && project.source_organization_name && project.source_organization_id !== organizationId && (
                          <span className="px-3 py-1 rounded-full text-xs bg-purple-100 text-purple-700 flex items-center gap-1">
                            <Building2 className="w-3 h-3" />
                            {project.source_organization_name}
                          </span>
                        )}
                      </div>
                    </div>

                    {/* アクション（タイトル・ステータス・部門の下に表示） */}
                    <div className="flex flex-wrap items-center gap-1.5 mb-3">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          triggerCompletePulse(project.id);
                          toggleProjectComplete(project);
                        }}
                        className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-xs font-medium transition-colors ${
                          pulsingComplete.has(project.id) ? 'animate-complete-pulse' : ''
                        } ${
                          project.status === 'completed'
                            ? 'bg-green-100 text-green-700 hover:bg-green-200'
                            : 'bg-white text-gray-600 border border-gray-300 hover:bg-gray-50'
                        }`}
                        title={project.status === 'completed' ? '進行中に戻す' : '案件を完了にする'}
                      >
                        <CheckCircle className="w-3 h-3" />
                        {project.status === 'completed' ? '完了済み' : '案件完了'}
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          togglePin(project.id);
                        }}
                        className={`p-2 rounded-lg transition-colors ${
                          pinnedIds.has(project.id)
                            ? 'text-amber-600 bg-amber-50 hover:bg-amber-100'
                            : 'text-gray-400 hover:text-amber-600 hover:bg-amber-50'
                        }`}
                        title={pinnedIds.has(project.id) ? 'ピン留めを解除' : 'ピン留め'}
                      >
                        <Pin className={`w-4 h-4 ${pinnedIds.has(project.id) ? 'fill-current' : ''}`} />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          openProjectNotesModal(project);
                        }}
                        className="p-2 text-gray-400 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-colors"
                        title="ノート"
                      >
                        <StickyNote className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedProject(project);
                          setShowEditProjectModal(true);
                        }}
                        className="p-2 text-gray-400 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-colors"
                        title="編集"
                      >
                        <Edit2 className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setDeleteTarget({ type: 'project', id: project.id, name: project.title });
                          setShowDeleteConfirm(true);
                        }}
                        className="p-2 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors"
                        title="削除"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>

                    <p className="text-gray-600 text-sm mb-4">{project.description}</p>

                    {/* メタ情報 */}
                    <div className="flex flex-wrap gap-4 text-sm text-gray-600 mb-4">
                      <div className="flex items-center gap-2">
                        <Users className="w-4 h-4 flex-shrink-0" />
                        {(() => {
                          if (project.assignees.length === 0) {
                            return <span>担当者未設定</span>;
                          }
                          const { labels, isEveryone } = getAssigneeLabels(project);
                          // 全員 or 担当者5人未満はそのまま表示
                          if (isEveryone || project.assignees.length < 5) {
                            return <span>{labels.join(', ')}</span>;
                          }
                          // 5人以上は折りたたみ
                          const expanded = expandedAssigneeProjects.has(project.id);
                          return (
                            <span className="inline-flex flex-wrap items-center gap-1">
                              {expanded ? (
                                <>
                                  <span>{labels.join(', ')}</span>
                                  <button
                                    type="button"
                                    onClick={(e) => { e.stopPropagation(); toggleAssigneeExpand(project.id); }}
                                    className="text-blue-600 hover:text-blue-700 text-xs underline"
                                  >
                                    閉じる
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  onClick={(e) => { e.stopPropagation(); toggleAssigneeExpand(project.id); }}
                                  className="text-blue-600 hover:text-blue-700 text-xs underline"
                                >
                                  担当者を表示（{project.assignees.length}人）
                                </button>
                              )}
                            </span>
                          );
                        })()}
                      </div>
                      {(project.start_date || project.due_date) && (
                        <div className="flex items-center gap-2">
                          <Calendar className="w-4 h-4" />
                          <span>
                            {project.start_date || '未設定'} 〜 {project.due_date || '未設定'}
                          </span>
                        </div>
                      )}
                      <button
                        onClick={() => toggleProjectExpand(project.id)}
                        className={`flex items-center gap-2 px-2 py-1 rounded-lg transition-colors ${
                          isProjectExpanded(project.id)
                            ? 'bg-blue-100 text-blue-700'
                            : 'hover:bg-gray-100'
                        }`}
                      >
                        <List className="w-4 h-4" />
                        <span>{project.tasks.filter(t => t.completed).length} / {project.tasks.length} タスク</span>
                        {!isProjectExpanded(project.id) && (
                          <span className="text-xs text-blue-500">(クリックで表示)</span>
                        )}
                      </button>
                    </div>

                    {/* 進捗バー */}
                    <div className="mb-4">
                      <div className="flex items-center justify-between mb-2">
                        <span className="text-sm text-gray-600">進捗</span>
                        <span className={`text-sm font-medium transition-colors duration-300 ${
                          project.progress === 100
                            ? 'text-green-600'
                            : project.progress >= 50
                              ? 'text-blue-600'
                              : 'text-gray-900'
                        }`}>
                          {project.progress}%
                        </span>
                      </div>
                      <div className="h-2 bg-gray-100 rounded-full overflow-hidden">
                        <div
                          className={`h-full transition-all duration-500 ease-out ${
                            project.progress === 100
                              ? 'bg-gradient-to-r from-green-400 to-green-600'
                              : 'bg-gradient-to-r from-blue-500 to-indigo-600'
                          }`}
                          style={{ width: `${project.progress}%` }}
                        />
                      </div>
                    </div>
                  </div>

                </div>

                {/* タスクリスト */}
                <div className={`collapsible ${isProjectExpanded(project.id) ? 'is-open' : ''}`}>
                  <div className="collapsible-inner">
                  <div className="mt-6 pt-6 border-t border-gray-200">
                    <div className="flex items-center justify-between mb-4">
                      <h4 className="text-gray-900">タスク一覧</h4>
                    </div>

                    <div className="space-y-2">
                      {project.tasks.map((task) => (
                        <div
                          key={task.id}
                          className={`flex items-center gap-3 p-3 rounded-lg cursor-pointer transition-all duration-300 ${
                            task.completed
                              ? 'bg-green-50 hover:bg-green-100'
                              : 'bg-gray-50 hover:bg-gray-100'
                          }`}
                          onClick={() => {
                            setSelectedTask(task);
                            setSelectedProject(project);
                            setShowTaskDetailModal(true);
                            // タスクに紐づく通知を既読にする
                            if (task.todo_id && onTaskNotificationsRead) {
                              const matchingNotifications = unreadTaskNotifications.filter(n => n.relatedId === task.todo_id);
                              if (matchingNotifications.length > 0) {
                                onTaskNotificationsRead(matchingNotifications.map(n => n.notificationId));
                              }
                            }
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={task.completed}
                            onChange={(e) => {
                              e.stopPropagation();
                              toggleTaskComplete(project.id, task.id, !task.completed);
                            }}
                            onClick={(e) => e.stopPropagation()}
                            className="w-5 h-5 text-blue-600 bg-white border-2 border-gray-300 rounded focus:ring-2 focus:ring-blue-500 focus:ring-offset-0 checked:bg-blue-600 checked:border-blue-600 transition-all duration-200 cursor-pointer"
                          />
                          <div className="flex-1 min-w-0">
                            <p className={`text-sm transition-all duration-300 ${
                              task.completed
                                ? 'line-through text-gray-400'
                                : 'text-gray-900'
                            }`}>
                              {task.title}
                            </p>
                            <div className="flex flex-wrap gap-3 mt-1 text-xs text-gray-500">
                              {task.assignees.length > 0 && (
                                <span className="flex items-center gap-1">
                                  <User className="w-3 h-3" />
                                  {task.assignees.map(a => a.name).join(', ')}
                                </span>
                              )}
                              {task.due_date && (
                                <span className="flex items-center gap-1">
                                  <Calendar className="w-3 h-3" />
                                  {task.due_date}
                                </span>
                              )}
                              {task.location && (
                                <span className="flex items-center gap-1">
                                  <MapPin className="w-3 h-3" />
                                  {task.location}
                                </span>
                              )}
                            </div>
                          </div>
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              openTaskShareModal(task, project);
                            }}
                            className="p-1 text-gray-400 hover:text-blue-600 transition-colors"
                            title="チャットで共有"
                          >
                            <Share2 className="w-4 h-4" />
                          </button>
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              setDeleteTarget({
                                type: 'task',
                                id: task.id,
                                projectId: project.id,
                                name: task.title
                              });
                              setShowDeleteConfirm(true);
                            }}
                            className="p-1 text-gray-400 hover:text-red-600 transition-colors"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      ))}

                      {/* タスク追加ボタン */}
                      <div className="pt-2">
                        <button
                          onClick={() => {
                            setSelectedProject(project);
                            setShowAddTaskModal(true);
                          }}
                          className="w-full p-3 border-2 border-dashed border-gray-300 rounded-lg text-gray-600 hover:border-blue-500 hover:text-blue-600 transition-colors text-sm flex items-center justify-center gap-2"
                        >
                          <Plus className="w-4 h-4" />
                          タスクを追加
                        </button>
                      </div>
                    </div>
                  </div>
                  </div>
                </div>
              </div>
            </div>
          ))
        )}
      </div>

      {/* 新規案件追加モーダル */}
      {showAddProjectModal && createPortal(
        <ProjectModal
          mode="create"
          organizationId={organizationId}
          organizationName={organizationName}
          organizationMembers={organizationMembers}
          crossOrgMemberGroups={crossOrgMemberGroups}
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
          crossOrgMemberGroups={crossOrgMemberGroups}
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
          crossOrgMemberGroups={crossOrgMemberGroups}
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
          crossOrgMemberGroups={crossOrgMemberGroups}
          currentUserId={currentUserId}
          currentUserRole={currentUserRole}
          onClose={() => {
            setShowTaskDetailModal(false);
            setSelectedTask(null);
            setSelectedProject(null);
            fetchProjects();
            onClearSelection?.();
          }}
          onDelete={(taskId) => deleteTask(selectedProject.id, taskId)}
          onToggleComplete={(taskId, completed) => toggleTaskComplete(selectedProject.id, taskId, completed)}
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

      {/* タスクをチャットに共有するモーダル */}
      {showTaskShareModal && sharingTask && sharingTaskProject && (
        <div
          className="fixed inset-0 bg-black/50 z-50 flex items-end sm:items-center justify-center"
          onClick={() => { setShowTaskShareModal(false); setSharingTask(null); setSharingTaskProject(null); }}
          onTouchMove={(e) => e.preventDefault()}
        >
          <div
            className="bg-white w-full sm:w-96 sm:rounded-2xl rounded-t-2xl flex flex-col overflow-hidden"
            style={{ maxHeight: '70vh' }}
            onClick={(e) => e.stopPropagation()}
            onTouchMove={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between p-4 border-b flex-shrink-0">
              <h3 className="font-medium text-gray-900">チャットで共有</h3>
              <button onClick={() => { setShowTaskShareModal(false); setSharingTask(null); setSharingTaskProject(null); }}>
                <X className="w-5 h-5 text-gray-500" />
              </button>
            </div>

            {/* タスク情報プレビュー */}
            <div className="px-4 py-3 bg-gradient-to-r from-orange-50 to-amber-50 border-b flex-shrink-0">
              <div className="flex items-center gap-2 mb-1">
                <ClipboardList className="w-4 h-4 text-orange-600" />
                <span className="text-xs text-orange-700 font-medium">仕事の割り振り</span>
              </div>
              <p className="text-sm font-medium text-gray-900 truncate">{sharingTask.title}</p>
              <p className="text-xs text-gray-500 mt-0.5 truncate">{sharingTaskProject.title}</p>
              {sharingTask.assignees.length > 0 && (
                <p className="text-xs text-gray-600 mt-1">担当: {sharingTask.assignees.map(a => a.name).join(', ')}</p>
              )}
            </div>

            {/* タブ */}
            <div className="flex border-b flex-shrink-0">
              <button
                onClick={() => setShareTab('members')}
                className={`flex-1 py-3 text-sm font-medium transition-colors ${shareTab === 'members' ? 'text-blue-600 border-b-2 border-blue-600' : 'text-gray-500'}`}
              >
                メンバー
              </button>
              <button
                onClick={() => setShareTab('groups')}
                className={`flex-1 py-3 text-sm font-medium transition-colors ${shareTab === 'groups' ? 'text-blue-600 border-b-2 border-blue-600' : 'text-gray-500'}`}
              >
                グループ
              </button>
            </div>

            {/* リスト */}
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain" style={{ WebkitOverflowScrolling: 'touch' }} onTouchMove={(e) => e.stopPropagation()}>
              {shareLoading ? (
                <div className="flex items-center justify-center py-12">
                  <Loader2 className="w-6 h-6 text-blue-500 animate-spin" />
                </div>
              ) : shareTab === 'members' ? (
                shareTargetMembers.length === 0 ? (
                  <p className="text-center text-gray-500 py-8 text-sm">メンバーがいません</p>
                ) : (
                  shareTargetMembers.map(member => (
                    <button
                      key={`${member.organizationName || 'own'}-${member.id}`}
                      onClick={() => handleShareTaskToChat('member', member.id, member.name)}
                      disabled={shareSending}
                      className="w-full p-4 flex items-center gap-3 hover:bg-gray-50 active:bg-gray-100 border-b border-gray-100 transition-colors disabled:opacity-50"
                    >
                      {member.profileImageUrl ? (
                        <img src={member.profileImageUrl} alt={member.name} className="w-10 h-10 rounded-full object-cover flex-shrink-0" />
                      ) : (
                        <div className={`w-10 h-10 ${member.organizationName ? 'bg-gradient-to-r from-purple-500 to-pink-600' : 'bg-gradient-to-r from-blue-500 to-indigo-600'} rounded-full flex items-center justify-center flex-shrink-0`}>
                          <span className="text-white font-medium text-sm">{member.name.charAt(0)}</span>
                        </div>
                      )}
                      <div className="flex-1 text-left min-w-0">
                        <span className="text-gray-900 text-sm truncate block">{member.name}</span>
                        {member.organizationName && (
                          <span className="text-xs text-purple-500 px-1 py-0.5 bg-purple-50 rounded inline-flex items-center gap-1 mt-0.5">
                            <Building2 className="w-3 h-3" />{member.organizationName}
                          </span>
                        )}
                      </div>
                      <ChevronRight className="w-4 h-4 text-gray-400 flex-shrink-0" />
                    </button>
                  ))
                )
              ) : (
                shareTargetGroups.length === 0 ? (
                  <p className="text-center text-gray-500 py-8 text-sm">グループがありません</p>
                ) : (
                  shareTargetGroups.map(group => (
                    <button
                      key={group.id}
                      onClick={() => handleShareTaskToChat('group', group.id, group.name)}
                      disabled={shareSending}
                      className="w-full p-4 flex items-center gap-3 hover:bg-gray-50 active:bg-gray-100 border-b border-gray-100 transition-colors disabled:opacity-50"
                    >
                      <div className="w-10 h-10 bg-gradient-to-r from-green-500 to-emerald-600 rounded-full flex items-center justify-center flex-shrink-0">
                        <Users className="w-5 h-5 text-white" />
                      </div>
                      <div className="text-left flex-1">
                        <span className="text-gray-900 text-sm block">{group.name}</span>
                        <span className="text-gray-400 text-xs">{group.memberCount}人</span>
                      </div>
                      <ChevronRight className="w-4 h-4 text-gray-400 flex-shrink-0" />
                    </button>
                  ))
                )
              )}
            </div>
          </div>
        </div>
      )}

      {/* 案件ノートモーダル - 全画面表示 */}
      {showProjectNotesModal && notesProject && (
        <div className="fixed inset-0 z-50 bg-white flex flex-col" style={{ height: isMobile ? `${viewportHeight}px` : undefined, paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}>
          {/* ヘッダー */}
          <div className="flex items-center justify-between px-4 py-3 border-b border-gray-200 bg-white flex-shrink-0">
            <div className="flex items-center gap-3">
              <button
                onClick={closeProjectNotesModal}
                className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
              >
                <ArrowLeft className="w-5 h-5 text-gray-600" />
              </button>
              <div>
                <h3 className="text-lg font-semibold text-gray-900 flex items-center gap-2">
                  <StickyNote className="w-5 h-5 text-blue-600" />
                  ノート
                </h3>
                <p className="text-sm text-gray-500">{notesProject.title}</p>
              </div>
            </div>
            <button
              onClick={closeProjectNotesModal}
              className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
            >
              <X className="w-5 h-5 text-gray-600" />
            </button>
          </div>

          {/* ノート一覧 */}
          <div className="flex-1 overflow-y-auto p-4 space-y-4 bg-gray-100">
            {loadingProjectNotes ? (
              <div className="flex items-center justify-center py-16">
                <Loader2 className="w-8 h-8 animate-spin text-blue-600" />
              </div>
            ) : projectNotes.length === 0 ? (
              <div className="text-center py-16 text-gray-500">
                <StickyNote className="w-16 h-16 mx-auto mb-4 text-gray-300" />
                <p className="text-lg">まだノートがありません</p>
                <p className="text-sm mt-1">最初のノートを投稿しましょう</p>
              </div>
            ) : (
              <div className="max-w-3xl mx-auto space-y-4">
                {projectNotes.map((note) => {
                  return (
                    <div
                      key={note.id}
                      className={`flex ${note.isOwn ? 'justify-end' : 'justify-start'}`}
                    >
                      <div className={`max-w-[80%] ${note.isOwn ? 'text-right' : 'text-left'}`}>
                        <div className={`flex items-center gap-2 mb-1 text-xs text-gray-500 ${note.isOwn ? 'justify-end' : 'justify-start'}`}>
                          <span className="font-medium">{note.userName}</span>
                          <span>
                            {new Date(note.created_at).toLocaleString('ja-JP', {
                              year: 'numeric',
                              month: '2-digit',
                              day: '2-digit',
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </span>
                          {note.updated_at !== note.created_at && (
                            <span className="text-gray-400">(編集済み)</span>
                          )}
                        </div>
                        {editingNoteId === note.id ? (
                          <div className="space-y-2 text-left">
                            <textarea
                              value={editingNoteContent}
                              onChange={(e) => setEditingNoteContent(e.target.value)}
                              className="w-full px-3 py-2 border border-blue-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 resize-none text-sm"
                              rows={3}
                              autoFocus
                            />
                            <div className="flex gap-2 justify-end">
                              <button
                                onClick={cancelEditingNote}
                                className="px-3 py-1 text-sm text-gray-600 hover:bg-gray-200 rounded-lg transition-colors"
                              >
                                キャンセル
                              </button>
                              <button
                                onClick={() => updateProjectNote(note.id)}
                                disabled={!editingNoteContent.trim()}
                                className="px-3 py-1 text-sm bg-blue-500 text-white rounded-lg hover:bg-blue-600 transition-colors disabled:opacity-50"
                              >
                                保存
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="group inline-block text-left">
                            <div
                              className={`rounded-2xl px-4 py-2 inline-block ${
                                note.isOwn
                                  ? 'bg-blue-500 text-white rounded-tr-sm'
                                  : 'bg-gray-200 text-gray-900 rounded-tl-sm'
                              }`}
                            >
                              <p className="whitespace-pre-wrap text-sm break-words">{note.content}</p>
                            </div>
                            {note.isOwn && (
                              <div className="flex justify-end mt-1">
                                <button
                                  onClick={() => startEditingNote(note)}
                                  className="p-1 rounded text-gray-400 opacity-0 group-hover:opacity-100 transition-opacity hover:text-gray-600 hover:bg-gray-200"
                                  title="編集"
                                >
                                  <Pencil className="w-3 h-3" />
                                </button>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* ノート入力 */}
          <div className="border-t border-gray-200 p-4 flex-shrink-0 bg-white">
            <div className="max-w-3xl mx-auto flex gap-3">
              <textarea
                value={newProjectNote}
                onChange={(e) => setNewProjectNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    sendProjectNote();
                  }
                }}
                placeholder="ノートを入力... (Enter で送信、Shift+Enter で改行)"
                className="flex-1 px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 resize-none"
                rows={2}
              />
              <button
                onClick={sendProjectNote}
                disabled={!newProjectNote.trim() || sendingProjectNote}
                className="px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
              >
                {sendingProjectNote ? (
                  <Loader2 className="w-5 h-5 animate-spin" />
                ) : (
                  <Send className="w-5 h-5" />
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// プロジェクト作成・編集モーダル
interface ProjectModalProps {
  mode: 'create' | 'edit';
  project?: Project;
  organizationMembers: Member[];
  crossOrgMemberGroups?: CrossOrgMemberGroup[];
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

function ProjectModal({ mode, project, organizationId, organizationName, organizationMembers, crossOrgMemberGroups = [], onClose, onSave }: ProjectModalProps & { organizationId: string; organizationName: string }) {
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
  const [showCrossOrg, setShowCrossOrg] = useState(false);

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
    <div className="fixed inset-0 z-50 bg-white flex flex-col" style={{ height: isMobile ? `${viewportHeight}px` : undefined, paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}>
      <div className="flex items-center justify-between px-4 sm:px-6 py-3 sm:py-4 border-b border-gray-200 flex-shrink-0" style={{ paddingTop: 'calc(env(safe-area-inset-top, 0px) + 0.75rem)' }}>
        <h3 className="text-gray-900 font-bold">{mode === 'create' ? '新規案件追加' : '案件編集'}</h3>
        <button
          onClick={onClose}
          className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
        >
          <X className="w-5 h-5 text-gray-600" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-4 sm:py-6">
        <form onSubmit={handleSubmit} className="space-y-4 max-w-2xl mx-auto">
          <div>
            <label className="block text-gray-700 mb-2">案件名 *</label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
              placeholder="案件名を入力"
              required
            />
          </div>

          <div>
            <label className="block text-gray-700 mb-2">説明</label>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 min-h-[100px]"
              placeholder="案件の説明を入力"
            />
          </div>

          {hasDepartments && (
            <div>
              <label className="block text-gray-700 mb-2 flex items-center gap-2">
                <Building2 className="w-4 h-4" />
                担当部門（複数選択可）
              </label>
              <div className="flex flex-wrap gap-2">
                {departments.map((d) => (
                  <button
                    key={d}
                    type="button"
                    onClick={() => toggleDepartment(d)}
                    className={`px-3 py-1.5 text-sm rounded-full border transition-colors ${
                      selectedDepartments.includes(d)
                        ? 'bg-purple-100 text-purple-800 border-purple-400 font-bold'
                        : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-100'
                    }`}
                  >
                    {d}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="grid grid-cols-2 gap-4 w-[70%]">
            <div>
              <label className="block text-gray-700 mb-2">
                開始日 <span className="text-gray-400 text-xs">(任意)</span>
              </label>
              <input
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="w-full px-2 py-1.5 text-sm text-center border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>

            <div>
              <label className="block text-gray-700 mb-2">
                期限 <span className="text-gray-400 text-xs">(任意)</span>
              </label>
              <input
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
                className="w-full px-2 py-1.5 text-sm text-center border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between mb-2">
              <label className="text-gray-700 flex items-center gap-2">
                <Users className="w-4 h-4" />
                担当者（複数選択可）
              </label>
              {!showCrossOrg && (
                <button
                  type="button"
                  onClick={() => {
                    const filteredIds = organizationMembers.filter(filterMember).map(m => m.id);
                    const isAllSelected = filteredIds.length > 0 && filteredIds.every(id => selectedAssignees.includes(id));
                    if (isAllSelected) {
                      setSelectedAssignees(prev => prev.filter(id => !filteredIds.includes(id)));
                    } else {
                      setSelectedAssignees(prev => Array.from(new Set([...prev, ...filteredIds])));
                    }
                  }}
                  className="px-3 py-1 text-xs bg-blue-50 text-blue-600 border border-blue-200 rounded hover:bg-blue-100 transition-colors"
                >
                  {(() => {
                    const filteredIds = organizationMembers.filter(filterMember).map(m => m.id);
                    return filteredIds.length > 0 && filteredIds.every(id => selectedAssignees.includes(id)) ? '全解除' : '全員選択';
                  })()}
                </button>
              )}
            </div>
            {crossOrgMemberGroups.length > 0 && (
              <div className="flex gap-2 mb-2">
                <button type="button" onClick={() => setShowCrossOrg(false)} className={`px-3 py-1 text-xs rounded-full transition-colors ${!showCrossOrg ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-600'}`}>自団体</button>
                <button type="button" onClick={() => setShowCrossOrg(true)} className={`px-3 py-1 text-xs rounded-full transition-colors flex items-center gap-1 ${showCrossOrg ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-600'}`}>
                  <Building2 className="w-3 h-3" />他団体
                </button>
              </div>
            )}
            {!showCrossOrg && <FilterBar />}
            <div className="border border-gray-300 rounded-lg p-4 max-h-48 overflow-y-auto">
              {!showCrossOrg ? (
                organizationMembers.filter(filterMember).map((member) => (
                  <label key={member.id} className="flex items-center py-2 hover:bg-gray-50 cursor-pointer rounded px-2">
                    <input
                      type="checkbox"
                      checked={selectedAssignees.includes(member.id)}
                      onChange={() => toggleAssignee(member.id)}
                      className="w-4 h-4 text-blue-600 rounded focus:ring-2 focus:ring-blue-500"
                    />
                    <span className="ml-3 text-gray-700">{member.name}</span>
                  </label>
                ))
              ) : (
                crossOrgMemberGroups.map((group) => (
                  <div key={group.organizationName}>
                    <div className="flex items-center gap-1.5 py-1.5 px-2 bg-gray-50 rounded -mx-1 mb-1">
                      <Building2 className="w-3 h-3 text-purple-500" />
                      <span className="text-xs font-medium text-purple-600">{group.organizationName}</span>
                    </div>
                    {group.members.map((member) => (
                      <label key={member.id} className="flex items-center py-2 hover:bg-gray-50 cursor-pointer rounded px-2">
                        <input
                          type="checkbox"
                          checked={selectedAssignees.includes(member.id)}
                          onChange={() => toggleAssignee(member.id)}
                          className="w-4 h-4 text-blue-600 rounded focus:ring-2 focus:ring-blue-500"
                        />
                        <span className="ml-3 text-gray-700">{member.name}</span>
                      </label>
                    ))}
                  </div>
                ))
              )}
            </div>
            {selectedAssignees.length > 0 && (
              <div className="mt-2 text-gray-600 text-sm">
                選択中: {selectedAssignees.length}名
              </div>
            )}
          </div>

          {mode === 'create' && (
            <div className="flex items-center justify-between py-2 border-t border-gray-100 pt-4">
              <label className="flex items-center gap-2 text-gray-700">
                <Bell className="w-4 h-4" />
                担当者に通知を送信
              </label>
              <button
                type="button"
                onClick={() => setSendNotification(!sendNotification)}
                className={`relative inline-flex items-center rounded-full transition-colors ${sendNotification ? 'bg-blue-600' : 'bg-gray-300'}`}
                style={{ width: '52px', height: '28px' }}
                aria-pressed={sendNotification}
              >
                <span
                  className="inline-block rounded-full bg-white transition-transform"
                  style={{ width: '22px', height: '22px', transform: sendNotification ? 'translateX(27px)' : 'translateX(3px)' }}
                />
              </button>
            </div>
          )}

          <div className="flex gap-3 pt-4">
            <button
              type="button"
              onClick={onClose}
              className="flex-1 px-4 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors"
            >
              キャンセル
            </button>
            <button
              type="submit"
              disabled={saving}
              className="flex-1 px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all disabled:opacity-50"
            >
              {saving ? (
                <span className="flex items-center justify-center gap-2">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  保存中...
                </span>
              ) : (
                mode === 'create' ? '追加' : '保存'
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// タスク作成モーダル
interface TaskModalProps {
  mode: 'create' | 'edit';
  task?: ProjectTask;
  organizationId: string;
  organizationName: string;
  organizationMembers: Member[];
  crossOrgMemberGroups?: CrossOrgMemberGroup[];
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

function TaskModal({ mode, task, organizationId, organizationName, organizationMembers, crossOrgMemberGroups = [], onClose, onSave }: TaskModalProps) {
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
  const [showCrossOrg, setShowCrossOrg] = useState(false);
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
    <div className="fixed inset-0 z-50 bg-white flex flex-col" style={{ height: isMobile ? `${viewportHeight}px` : undefined, paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}>
      <div className="flex items-center justify-between px-4 sm:px-6 py-3 sm:py-4 border-b border-gray-200 flex-shrink-0" style={{ paddingTop: 'calc(env(safe-area-inset-top, 0px) + 0.75rem)' }}>
        <h3 className="text-gray-900 font-bold">{mode === 'create' ? 'タスク追加' : 'タスク編集'}</h3>
        <button
          onClick={onClose}
          className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
        >
          <X className="w-5 h-5 text-gray-600" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-4 sm:py-6">
        <form onSubmit={handleSubmit} className="space-y-4 max-w-2xl mx-auto">
          <div>
            <label className="block text-gray-700 mb-2">タスク名 *</label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
              placeholder="タスク名を入力"
              required
            />
          </div>

          <div>
            <label className="block text-gray-700 mb-2">説明</label>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 min-h-[100px]"
              placeholder="タスクの説明を入力"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-gray-700 mb-2">期限</label>
              <input
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
                className="w-[60%] px-2 py-1.5 text-sm text-center border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>

            <div>
              <label className="block text-gray-700 mb-2">場所</label>
              <input
                type="text"
                value={location}
                onChange={(e) => setLocation(e.target.value)}
                className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
                placeholder="場所を入力"
              />
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between mb-2">
              <label className="text-gray-700 flex items-center gap-2">
                <Users className="w-4 h-4" />
                担当者（複数選択可）
              </label>
              {!showCrossOrg && (
                <button
                  type="button"
                  onClick={() => {
                    const filteredIds = organizationMembers.filter(filterMember).map(m => m.id);
                    const isAllSelected = filteredIds.length > 0 && filteredIds.every(id => selectedAssignees.includes(id));
                    if (isAllSelected) {
                      setSelectedAssignees(prev => prev.filter(id => !filteredIds.includes(id)));
                    } else {
                      setSelectedAssignees(prev => Array.from(new Set([...prev, ...filteredIds])));
                    }
                  }}
                  className="px-3 py-1 text-xs bg-blue-50 text-blue-600 border border-blue-200 rounded hover:bg-blue-100 transition-colors"
                >
                  {(() => {
                    const filteredIds = organizationMembers.filter(filterMember).map(m => m.id);
                    return filteredIds.length > 0 && filteredIds.every(id => selectedAssignees.includes(id)) ? '全解除' : '全員選択';
                  })()}
                </button>
              )}
            </div>
            {crossOrgMemberGroups.length > 0 && (
              <div className="flex gap-2 mb-2">
                <button type="button" onClick={() => setShowCrossOrg(false)} className={`px-3 py-1 text-xs rounded-full transition-colors ${!showCrossOrg ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-600'}`}>自団体</button>
                <button type="button" onClick={() => setShowCrossOrg(true)} className={`px-3 py-1 text-xs rounded-full transition-colors flex items-center gap-1 ${showCrossOrg ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-600'}`}>
                  <Building2 className="w-3 h-3" />他団体
                </button>
              </div>
            )}
            {!showCrossOrg && <FilterBar />}
            <div className="border border-gray-300 rounded-lg p-4 max-h-48 overflow-y-auto">
              {!showCrossOrg ? (
                organizationMembers.filter(filterMember).map((member) => (
                  <label key={member.id} className="flex items-center py-2 hover:bg-gray-50 cursor-pointer rounded px-2">
                    <input
                      type="checkbox"
                      checked={selectedAssignees.includes(member.id)}
                      onChange={() => toggleAssignee(member.id)}
                      className="w-4 h-4 text-blue-600 rounded focus:ring-2 focus:ring-blue-500"
                    />
                    <span className="ml-3 text-gray-700">{member.name}</span>
                  </label>
                ))
              ) : (
                crossOrgMemberGroups.map((group) => (
                  <div key={group.organizationName}>
                    <div className="flex items-center gap-1.5 py-1.5 px-2 bg-gray-50 rounded -mx-1 mb-1">
                      <Building2 className="w-3 h-3 text-purple-500" />
                      <span className="text-xs font-medium text-purple-600">{group.organizationName}</span>
                    </div>
                    {group.members.map((member) => (
                      <label key={member.id} className="flex items-center py-2 hover:bg-gray-50 cursor-pointer rounded px-2">
                        <input
                          type="checkbox"
                          checked={selectedAssignees.includes(member.id)}
                          onChange={() => toggleAssignee(member.id)}
                          className="w-4 h-4 text-blue-600 rounded focus:ring-2 focus:ring-blue-500"
                        />
                        <span className="ml-3 text-gray-700">{member.name}</span>
                      </label>
                    ))}
                  </div>
                ))
              )}
            </div>
            {selectedAssignees.length > 0 && (
              <div className="mt-2 text-gray-600 text-sm">
                選択中: {selectedAssignees.length}名
              </div>
            )}
          </div>

          {mode === 'create' && (
            <div className="flex items-center justify-between py-2 border-t border-gray-100 pt-4">
              <label className="flex items-center gap-2 text-gray-700">
                <Bell className="w-4 h-4" />
                担当者に通知を送信
              </label>
              <button
                type="button"
                onClick={() => setSendNotification(!sendNotification)}
                className={`relative inline-flex items-center rounded-full transition-colors ${sendNotification ? 'bg-blue-600' : 'bg-gray-300'}`}
                style={{ width: '52px', height: '28px' }}
                aria-pressed={sendNotification}
              >
                <span
                  className="inline-block rounded-full bg-white transition-transform"
                  style={{ width: '22px', height: '22px', transform: sendNotification ? 'translateX(27px)' : 'translateX(3px)' }}
                />
              </button>
            </div>
          )}

          <div className="flex gap-3 pt-4">
            <button
              type="button"
              onClick={onClose}
              className="flex-1 px-4 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors"
            >
              キャンセル
            </button>
            <button
              type="submit"
              disabled={saving}
              className="flex-1 px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all disabled:opacity-50"
            >
              {saving ? (
                <span className="flex items-center justify-center gap-2">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  保存中...
                </span>
              ) : (
                mode === 'create' ? '追加' : '保存'
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// タスクコメントの型定義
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
  crossOrgMemberGroups?: CrossOrgMemberGroup[];
  currentUserId: string;
  currentUserRole: 'admin' | 'member';
  onClose: () => void;
  onDelete: (taskId: string) => Promise<boolean>;
  onToggleComplete?: (taskId: string, completed: boolean) => Promise<boolean>;
}

function TaskDetailView({
  task,
  project,
  organizationId,
  organizationName,
  organizationMembers,
  crossOrgMemberGroups = [],
  currentUserId,
  currentUserRole,
  onClose,
  onDelete,
  onToggleComplete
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
    if (!task.todo_id) return;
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

  // コメント読み込み完了時に一番下にスクロール（初期表示）
  useEffect(() => {
    if (!loadingComments && comments.length > 0) {
      // 初期表示時は即座にスクロール
      scrollToBottom('auto');
    }
  }, [loadingComments]);

  // コメント追加後にスムーズスクロール
  const prevCommentsLength = useRef(comments.length);
  useEffect(() => {
    if (comments.length > prevCommentsLength.current) {
      scrollToBottom('smooth');
    }
    prevCommentsLength.current = comments.length;
  }, [comments.length]);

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

  return (
    <div className="fixed inset-0 z-50 bg-gray-50 flex flex-col" style={{ height: isMobile ? `${viewportHeight}px` : undefined, paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}>
      {/* ヘッダー - 固定 */}
      <div className="flex-shrink-0 bg-white border-b border-gray-200 px-4 py-4 sm:px-6" style={{ paddingTop: 'calc(env(safe-area-inset-top, 0px) + 1rem)' }}>
        <div className="max-w-4xl mx-auto flex items-center gap-4">
          <button
            onClick={onClose}
            className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
          >
            <ArrowLeft className="w-5 h-5 text-gray-600" />
          </button>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 text-sm text-gray-500">
              <Folder className="w-4 h-4 flex-shrink-0" />
              <span className="truncate">{project.title}</span>
            </div>
          </div>
          <button
            onClick={async () => {
              const newCompleted = !currentTask.completed;
              // 楽観的UI更新
              setCurrentTask(prev => ({ ...prev, completed: newCompleted }));
              if (onToggleComplete) {
                const ok = await onToggleComplete(currentTask.id, newCompleted);
                if (!ok) {
                  // 失敗時はロールバック
                  setCurrentTask(prev => ({ ...prev, completed: !newCompleted }));
                }
              }
            }}
            className={`flex-shrink-0 inline-flex items-center gap-1 px-3 py-1.5 rounded-full text-sm transition-colors ${
              currentTask.completed
                ? 'bg-green-100 text-green-700 hover:bg-green-200'
                : 'bg-yellow-100 text-yellow-700 hover:bg-yellow-200'
            }`}
            title={currentTask.completed ? '未完了に戻す' : '完了にする'}
          >
            {currentTask.completed ? (
              <>
                <CheckCircle className="w-4 h-4" />
                完了
              </>
            ) : (
              <>
                <Clock className="w-4 h-4" />
                未完了
              </>
            )}
          </button>
          {!isEditingTask && (
            <>
              <button
                onClick={() => {
                  fetchHistory();
                  setShowHistoryModal(true);
                }}
                className="flex-shrink-0 p-2 hover:bg-gray-100 rounded-lg transition-colors"
                title="編集履歴を表示"
              >
                <History className="w-5 h-5 text-gray-600" />
              </button>
              <button
                onClick={startEditingTask}
                className="flex-shrink-0 p-2 hover:bg-gray-100 rounded-lg transition-colors"
                title="タスクを編集"
              >
                <Edit2 className="w-5 h-5 text-gray-600" />
              </button>
              <button
                onClick={() => setShowDeleteTaskConfirm(true)}
                className="flex-shrink-0 p-2 hover:bg-red-50 rounded-lg transition-colors"
                title="タスクを削除"
              >
                <Trash2 className="w-5 h-5 text-red-500" />
              </button>
            </>
          )}
        </div>
      </div>

      {/* スクロール可能なコンテンツエリア */}
      <div className="flex-1 overflow-y-auto">
        <div className="max-w-4xl mx-auto">
          {/* タスク情報 */}
          <div className="p-4 sm:p-6 border-b border-gray-200 bg-white">
            {isEditingTask ? (
              /* 編集モード */
              <div className="space-y-4">
                <div>
                  <label className="block text-gray-700 mb-2">タスク名 *</label>
                  <input
                    type="text"
                    value={editTitle}
                    onChange={(e) => setEditTitle(e.target.value)}
                    className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
                    placeholder="タスク名を入力"
                    required
                  />
                </div>

                <div>
                  <label className="block text-gray-700 mb-2">説明</label>
                  <textarea
                    value={editDescription}
                    onChange={(e) => setEditDescription(e.target.value)}
                    className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 min-h-[100px]"
                    placeholder="タスクの説明を入力"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-gray-700 mb-2">期限</label>
                    <input
                      type="date"
                      value={editDueDate}
                      onChange={(e) => setEditDueDate(e.target.value)}
                      className="w-[60%] px-2 py-1.5 text-sm text-center border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  </div>
                  <div>
                    <label className="block text-gray-700 mb-2">場所</label>
                    <input
                      type="text"
                      value={editLocation}
                      onChange={(e) => setEditLocation(e.target.value)}
                      className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
                      placeholder="場所を入力"
                    />
                  </div>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-2">
                    <label className="text-gray-700 flex items-center gap-2">
                      <Users className="w-4 h-4" />
                      担当者（複数選択可）
                    </label>
                    {!showCrossOrgEdit && (
                      <button
                        type="button"
                        onClick={() => {
                          const filteredIds = organizationMembers.filter(filterMember).map(m => m.id);
                          const isAllSelected = filteredIds.length > 0 && filteredIds.every(id => editAssignees.includes(id));
                          if (isAllSelected) {
                            setEditAssignees(prev => prev.filter(id => !filteredIds.includes(id)));
                          } else {
                            setEditAssignees(prev => Array.from(new Set([...prev, ...filteredIds])));
                          }
                        }}
                        className="px-3 py-1 text-xs bg-blue-50 text-blue-600 border border-blue-200 rounded hover:bg-blue-100 transition-colors"
                      >
                        {(() => {
                          const filteredIds = organizationMembers.filter(filterMember).map(m => m.id);
                          return filteredIds.length > 0 && filteredIds.every(id => editAssignees.includes(id)) ? '全解除' : '全員選択';
                        })()}
                      </button>
                    )}
                  </div>
                  {crossOrgMemberGroups.length > 0 && (
                    <div className="flex gap-2 mb-2">
                      <button type="button" onClick={() => setShowCrossOrgEdit(false)} className={`px-3 py-1 text-xs rounded-full transition-colors ${!showCrossOrgEdit ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-600'}`}>自団体</button>
                      <button type="button" onClick={() => setShowCrossOrgEdit(true)} className={`px-3 py-1 text-xs rounded-full transition-colors flex items-center gap-1 ${showCrossOrgEdit ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-600'}`}>
                        <Building2 className="w-3 h-3" />他団体
                      </button>
                    </div>
                  )}
                  {!showCrossOrgEdit && <FilterBar />}
                  <div className="border border-gray-300 rounded-lg p-4 max-h-48 overflow-y-auto">
                    {!showCrossOrgEdit ? (
                      organizationMembers.filter(filterMember).map((member) => (
                        <label key={member.id} className="flex items-center py-2 hover:bg-gray-50 cursor-pointer rounded px-2">
                          <input
                            type="checkbox"
                            checked={editAssignees.includes(member.id)}
                            onChange={() => toggleAssignee(member.id)}
                            className="w-4 h-4 text-blue-600 rounded focus:ring-2 focus:ring-blue-500"
                          />
                          <span className="ml-3 text-gray-700">{member.name}</span>
                        </label>
                      ))
                    ) : (
                      crossOrgMemberGroups.map((group) => (
                        <div key={group.organizationName}>
                          <div className="flex items-center gap-1.5 py-1.5 px-2 bg-gray-50 rounded -mx-1 mb-1">
                            <Building2 className="w-3 h-3 text-purple-500" />
                            <span className="text-xs font-medium text-purple-600">{group.organizationName}</span>
                          </div>
                          {group.members.map((member) => (
                            <label key={member.id} className="flex items-center py-2 hover:bg-gray-50 cursor-pointer rounded px-2">
                              <input
                                type="checkbox"
                                checked={editAssignees.includes(member.id)}
                                onChange={() => toggleAssignee(member.id)}
                                className="w-4 h-4 text-blue-600 rounded focus:ring-2 focus:ring-blue-500"
                              />
                              <span className="ml-3 text-gray-700">{member.name}</span>
                            </label>
                          ))}
                        </div>
                      ))
                    )}
                  </div>
                  {editAssignees.length > 0 && (
                    <div className="mt-2 text-gray-600 text-sm">
                      選択中: {editAssignees.length}名
                    </div>
                  )}
                </div>

                <div className="flex gap-3 pt-2">
                  <button
                    onClick={handleSaveTask}
                    disabled={savingTask || !editTitle.trim()}
                    className="px-6 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
                  >
                    {savingTask ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        保存中...
                      </>
                    ) : (
                      '保存'
                    )}
                  </button>
                  <button
                    onClick={cancelEditingTask}
                    disabled={savingTask}
                    className="px-6 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors"
                  >
                    キャンセル
                  </button>
                </div>
              </div>
            ) : (
              /* 表示モード */
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="sm:col-span-2 lg:col-span-4">
                  <h1 className="text-xl font-bold text-gray-900">{currentTask.title}</h1>
                </div>

                {currentTask.description && (
                  <div className="sm:col-span-2 lg:col-span-4">
                    <label className="block text-gray-500 text-sm mb-1">説明</label>
                    <p className="text-gray-700 whitespace-pre-wrap">{currentTask.description}</p>
                  </div>
                )}

                {currentTask.assignees.length > 0 && (
                  <div>
                    <label className="block text-gray-500 text-sm mb-1">担当者</label>
                    <div className="flex flex-wrap gap-1">
                      {currentTask.assignees.map(assignee => (
                        <span
                          key={assignee.id}
                          className="inline-flex items-center gap-1 px-2 py-0.5 bg-blue-100 text-blue-700 rounded-full text-xs"
                        >
                          <User className="w-3 h-3" />
                          {assignee.name}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {currentTask.due_date && (
                  <div>
                    <label className="block text-gray-500 text-sm mb-1">期限</label>
                    <p className="text-gray-700 flex items-center gap-2 text-sm">
                      <Calendar className="w-4 h-4" />
                      {currentTask.due_date.split('T')[0]}
                    </p>
                  </div>
                )}

                {currentTask.location && (
                  <div>
                    <label className="block text-gray-500 text-sm mb-1">場所</label>
                    <p className="text-gray-700 flex items-center gap-2 text-sm">
                      <MapPin className="w-4 h-4" />
                      {currentTask.location}
                    </p>
                  </div>
                )}

                {currentTask.createdByName && (
                  <div>
                    <label className="block text-gray-500 text-sm mb-1">作成者</label>
                    <p className="text-gray-700 flex items-center gap-2 text-sm">
                      <User className="w-4 h-4" />
                      {currentTask.createdByName}
                    </p>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* サブタスクセクション */}
          {task.todo_id && (
          <div className="bg-white border-b border-gray-200">
            <div className="px-4 sm:px-6 py-3 border-b border-gray-200 flex items-center justify-between">
              <h2 className="text-gray-900 flex items-center gap-2">
                <ListTodo className="w-5 h-5" />
                サブタスク ({subtasks.length})
              </h2>
              {!showAddSubtaskForm && (
                <button
                  onClick={() => setShowAddSubtaskForm(true)}
                  className="flex items-center gap-1 px-3 py-1.5 text-sm bg-gradient-to-r from-green-500 to-emerald-600 text-white rounded-lg hover:from-green-600 hover:to-emerald-700 transition-all"
                >
                  <Plus className="w-4 h-4" />
                  追加
                </button>
              )}
            </div>

            <div className="px-4 sm:px-6 py-4">
              {/* サブタスク追加フォーム */}
              {showAddSubtaskForm && (
                <div className="mb-4 p-4 bg-gray-50 rounded-lg border border-gray-200 animate-pin-appear">
                  <div className="space-y-3">
                    <div>
                      <label className="block text-gray-700 text-sm mb-1">タイトル *</label>
                      <input
                        type="text"
                        value={newSubtaskTitle}
                        onChange={(e) => setNewSubtaskTitle(e.target.value)}
                        className="w-full px-3 py-2 text-sm border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500"
                        placeholder="サブタスクのタイトル"
                      />
                    </div>
                    <div>
                      <label className="block text-gray-700 text-sm mb-1">説明</label>
                      <textarea
                        value={newSubtaskDescription}
                        onChange={(e) => setNewSubtaskDescription(e.target.value)}
                        className="w-full px-3 py-2 text-sm border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500"
                        placeholder="サブタスクの説明（任意）"
                        rows={2}
                      />
                    </div>
                    <div className="flex gap-2">
                      <button
                        onClick={handleCreateSubtask}
                        disabled={savingSubtask || !newSubtaskTitle.trim()}
                        className="px-4 py-2 text-sm bg-gradient-to-r from-green-500 to-emerald-600 text-white rounded-lg hover:from-green-600 hover:to-emerald-700 transition-all disabled:opacity-50 flex items-center gap-2"
                      >
                        {savingSubtask ? (
                          <>
                            <Loader2 className="w-4 h-4 animate-spin" />
                            作成中...
                          </>
                        ) : (
                          '作成'
                        )}
                      </button>
                      <button
                        onClick={() => {
                          setShowAddSubtaskForm(false);
                          setNewSubtaskTitle('');
                          setNewSubtaskDescription('');
                        }}
                        disabled={savingSubtask}
                        className="px-4 py-2 text-sm border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors"
                      >
                        キャンセル
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {/* サブタスク一覧 */}
              {loadingSubtasks ? (
                <div className="flex items-center justify-center py-8">
                  <Loader2 className="w-6 h-6 animate-spin text-green-600" />
                </div>
              ) : subtasks.length === 0 ? (
                <div className="text-center py-6 text-gray-500">
                  <ListTodo className="w-10 h-10 mx-auto mb-2 text-gray-300" />
                  <p className="text-sm">サブタスクはありません</p>
                </div>
              ) : (
                <div className="space-y-2">
                  {subtasks.map((subtask) => (
                    <div
                      key={subtask.id}
                      className={`flex items-start gap-3 p-3 rounded-lg border transition-colors ${
                        removingSubtaskIds.has(subtask.id) ? 'animate-subtask-exit pointer-events-none' : 'animate-pin-appear'
                      } ${
                        subtask.completed ? 'bg-gray-50 border-gray-200' : 'bg-white border-gray-200'
                      }`}
                    >
                      <button
                        onClick={() => handleToggleSubtask(subtask)}
                        className="flex-shrink-0 mt-0.5"
                      >
                        {subtask.completed ? (
                          <CheckSquare className="w-5 h-5 text-green-600" />
                        ) : (
                          <Square className="w-5 h-5 text-gray-400 hover:text-green-500" />
                        )}
                      </button>
                      <div className="flex-1 min-w-0">
                        <p className={`text-sm ${subtask.completed ? 'text-gray-500 line-through' : 'text-gray-900'}`}>
                          {subtask.title}
                        </p>
                        {subtask.description && (
                          <p className={`text-xs mt-1 ${subtask.completed ? 'text-gray-400' : 'text-gray-500'}`}>
                            {subtask.description}
                          </p>
                        )}
                      </div>
                      <button
                        onClick={() => {
                          setDeleteSubtaskTarget(subtask);
                          setShowDeleteSubtaskConfirm(true);
                        }}
                        className="flex-shrink-0 p-1 text-gray-400 hover:text-red-500 transition-colors"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
          )}

          {/* コメントセクション */}
          <div className="bg-white">
            {/* コメントヘッダー */}
            <div className="px-4 sm:px-6 py-3 border-b border-gray-200">
              <h2 className="text-gray-900 flex items-center gap-2">
                <MessageCircle className="w-5 h-5" />
                コメント ({comments.length})
              </h2>
            </div>

            {/* コメント一覧 */}
            <div className="px-4 sm:px-6 py-4 space-y-4">
            {loadingComments ? (
              <div className="flex items-center justify-center py-8">
                <Loader2 className="w-6 h-6 animate-spin text-indigo-600" />
              </div>
            ) : comments.length === 0 ? (
              <div className="text-center py-8 text-gray-500">
                <MessageCircle className="w-12 h-12 mx-auto mb-2 text-gray-300" />
                <p>まだコメントがありません</p>
                <p className="text-sm">最初のコメントを投稿しましょう</p>
              </div>
            ) : (
              comments.map((comment) => {
                // 文字数に応じて最大幅を調整
                const contentLength = comment.content.length;
                const hasNewline = comment.content.includes('\n');
                const maxWidthClass = hasNewline || contentLength > 50
                  ? 'max-w-[80%]'
                  : contentLength > 20
                    ? 'max-w-[60%]'
                    : 'max-w-fit';

                return (
                <div
                  key={comment.id}
                  className={`flex ${comment.isOwn ? 'justify-end' : 'justify-start'}`}
                >
                  <div className={`${maxWidthClass} ${comment.isOwn ? 'order-2' : 'order-1'}`}>
                    {/* ユーザー名と時間 */}
                    <div className={`flex items-center gap-2 mb-1 text-xs text-gray-500 ${comment.isOwn ? 'justify-end' : 'justify-start'}`}>
                      <span className="font-medium">{comment.userName}</span>
                      <span>{formatDateTime(comment.created_at)}</span>
                      {comment.updated_at !== comment.created_at && (
                        <span className="text-gray-400">(編集済み)</span>
                      )}
                    </div>

                    {/* コメント本文 */}
                    {editingCommentId === comment.id ? (
                      <div className="space-y-2">
                        <textarea
                          value={editingContent}
                          onChange={(e) => setEditingContent(e.target.value)}
                          className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm"
                          rows={3}
                        />
                        <div className="flex gap-2">
                          <button
                            onClick={() => handleEditComment(comment.id)}
                            className="px-3 py-1 bg-blue-500 text-white rounded text-sm hover:bg-blue-600"
                          >
                            保存
                          </button>
                          <button
                            onClick={() => {
                              setEditingCommentId(null);
                              setEditingContent('');
                            }}
                            className="px-3 py-1 bg-gray-200 text-gray-700 rounded text-sm hover:bg-gray-300"
                          >
                            キャンセル
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div
                        className={`rounded-2xl px-4 py-2 inline-block ${
                          comment.isOwn
                            ? 'bg-blue-500 text-white rounded-tr-sm'
                            : 'bg-gray-100 text-gray-900 rounded-tl-sm'
                        }`}
                      >
                        <p className="whitespace-pre-wrap text-sm break-words">{comment.content}</p>
                      </div>
                    )}

                    {/* アクションボタン */}
                    {(comment.isOwn || currentUserRole === 'admin') && editingCommentId !== comment.id && (
                      <div className={`flex gap-2 mt-1 ${comment.isOwn ? 'justify-end' : 'justify-start'}`}>
                        {comment.isOwn && (
                          <button
                            onClick={() => {
                              setEditingCommentId(comment.id);
                              setEditingContent(comment.content);
                            }}
                            className="text-xs text-gray-400 hover:text-blue-500 flex items-center gap-1"
                          >
                            <Pencil className="w-3 h-3" />
                            編集
                          </button>
                        )}
                        <button
                          onClick={() => {
                            setDeleteCommentTarget(comment);
                            setShowDeleteCommentConfirm(true);
                          }}
                          className="text-xs text-gray-400 hover:text-red-500 flex items-center gap-1"
                        >
                          <Trash2 className="w-3 h-3" />
                          削除
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
              })
            )}
              <div ref={commentsEndRef} />
            </div>
          </div>
        </div>
      </div>

      {/* コメント入力 - 画面下部に固定 */}
      <div className="flex-shrink-0 bg-white border-t border-gray-200 px-4 sm:px-6 py-4">
        <div className="max-w-4xl mx-auto flex gap-3">
          <textarea
            value={newComment}
            onChange={(e) => setNewComment(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                handleSendComment();
              }
            }}
            placeholder="コメントを入力... (Enter で送信、Shift+Enter で改行)"
            className="flex-1 px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 resize-none"
            rows={2}
          />
          <button
            onClick={handleSendComment}
            disabled={!newComment.trim() || sendingComment}
            className="px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
          >
            {sendingComment ? (
              <Loader2 className="w-5 h-5 animate-spin" />
            ) : (
              <Send className="w-5 h-5" />
            )}
          </button>
        </div>
      </div>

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

      {/* 編集履歴モーダル */}
      {showHistoryModal && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black bg-opacity-50" onClick={() => setShowHistoryModal(false)} />
          <div className="bg-white rounded-2xl shadow-2xl max-w-2xl w-full max-h-[80vh] overflow-hidden relative z-10">
            <div className="flex items-center justify-between p-4 border-b border-gray-200">
              <h3 className="text-lg font-semibold text-gray-900 flex items-center gap-2">
                <History className="w-5 h-5" />
                編集履歴
              </h3>
              <button
                onClick={() => setShowHistoryModal(false)}
                className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
              >
                <X className="w-5 h-5 text-gray-600" />
              </button>
            </div>
            <div className="p-4 overflow-y-auto max-h-[calc(80vh-80px)]">
              {loadingHistory ? (
                <div className="flex items-center justify-center py-8">
                  <Loader2 className="w-6 h-6 animate-spin text-indigo-600" />
                </div>
              ) : history.length === 0 ? (
                <div className="text-center py-8 text-gray-500">
                  <History className="w-12 h-12 mx-auto mb-2 text-gray-300" />
                  <p>編集履歴がありません</p>
                </div>
              ) : (
                <div className="space-y-3">
                  {history.map((item) => (
                    <div key={item.id} className="p-3 bg-gray-50 rounded-lg">
                      <div className="flex items-center justify-between mb-2">
                        <span className="font-medium text-gray-900">{item.userName}</span>
                        <span className="text-sm text-gray-500">
                          {new Date(item.changedAt).toLocaleString('ja-JP', {
                            year: 'numeric',
                            month: '2-digit',
                            day: '2-digit',
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </span>
                      </div>
                      <div className="text-sm text-gray-700">
                        {item.action === 'create' ? (
                          <span className="text-green-600">タスクを作成しました</span>
                        ) : item.action === 'status_change' ? (
                          <span>
                            ステータスを変更:
                            <span className="line-through text-gray-400 mx-1">{item.oldValue === 'true' ? '完了' : '未完了'}</span>
                            →
                            <span className="font-medium text-blue-600 ml-1">{item.newValue === 'true' ? '完了' : '未完了'}</span>
                          </span>
                        ) : (
                          <span>
                            {item.field === 'title' && 'タイトル'}
                            {item.field === 'description' && '説明'}
                            {item.field === 'due_date' && '期限'}
                            {item.field === 'location' && '場所'}
                            {item.field === 'assignees' && '担当者'}
                            {item.field === 'completed' && '完了状態'}
                            を変更:
                            <span className="line-through text-gray-400 mx-1">{item.oldValue || '（なし）'}</span>
                            →
                            <span className="font-medium text-blue-600 ml-1">{item.newValue || '（なし）'}</span>
                          </span>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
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

