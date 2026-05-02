import React, { useState, useEffect, useRef } from 'react';
import { Plus, X, User, Calendar, Trash2, MapPin, Loader2, Folder, Tag, ArrowLeft, Send, MessageCircle, Pencil, CheckCircle, Clock, Edit2, Users, ListTodo, Square, CheckSquare, History, Building2 } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { ConfirmDialog } from './ConfirmDialog';
import { useMemberFilter } from './MemberFilterBar';

interface Assignee {
  id: string;
  name: string;
}

interface Category {
  id: string;
  name: string;
  color: string;
}

interface Project {
  id: string;
  title: string;
}

interface Todo {
  id: string;
  title: string;
  description: string;
  due_date: string | null;
  location: string;
  completed: boolean;
  created_by: string;
  createdByName: string;
  project_id: string | null;
  category_id: string | null;
  project: Project | null;
  category: Category | null;
  assignees: Assignee[];
  created_at: string;
  source_organization_id?: string;
  source_organization_name?: string;
}

interface TodoComment {
  id: string;
  todo_id: string;
  user_id: string;
  content: string;
  created_at: string;
  updated_at: string;
  userName: string;
  isOwn: boolean;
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

interface Member {
  id: string;
  name: string;
  role?: string;
  position?: string;
}

interface CrossOrgMemberGroup {
  organizationName: string;
  members: Member[];
}

interface TodoListProps {
  organizationName: string;
  organizationId: string;
  organizationMembers: Member[];
  crossOrgMemberGroups?: CrossOrgMemberGroup[];
  currentUserId: string;
  currentUserRole: 'admin' | 'member';
  initialSelectedTodoId?: string;
  onClearSelection?: () => void;
  onTaskDetailOpen?: (taskId: string) => void;
}

export function TodoList({
  organizationName,
  organizationId,
  organizationMembers,
  crossOrgMemberGroups = [],
  currentUserId,
  currentUserRole,
  initialSelectedTodoId,
  onClearSelection,
  onTaskDetailOpen
}: TodoListProps) {
  // メンバー絞り込み（部門・役職）— インライン編集フォームで使用
  const editFilter = useMemberFilter({ organizationId, organizationName, members: organizationMembers });
  const [todos, setTodos] = useState<Todo[]>([]);
  const [assignedTodos, setAssignedTodos] = useState<Todo[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [showAddModal, setShowAddModal] = useState(false);
  const [showDetailModal, setShowDetailModal] = useState(false);
  const [showAddCategoryModal, setShowAddCategoryModal] = useState(false);
  const [selectedTodo, setSelectedTodo] = useState<Todo | null>(null);
  const [viewMode, setViewMode] = useState<'my' | 'assigned'>('my');
  const [filterType, setFilterType] = useState<'all' | 'project' | 'category'>('all');
  const [filterValue, setFilterValue] = useState<string | null>(null);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ type: 'todo' | 'category'; id: string; name: string } | null>(null);
  const supabase = createClient();

  // プロジェクト一覧取得
  const fetchProjects = async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/projects/${organizationId}`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        setProjects(result.projects?.map((p: { id: string; title: string }) => ({
          id: p.id,
          title: p.title,
        })) || []);
      }
    } catch (error) {
      console.error('Failed to fetch projects:', error);
    }
  };

  // カテゴリ一覧取得
  const fetchCategories = async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/todos/${organizationId}/categories`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      console.log('Categories API response:', response.status, result);
      if (response.ok && result.success) {
        setCategories(result.categories || []);
      } else {
        console.error('Categories fetch error:', result.error);
      }
    } catch (error) {
      console.error('Failed to fetch categories:', error);
    }
  };

  // Todo一覧取得（自分のタスク）
  const fetchTodos = async () => {
    try {
      setLoading(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      // 自分のタスクを取得
      const myResponse = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/todos/${organizationId}?filter=my`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const myResult = await myResponse.json();
      if (myResponse.ok && myResult.success) {
        setTodos(myResult.todos || []);
      } else {
        console.error('My todos fetch error:', myResult.error);
      }

      // 割り当て済みタスクを取得
      const assignedResponse = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/todos/${organizationId}?filter=assigned`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const assignedResult = await assignedResponse.json();
      if (assignedResponse.ok && assignedResult.success) {
        setAssignedTodos(assignedResult.todos || []);
      } else {
        console.error('Assigned todos fetch error:', assignedResult.error);
      }
    } catch (error) {
      console.error('Failed to fetch todos:', error);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchProjects();
    fetchCategories();
    fetchTodos();
  }, [organizationId]);

  // 初期選択タスクがある場合は自動的に詳細画面を開く
  useEffect(() => {
    if (initialSelectedTodoId && !loading) {
      const allTodos = [...todos, ...assignedTodos];
      const todoToSelect = allTodos.find(t => t.id === initialSelectedTodoId);
      if (todoToSelect) {
        setSelectedTodo(todoToSelect);
        setShowDetailModal(true);
        onTaskDetailOpen?.(todoToSelect.id);
      }
    }
  }, [initialSelectedTodoId, loading, todos, assignedTodos]);

  // Todo作成
  const createTodo = async (todoData: {
    title: string;
    description: string;
    dueDate: string;
    location: string;
    assigneeIds: string[];
    projectId: string | null;
    categoryId: string | null;
  }) => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return false;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/todos/${organizationId}`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(todoData),
        }
      );

      const result = await response.json();
      console.log('Create todo API response:', response.status, result);
      if (response.ok && result.success) {
        await fetchTodos();
        return true;
      } else {
        console.error('Create todo error:', result);
        alert(result.error || 'タスクの作成に失敗しました');
        return false;
      }
    } catch (error) {
      console.error('Failed to create todo:', error);
      alert('タスクの作成に失敗しました');
      return false;
    }
  };

  // Todo完了状態のトグル（最適化UI）
  const toggleTodoComplete = async (todoId: string, completed: boolean) => {
    // 即座にローカルステートを更新（両方のリストを更新）
    setTodos(prevTodos => prevTodos.map(todo =>
      todo.id === todoId ? { ...todo, completed } : todo
    ));
    setAssignedTodos(prevTodos => prevTodos.map(todo =>
      todo.id === todoId ? { ...todo, completed } : todo
    ));

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        // ロールバック
        setTodos(prevTodos => prevTodos.map(todo =>
          todo.id === todoId ? { ...todo, completed: !completed } : todo
        ));
        setAssignedTodos(prevTodos => prevTodos.map(todo =>
          todo.id === todoId ? { ...todo, completed: !completed } : todo
        ));
        return false;
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/todos/${organizationId}/${todoId}`,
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
        // ロールバック
        setTodos(prevTodos => prevTodos.map(todo =>
          todo.id === todoId ? { ...todo, completed: !completed } : todo
        ));
        setAssignedTodos(prevTodos => prevTodos.map(todo =>
          todo.id === todoId ? { ...todo, completed: !completed } : todo
        ));
        return false;
      }
      return true;
    } catch (error) {
      console.error('Failed to toggle todo:', error);
      // ロールバック
      setTodos(prevTodos => prevTodos.map(todo =>
        todo.id === todoId ? { ...todo, completed: !completed } : todo
      ));
      setAssignedTodos(prevTodos => prevTodos.map(todo =>
        todo.id === todoId ? { ...todo, completed: !completed } : todo
      ));
      return false;
    }
  };

  // Todo削除
  const deleteTodo = async (todoId: string) => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return false;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/todos/${organizationId}/${todoId}`,
        {
          method: 'DELETE',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        await fetchTodos();
        return true;
      } else {
        alert(result.error || 'タスクの削除に失敗しました');
        return false;
      }
    } catch (error) {
      console.error('Failed to delete todo:', error);
      alert('タスクの削除に失敗しました');
      return false;
    }
  };

  // カテゴリ作成
  const createCategory = async (name: string, color: string) => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return false;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/todos/${organizationId}/categories`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ name, color }),
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        await fetchCategories();
        return true;
      } else {
        alert(result.error || 'カテゴリの作成に失敗しました');
        return false;
      }
    } catch (error) {
      console.error('Failed to create category:', error);
      alert('カテゴリの作成に失敗しました');
      return false;
    }
  };

  // カテゴリ削除
  const deleteCategory = async (categoryId: string) => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return false;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/todos/${organizationId}/categories/${categoryId}`,
        {
          method: 'DELETE',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        await fetchCategories();
        if (filterType === 'category' && filterValue === categoryId) {
          setFilterType('all');
          setFilterValue(null);
        }
        return true;
      } else {
        alert(result.error || 'カテゴリの削除に失敗しました');
        return false;
      }
    } catch (error) {
      console.error('Failed to delete category:', error);
      alert('カテゴリの削除に失敗しました');
      return false;
    }
  };

  const handleDeleteConfirm = async () => {
    if (!deleteTarget) return;

    if (deleteTarget.type === 'todo') {
      await deleteTodo(deleteTarget.id);
    } else if (deleteTarget.type === 'category') {
      await deleteCategory(deleteTarget.id);
    }

    setShowDeleteConfirm(false);
    setDeleteTarget(null);
    setShowDetailModal(false);
  };

  // 表示するタスクリストを選択
  const baseTodos = viewMode === 'assigned' ? assignedTodos : todos;

  // フィルタリング
  const filteredTodos = baseTodos.filter(todo => {
    if (filterType === 'all') return true;
    if (filterType === 'project') {
      if (filterValue === 'none') return !todo.project_id;
      return todo.project_id === filterValue;
    }
    if (filterType === 'category') {
      if (filterValue === 'none') return !todo.category_id;
      return todo.category_id === filterValue;
    }
    return true;
  });

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <div className="text-center">
          <Loader2 className="w-8 h-8 animate-spin text-green-600 mx-auto mb-2" />
          <p className="text-gray-600">タスクを読み込み中...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* ヘッダー */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h2 className="text-gray-900 mb-1">Todoリスト</h2>
          <p className="text-gray-600">{organizationName}のタスク管理</p>
        </div>
        <button
          onClick={() => setShowAddModal(true)}
          className="inline-flex items-center gap-2 px-4 py-2 bg-gradient-to-r from-green-500 to-emerald-600 text-white rounded-lg hover:from-green-600 hover:to-emerald-700 transition-all shadow-md"
        >
          <Plus className="w-5 h-5" />
          新しいタスク
        </button>
      </div>

      {/* タブ切り替え */}
      <div className="bg-white rounded-2xl shadow-lg p-1 flex">
        <button
          onClick={() => {
            setViewMode('my');
            setFilterType('all');
            setFilterValue(null);
          }}
          className={`flex-1 px-4 py-3 rounded-xl text-sm font-medium transition-colors flex items-center justify-center gap-2 ${
            viewMode === 'my'
              ? 'bg-blue-500 text-white shadow-md'
              : 'text-gray-600 hover:bg-gray-100'
          }`}
        >
          <User className="w-4 h-4" />
          自分のタスク
          {todos.length > 0 && (
            <span className={`px-2 py-0.5 rounded-full text-xs ${
              viewMode === 'my' ? 'bg-white/20' : 'bg-gray-200'
            }`}>
              {todos.length}
            </span>
          )}
        </button>
        <button
          onClick={() => {
            setViewMode('assigned');
            setFilterType('all');
            setFilterValue(null);
          }}
          className={`flex-1 px-4 py-3 rounded-xl text-sm font-medium transition-colors flex items-center justify-center gap-2 ${
            viewMode === 'assigned'
              ? 'bg-blue-500 text-white shadow-md'
              : 'text-gray-600 hover:bg-gray-100'
          }`}
        >
          <Users className="w-4 h-4" />
          割り当て済み
          {assignedTodos.length > 0 && (
            <span className={`px-2 py-0.5 rounded-full text-xs ${
              viewMode === 'assigned' ? 'bg-white/20' : 'bg-gray-200'
            }`}>
              {assignedTodos.length}
            </span>
          )}
        </button>
      </div>

      {/* フィルター */}
      <div className="bg-white rounded-2xl shadow-lg p-3 sm:p-4">
        {/* モバイル: セレクトボックス */}
        <div className="sm:hidden space-y-3">
          <div className="flex gap-2">
            <select
              value={filterType === 'all' ? 'all' : `${filterType}:${filterValue || 'none'}`}
              onChange={(e) => {
                const val = e.target.value;
                if (val === 'all') {
                  setFilterType('all');
                  setFilterValue(null);
                } else {
                  const [type, id] = val.split(':');
                  setFilterType(type as 'project' | 'category');
                  setFilterValue(id);
                }
              }}
              className="flex-1 px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              <option value="all">すべて</option>
              <optgroup label="プロジェクト">
                {projects.map(project => (
                  <option key={project.id} value={`project:${project.id}`}>
                    {project.title}
                  </option>
                ))}
              </optgroup>
              <optgroup label="カテゴリ">
                <option value="category:none">カテゴリなし</option>
                {categories.map(category => (
                  <option key={category.id} value={`category:${category.id}`}>
                    {category.name}
                  </option>
                ))}
              </optgroup>
            </select>
            <button
              onClick={() => setShowAddCategoryModal(true)}
              className="p-2 rounded-lg text-gray-500 hover:bg-gray-100 transition-colors border border-gray-300"
              title="カテゴリを追加"
            >
              <Plus className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* PC: ボタン形式 */}
        <div className="hidden sm:flex flex-wrap gap-2 items-center">
          {/* すべて */}
          <button
            onClick={() => {
              setFilterType('all');
              setFilterValue(null);
            }}
            className={`px-4 py-2 rounded-lg text-sm transition-colors ${
              filterType === 'all'
                ? 'bg-blue-500 text-white'
                : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
            }`}
          >
            すべて
          </button>

          {/* プロジェクト別 */}
          <div className="flex items-center gap-1">
            <span className="text-gray-500 text-sm px-2">|</span>
            <Folder className="w-4 h-4 text-gray-500" />
          </div>
          {projects.map(project => (
            <button
              key={project.id}
              onClick={() => {
                setFilterType('project');
                setFilterValue(project.id);
              }}
              className={`px-3 py-2 rounded-lg text-sm transition-colors truncate max-w-[150px] ${
                filterType === 'project' && filterValue === project.id
                  ? 'bg-blue-500 text-white'
                  : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
              }`}
              title={project.title}
            >
              {project.title}
            </button>
          ))}

          {/* カテゴリ別 */}
          <div className="flex items-center gap-1">
            <span className="text-gray-500 text-sm px-2">|</span>
            <Tag className="w-4 h-4 text-gray-500" />
          </div>
          <button
            onClick={() => {
              setFilterType('category');
              setFilterValue('none');
            }}
            className={`px-3 py-2 rounded-lg text-sm transition-colors ${
              filterType === 'category' && filterValue === 'none'
                ? 'bg-blue-500 text-white'
                : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
            }`}
          >
            カテゴリなし
          </button>
          {categories.map(category => (
            <button
              key={category.id}
              onClick={() => {
                setFilterType('category');
                setFilterValue(category.id);
              }}
              className={`px-3 py-2 rounded-lg text-sm transition-colors truncate max-w-[150px] ${
                filterType === 'category' && filterValue === category.id
                  ? 'bg-blue-500 text-white'
                  : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
              }`}
              title={category.name}
            >
              {category.name}
            </button>
          ))}

          {/* カテゴリ追加ボタン */}
          <button
            onClick={() => setShowAddCategoryModal(true)}
            className="p-2 rounded-lg text-gray-500 hover:bg-gray-100 transition-colors"
            title="カテゴリを追加"
          >
            <Plus className="w-5 h-5" />
          </button>
        </div>
      </div>

      {/* Todoリスト */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <div className="space-y-3">
          {filteredTodos.length === 0 ? (
            <div className="text-center py-12">
              <div className="inline-flex items-center justify-center w-16 h-16 bg-gray-100 rounded-full mb-4">
                {viewMode === 'assigned' ? (
                  <Users className="w-8 h-8 text-gray-400" />
                ) : (
                  <CheckCircle className="w-8 h-8 text-gray-400" />
                )}
              </div>
              <p className="text-gray-600">
                {viewMode === 'assigned'
                  ? '他のメンバーに割り当てたタスクはありません'
                  : 'タスクがありません'
                }
              </p>
              {viewMode === 'assigned' && (
                <p className="text-gray-400 text-sm mt-1">
                  自分を担当者から外してタスクを作成すると、ここに表示されます
                </p>
              )}
            </div>
          ) : (
            filteredTodos.map(todo => (
              <div
                key={todo.id}
                className={`flex items-center gap-3 p-4 rounded-lg cursor-pointer transition-all duration-300 ${
                  todo.completed
                    ? 'bg-green-50 hover:bg-green-100'
                    : 'bg-gray-50 hover:bg-gray-100'
                }`}
                onClick={() => {
                  setSelectedTodo(todo);
                  setShowDetailModal(true);
                  onTaskDetailOpen?.(todo.id);
                }}
              >
                <input
                  type="checkbox"
                  checked={todo.completed}
                  onChange={(e) => {
                    e.stopPropagation();
                    toggleTodoComplete(todo.id, !todo.completed);
                  }}
                  onClick={(e) => e.stopPropagation()}
                  className="w-5 h-5 text-blue-600 bg-white border-2 border-gray-300 rounded focus:ring-2 focus:ring-blue-500 focus:ring-offset-0 checked:bg-blue-600 checked:border-blue-600 transition-all duration-200 cursor-pointer"
                />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 mb-1">
                    <p className={`text-sm transition-all duration-300 ${
                      todo.completed
                        ? 'line-through text-gray-400'
                        : 'text-gray-900'
                    }`}>
                      {todo.title}
                    </p>
                    {todo.category && (
                      <span className={`px-2 py-0.5 rounded-full text-xs text-white ${todo.category.color}`}>
                        {todo.category.name}
                      </span>
                    )}
                    {todo.source_organization_name && (
                      <span className="px-2 py-0.5 rounded-full text-xs bg-purple-100 text-purple-700 flex items-center gap-1">
                        <Building2 className="w-3 h-3" />
                        {todo.source_organization_name}
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-3 text-xs text-gray-500">
                    {todo.project && (
                      <span className="flex items-center gap-1">
                        <Folder className="w-3 h-3" />
                        {todo.project.title}
                      </span>
                    )}
                    {todo.assignees.length > 0 && (
                      <span className="flex items-center gap-1">
                        <User className="w-3 h-3" />
                        {todo.assignees.map(a => a.name).join(', ')}
                      </span>
                    )}
                    {todo.due_date && (
                      <span className="flex items-center gap-1">
                        <Calendar className="w-3 h-3" />
                        {todo.due_date.split('T')[0]}
                      </span>
                    )}
                    {todo.location && (
                      <span className="flex items-center gap-1">
                        <MapPin className="w-3 h-3" />
                        {todo.location}
                      </span>
                    )}
                  </div>
                </div>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    setDeleteTarget({
                      type: 'todo',
                      id: todo.id,
                      name: todo.title
                    });
                    setShowDeleteConfirm(true);
                  }}
                  className="p-1 text-gray-400 hover:text-red-600 transition-colors"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            ))
          )}
        </div>
      </div>

      {/* タスク追加モーダル */}
      {showAddModal && (
        <TodoModal
          mode="create"
          organizationId={organizationId}
          organizationName={organizationName}
          organizationMembers={organizationMembers}
          crossOrgMemberGroups={crossOrgMemberGroups}
          projects={projects}
          categories={categories}
          currentUserId={currentUserId}
          onClose={() => setShowAddModal(false)}
          onSave={async (data) => {
            const success = await createTodo(data);
            if (success) {
              setShowAddModal(false);
            }
          }}
        />
      )}

      {/* カテゴリ追加モーダル */}
      {showAddCategoryModal && (
        <CategoryModal
          onClose={() => setShowAddCategoryModal(false)}
          onSave={async (name, color) => {
            const success = await createCategory(name, color);
            if (success) {
              setShowAddCategoryModal(false);
            }
          }}
          onDelete={(categoryId, categoryName) => {
            setDeleteTarget({
              type: 'category',
              id: categoryId,
              name: categoryName
            });
            setShowDeleteConfirm(true);
          }}
          categories={categories}
        />
      )}

      {/* タスク詳細モーダル */}
      {showDetailModal && selectedTodo && (
        <TodoDetailView
          todo={selectedTodo}
          organizationId={organizationId}
          organizationMembers={organizationMembers}
          projects={projects}
          categories={categories}
          currentUserId={currentUserId}
          currentUserRole={currentUserRole}
          onClose={() => {
            setShowDetailModal(false);
            setSelectedTodo(null);
            fetchTodos();
            onClearSelection?.();
          }}
          onDelete={deleteTodo}
        />
      )}

      {/* 削除確認ダイアログ */}
      <ConfirmDialog
        isOpen={showDeleteConfirm}
        title={deleteTarget?.type === 'todo' ? 'タスクの削除' : 'カテゴリの削除'}
        message={`「${deleteTarget?.name}」を削除してもよろしいですか？`}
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

// タスク追加モーダル
interface TodoModalProps {
  mode: 'create' | 'edit';
  todo?: Todo;
  organizationId: string;
  organizationName: string;
  organizationMembers: Member[];
  crossOrgMemberGroups?: CrossOrgMemberGroup[];
  projects: Project[];
  categories: Category[];
  currentUserId: string;
  onClose: () => void;
  onSave: (data: {
    title: string;
    description: string;
    dueDate: string;
    location: string;
    assigneeIds: string[];
    projectId: string | null;
    categoryId: string | null;
  }) => Promise<void>;
}

function TodoModal({ mode, todo, organizationId, organizationName, organizationMembers, crossOrgMemberGroups = [], projects, categories, currentUserId, onClose, onSave }: TodoModalProps) {
  const { filterMember, FilterBar } = useMemberFilter({ organizationId, organizationName, members: organizationMembers });
  const [title, setTitle] = useState(todo?.title || '');
  const [description, setDescription] = useState(todo?.description || '');
  const [dueDate, setDueDate] = useState(todo?.due_date || '');
  const [location, setLocation] = useState(todo?.location || '');
  const [selectedAssignees, setSelectedAssignees] = useState<string[]>(
    mode === 'edit' ? (todo?.assignees.map(a => a.id) || []) : [currentUserId]
  );
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(todo?.project_id || null);
  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>(todo?.category_id || null);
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
      dueDate,
      location,
      assigneeIds: selectedAssignees,
      projectId: selectedProjectId,
      categoryId: selectedCategoryId,
    });
    setSaving(false);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4">
      <div className="absolute inset-0 bg-black bg-opacity-50" onClick={onClose} />
      <div className="bg-white rounded-t-2xl sm:rounded-2xl shadow-2xl w-full sm:max-w-2xl max-h-[90vh] overflow-y-auto relative z-10 p-4 sm:p-6">
        <div className="flex items-center justify-between mb-4 sm:mb-6">
          <h3 className="text-gray-900 text-base sm:text-lg font-medium">{mode === 'create' ? '新しいタスク' : 'タスク編集'}</h3>
          <button
            onClick={onClose}
            className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
          >
            <X className="w-5 h-5 text-gray-600" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3 sm:space-y-4">
          <div>
            <label className="block text-gray-700 text-sm sm:text-base mb-1.5 sm:mb-2">タイトル *</label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="w-full px-3 sm:px-4 py-2 text-sm sm:text-base border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500"
              placeholder="タスク名を入力"
              required
            />
          </div>

          <div>
            <label className="block text-gray-700 text-sm sm:text-base mb-1.5 sm:mb-2">説明</label>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="w-full px-3 sm:px-4 py-2 text-sm sm:text-base border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500 min-h-[80px] sm:min-h-[100px]"
              placeholder="タスクの詳細を入力"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4">
            <div>
              <label className="block text-gray-700 text-sm sm:text-base mb-1.5 sm:mb-2">対応案件</label>
              <select
                value={selectedProjectId || ''}
                onChange={(e) => setSelectedProjectId(e.target.value || null)}
                className="w-full px-3 sm:px-4 py-2 text-sm sm:text-base border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500"
              >
                <option value="">未選択</option>
                {projects.map(project => (
                  <option key={project.id} value={project.id}>
                    {project.title}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-gray-700 text-sm sm:text-base mb-1.5 sm:mb-2">カテゴリ</label>
              <select
                value={selectedCategoryId || ''}
                onChange={(e) => setSelectedCategoryId(e.target.value || null)}
                className="w-full px-3 sm:px-4 py-2 text-sm sm:text-base border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500"
              >
                <option value="">未選択</option>
                {categories.map(category => (
                  <option key={category.id} value={category.id}>
                    {category.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4">
            <div>
              <label className="block text-gray-700 text-sm sm:text-base mb-1.5 sm:mb-2">期限</label>
              <input
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
                className="w-[60%] px-2 sm:px-3 py-1.5 text-sm text-center border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500"
              />
            </div>

            <div>
              <label className="block text-gray-700 text-sm sm:text-base mb-1.5 sm:mb-2">場所</label>
              <input
                type="text"
                value={location}
                onChange={(e) => setLocation(e.target.value)}
                className="w-full px-3 sm:px-4 py-2 text-sm sm:text-base border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500"
                placeholder="場所を入力"
              />
            </div>
          </div>

          <div>
            <label className="block text-gray-700 text-sm sm:text-base mb-1.5 sm:mb-2 flex items-center gap-2">
              <User className="w-4 h-4" />
              担当者 *（複数選択可）
            </label>
            {crossOrgMemberGroups.length > 0 && (
              <div className="flex gap-2 mb-2">
                <button type="button" onClick={() => setShowCrossOrg(false)} className={`px-3 py-1 text-xs rounded-full transition-colors ${!showCrossOrg ? 'bg-green-600 text-white' : 'bg-gray-100 text-gray-600'}`}>自団体</button>
                <button type="button" onClick={() => setShowCrossOrg(true)} className={`px-3 py-1 text-xs rounded-full transition-colors flex items-center gap-1 ${showCrossOrg ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-600'}`}>
                  <Building2 className="w-3 h-3" />他団体
                </button>
              </div>
            )}
            {!showCrossOrg && <FilterBar />}
            <div className={`border rounded-lg p-3 sm:p-4 max-h-36 sm:max-h-48 overflow-y-auto ${selectedAssignees.length === 0 ? 'border-red-300' : 'border-gray-300'}`}>
              {!showCrossOrg ? (
                organizationMembers.filter(filterMember).map((member) => (
                  <label key={member.id} className="flex items-center py-1.5 sm:py-2 hover:bg-gray-50 cursor-pointer rounded px-2">
                    <input type="checkbox" checked={selectedAssignees.includes(member.id)} onChange={() => toggleAssignee(member.id)} className="w-4 h-4 text-green-600 rounded focus:ring-2 focus:ring-green-500" />
                    <span className="ml-3 text-gray-700 text-sm sm:text-base">{member.name}</span>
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
                      <label key={member.id} className="flex items-center py-1.5 sm:py-2 hover:bg-gray-50 cursor-pointer rounded px-2">
                        <input type="checkbox" checked={selectedAssignees.includes(member.id)} onChange={() => toggleAssignee(member.id)} className="w-4 h-4 text-green-600 rounded focus:ring-2 focus:ring-green-500" />
                        <span className="ml-3 text-gray-700 text-sm sm:text-base">{member.name}</span>
                      </label>
                    ))}
                  </div>
                ))
              )}
            </div>
            {selectedAssignees.length === 0 ? (
              <div className="mt-1.5 sm:mt-2 text-red-600 text-xs sm:text-sm">
                担当者を1人以上選択してください
              </div>
            ) : (
              <div className="mt-1.5 sm:mt-2 text-gray-600 text-xs sm:text-sm">
                選択中: {selectedAssignees.length}名
              </div>
            )}
            {mode === 'create' && selectedAssignees.length > 0 && !selectedAssignees.includes(currentUserId) && (
              <div className="mt-2 sm:mt-3 p-2 sm:p-3 bg-yellow-50 border border-yellow-200 rounded-lg">
                <p className="text-yellow-800 text-xs sm:text-sm">
                  ⚠️ 自分が担当者に含まれていないため、このタスクはあなたのTodoリストには表示されません。
                </p>
                <p className="text-yellow-700 text-[10px] sm:text-xs mt-1">
                  選択した担当者のTodoリストに表示されます。
                </p>
              </div>
            )}
          </div>

          <div className="flex gap-2 sm:gap-3 pt-3 sm:pt-4">
            <button
              type="button"
              onClick={onClose}
              className="flex-1 px-4 py-2 text-sm sm:text-base border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors"
            >
              キャンセル
            </button>
            <button
              type="submit"
              disabled={saving || selectedAssignees.length === 0}
              className="flex-1 px-4 py-2 text-sm sm:text-base bg-gradient-to-r from-green-500 to-emerald-600 text-white rounded-lg hover:from-green-600 hover:to-emerald-700 transition-all disabled:opacity-50"
            >
              {saving ? (
                <span className="flex items-center justify-center gap-2">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span className="hidden sm:inline">保存中...</span>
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

// カテゴリ管理モーダル
interface CategoryModalProps {
  onClose: () => void;
  onSave: (name: string, color: string) => Promise<void>;
  onDelete: (categoryId: string, categoryName: string) => void;
  categories: Category[];
}

function CategoryModal({ onClose, onSave, onDelete, categories }: CategoryModalProps) {
  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;

    setSaving(true);
    await onSave(name, 'bg-blue-500');
    setName('');
    setSaving(false);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4">
      <div className="absolute inset-0 bg-black bg-opacity-50" onClick={onClose} />
      <div className="bg-white rounded-t-2xl sm:rounded-2xl shadow-2xl w-full sm:max-w-md max-h-[90vh] overflow-y-auto relative z-10 p-4 sm:p-6">
        <div className="flex items-center justify-between mb-4 sm:mb-6">
          <h3 className="text-gray-900 text-base sm:text-lg font-medium">カテゴリ管理</h3>
          <button
            onClick={onClose}
            className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
          >
            <X className="w-5 h-5 text-gray-600" />
          </button>
        </div>

        {/* 既存カテゴリ一覧 */}
        {categories.length > 0 && (
          <div className="mb-4 sm:mb-6">
            <h4 className="text-gray-700 text-sm mb-2 sm:mb-3">既存のカテゴリ</h4>
            <div className="space-y-2">
              {categories.map(category => (
                <div
                  key={category.id}
                  className="flex items-center justify-between p-2.5 sm:p-3 bg-gray-50 rounded-lg"
                >
                  <span className="text-gray-700 text-sm sm:text-base">{category.name}</span>
                  <button
                    onClick={() => onDelete(category.id, category.name)}
                    className="p-1 text-gray-400 hover:text-red-600 transition-colors"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* 新規カテゴリ追加 */}
        <form onSubmit={handleSubmit} className="space-y-3 sm:space-y-4">
          <h4 className="text-gray-700 text-sm">新しいカテゴリを追加</h4>
          <div>
            <label className="block text-gray-700 text-sm sm:text-base mb-1.5 sm:mb-2">カテゴリ名 *</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="w-full px-3 sm:px-4 py-2 text-sm sm:text-base border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500"
              placeholder="カテゴリ名を入力"
              required
            />
          </div>

          <div className="flex gap-2 sm:gap-3 pt-3 sm:pt-4">
            <button
              type="button"
              onClick={onClose}
              className="flex-1 px-4 py-2 text-sm sm:text-base border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors"
            >
              閉じる
            </button>
            <button
              type="submit"
              disabled={saving || !name.trim()}
              className="flex-1 px-4 py-2 text-sm sm:text-base bg-gradient-to-r from-green-500 to-emerald-600 text-white rounded-lg hover:from-green-600 hover:to-emerald-700 transition-all disabled:opacity-50"
            >
              {saving ? (
                <span className="flex items-center justify-center gap-2">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span className="hidden sm:inline">追加中...</span>
                </span>
              ) : (
                '追加'
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// タスク詳細全画面表示
interface TodoDetailViewProps {
  todo: Todo;
  organizationId: string;
  organizationMembers: Member[];
  projects: Project[];
  categories: Category[];
  currentUserId: string;
  currentUserRole: 'admin' | 'member';
  onClose: () => void;
  onDelete: (todoId: string) => Promise<boolean>;
}

function TodoDetailView({
  todo,
  organizationId,
  organizationMembers,
  projects,
  categories,
  currentUserId,
  currentUserRole,
  onClose,
  onDelete
}: TodoDetailViewProps) {
  const [currentTodo, setCurrentTodo] = useState<Todo>(todo);
  const [comments, setComments] = useState<TodoComment[]>([]);
  const [loadingComments, setLoadingComments] = useState(true);
  const [newComment, setNewComment] = useState('');
  const [sendingComment, setSendingComment] = useState(false);
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null);
  const [editingContent, setEditingContent] = useState('');
  const [showDeleteCommentConfirm, setShowDeleteCommentConfirm] = useState(false);
  const [deleteCommentTarget, setDeleteCommentTarget] = useState<TodoComment | null>(null);
  const [isEditingTodo, setIsEditingTodo] = useState(false);
  const [editTitle, setEditTitle] = useState(todo.title);
  const [editDescription, setEditDescription] = useState(todo.description || '');
  const [editDueDate, setEditDueDate] = useState(todo.due_date?.split('T')[0] || '');
  const [editLocation, setEditLocation] = useState(todo.location || '');
  const [editAssignees, setEditAssignees] = useState<string[]>(todo.assignees.map(a => a.id));
  const [editProjectId, setEditProjectId] = useState(todo.project?.id || '');
  const [editCategoryId, setEditCategoryId] = useState(todo.category?.id || '');
  const [savingTodo, setSavingTodo] = useState(false);
  const [showCrossOrgEdit, setShowCrossOrgEdit] = useState(false);
  const commentsEndRef = useRef<HTMLDivElement>(null);
  const supabase = createClient();

  // サブタスク関連state
  const [subtasks, setSubtasks] = useState<Subtask[]>([]);
  const [loadingSubtasks, setLoadingSubtasks] = useState(true);
  const [showAddSubtaskForm, setShowAddSubtaskForm] = useState(false);
  const [newSubtaskTitle, setNewSubtaskTitle] = useState('');
  const [newSubtaskDescription, setNewSubtaskDescription] = useState('');
  const [savingSubtask, setSavingSubtask] = useState(false);
  const [showDeleteSubtaskConfirm, setShowDeleteSubtaskConfirm] = useState(false);
  const [deleteSubtaskTarget, setDeleteSubtaskTarget] = useState<Subtask | null>(null);

  // タスク削除関連state
  const [showDeleteTodoConfirm, setShowDeleteTodoConfirm] = useState(false);
  const [deletingTodo, setDeletingTodo] = useState(false);

  // 編集履歴関連state
  const [showHistoryModal, setShowHistoryModal] = useState(false);
  const [history, setHistory] = useState<TaskHistory[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);

  // 編集履歴取得
  const fetchHistory = async () => {
    try {
      setLoadingHistory(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/todos/${organizationId}/${todo.id}/history`,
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

  // サブタスク取得
  const fetchSubtasks = async () => {
    try {
      setLoadingSubtasks(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/todos/${organizationId}/${todo.id}/subtasks`,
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
    if (!newSubtaskTitle.trim() || savingSubtask) return;

    setSavingSubtask(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/todos/${organizationId}/${todo.id}/subtasks`,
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
        alert(result.error || 'サブタスクの作成に失敗しました');
      }
    } catch (error) {
      console.error('Failed to create subtask:', error);
      alert('サブタスクの作成に失敗しました');
    } finally {
      setSavingSubtask(false);
    }
  };

  // サブタスク完了状態切り替え（楽観的UI更新）
  const handleToggleSubtask = async (subtask: Subtask) => {
    const newCompleted = !subtask.completed;

    // 即座にローカルステートを更新
    setSubtasks(prevSubtasks => prevSubtasks.map(s =>
      s.id === subtask.id ? { ...s, completed: newCompleted } : s
    ));

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        // ロールバック
        setSubtasks(prevSubtasks => prevSubtasks.map(s =>
          s.id === subtask.id ? { ...s, completed: !newCompleted } : s
        ));
        return;
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/todos/${organizationId}/${todo.id}/subtasks/${subtask.id}`,
        {
          method: 'PUT',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            completed: newCompleted,
          }),
        }
      );

      const result = await response.json();
      if (!response.ok || !result.success) {
        // ロールバック
        setSubtasks(prevSubtasks => prevSubtasks.map(s =>
          s.id === subtask.id ? { ...s, completed: !newCompleted } : s
        ));
        console.error('Failed to toggle subtask:', result.error);
      }
    } catch (error) {
      // ロールバック
      setSubtasks(prevSubtasks => prevSubtasks.map(s =>
        s.id === subtask.id ? { ...s, completed: !newCompleted } : s
      ));
      console.error('Failed to toggle subtask:', error);
    }
  };

  // サブタスク削除
  const handleDeleteSubtask = async () => {
    if (!deleteSubtaskTarget) return;

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/todos/${organizationId}/${todo.id}/subtasks/${deleteSubtaskTarget.id}`,
        {
          method: 'DELETE',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        setSubtasks(subtasks.filter(s => s.id !== deleteSubtaskTarget.id));
      } else {
        alert(result.error || 'サブタスクの削除に失敗しました');
      }
    } catch (error) {
      console.error('Failed to delete subtask:', error);
      alert('サブタスクの削除に失敗しました');
    } finally {
      setShowDeleteSubtaskConfirm(false);
      setDeleteSubtaskTarget(null);
    }
  };

  // コメント取得
  const fetchComments = async () => {
    try {
      setLoadingComments(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/todos/${organizationId}/${todo.id}/comments`,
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
    fetchSubtasks();
  }, [todo.id]);

  // スクロール処理
  const scrollToBottom = (behavior: ScrollBehavior = 'smooth') => {
    if (commentsEndRef.current) {
      commentsEndRef.current.scrollIntoView({ behavior });
    }
  };

  useEffect(() => {
    if (!loadingComments && comments.length > 0) {
      scrollToBottom('auto');
    }
  }, [loadingComments]);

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
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/todos/${organizationId}/${todo.id}/comments`,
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
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/todos/${organizationId}/${todo.id}/comments/${commentId}`,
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
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/todos/${organizationId}/${todo.id}/comments/${deleteCommentTarget.id}`,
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
  const startEditingTodo = () => {
    setEditTitle(currentTodo.title);
    setEditDescription(currentTodo.description || '');
    setEditDueDate(currentTodo.due_date?.split('T')[0] || '');
    setEditLocation(currentTodo.location || '');
    setEditAssignees(currentTodo.assignees.map(a => a.id));
    setEditProjectId(currentTodo.project?.id || '');
    setEditCategoryId(currentTodo.category?.id || '');
    setIsEditingTodo(true);
  };

  // 編集キャンセル
  const cancelEditingTodo = () => {
    setIsEditingTodo(false);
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
  const handleSaveTodo = async () => {
    if (!editTitle.trim()) {
      alert('タスク名を入力してください');
      return;
    }
    if (editAssignees.length === 0) {
      alert('担当者を1人以上選択してください');
      return;
    }

    setSavingTodo(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/todos/${organizationId}/${currentTodo.id}`,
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
            projectId: editProjectId || null,
            categoryId: editCategoryId || null,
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
        const updatedProject = editProjectId ? projects.find(p => p.id === editProjectId) : null;
        const updatedCategory = editCategoryId ? categories.find(c => c.id === editCategoryId) : null;

        setCurrentTodo({
          ...currentTodo,
          title: editTitle.trim(),
          description: editDescription.trim(),
          due_date: editDueDate || null,
          location: editLocation.trim(),
          assignees: updatedAssignees,
          project: updatedProject ? { id: updatedProject.id, title: updatedProject.title } : null,
          category: updatedCategory || null,
        });
        setIsEditingTodo(false);
      } else {
        alert(result.error || 'タスクの更新に失敗しました');
      }
    } catch (error) {
      console.error('Failed to update todo:', error);
      alert('タスクの更新に失敗しました');
    } finally {
      setSavingTodo(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-gray-50 flex flex-col">
      {/* ヘッダー */}
      <div className="flex-shrink-0 bg-white border-b border-gray-200 px-4 py-4 sm:px-6">
        <div className="max-w-4xl mx-auto flex items-center gap-4">
          <button
            onClick={onClose}
            className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
          >
            <ArrowLeft className="w-5 h-5 text-gray-600" />
          </button>
          <div className="flex-1 min-w-0">
            {currentTodo.project && (
              <div className="flex items-center gap-2 text-sm text-gray-500 mb-1">
                <Folder className="w-4 h-4" />
                <span>{currentTodo.project.title}</span>
              </div>
            )}
            <h1 className="text-xl font-bold text-gray-900 truncate">{currentTodo.title}</h1>
          </div>
          <div className="flex items-center gap-2">
            {currentTodo.category && (
              <span className={`px-3 py-1 rounded-full text-sm text-white ${currentTodo.category.color}`}>
                {currentTodo.category.name}
              </span>
            )}
            <span className={`flex-shrink-0 inline-flex items-center gap-1 px-3 py-1 rounded-full text-sm ${
              currentTodo.completed
                ? 'bg-green-100 text-green-700'
                : 'bg-yellow-100 text-yellow-700'
            }`}>
              {currentTodo.completed ? (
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
            </span>
            {!isEditingTodo && (
              <>
                <button
                  onClick={() => {
                    fetchHistory();
                    setShowHistoryModal(true);
                  }}
                  className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
                  title="編集履歴"
                >
                  <History className="w-5 h-5 text-gray-600" />
                </button>
                <button
                  onClick={startEditingTodo}
                  className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
                  title="タスクを編集"
                >
                  <Edit2 className="w-5 h-5 text-gray-600" />
                </button>
                <button
                  onClick={() => setShowDeleteTodoConfirm(true)}
                  className="p-2 hover:bg-red-50 rounded-lg transition-colors"
                  title="タスクを削除"
                >
                  <Trash2 className="w-5 h-5 text-red-500" />
                </button>
              </>
            )}
          </div>
        </div>
      </div>

      {/* スクロール可能なコンテンツエリア */}
      <div className="flex-1 overflow-y-auto">
        <div className="max-w-4xl mx-auto">
          {/* タスク情報 */}
          <div className="p-4 sm:p-6 border-b border-gray-200 bg-white">
            {isEditingTodo ? (
              /* 編集モード */
              <div className="space-y-4">
                <div>
                  <label className="block text-gray-700 mb-2">タスク名 *</label>
                  <input
                    type="text"
                    value={editTitle}
                    onChange={(e) => setEditTitle(e.target.value)}
                    className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500"
                    placeholder="タスク名を入力"
                    required
                  />
                </div>

                <div>
                  <label className="block text-gray-700 mb-2">説明</label>
                  <textarea
                    value={editDescription}
                    onChange={(e) => setEditDescription(e.target.value)}
                    className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500 min-h-[100px]"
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
                      className="w-[60%] px-2 sm:px-3 py-1.5 text-sm text-center border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500"
                    />
                  </div>
                  <div>
                    <label className="block text-gray-700 mb-2">場所</label>
                    <input
                      type="text"
                      value={editLocation}
                      onChange={(e) => setEditLocation(e.target.value)}
                      className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500"
                      placeholder="場所を入力"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-gray-700 mb-2">案件</label>
                    <select
                      value={editProjectId}
                      onChange={(e) => setEditProjectId(e.target.value)}
                      className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500"
                    >
                      <option value="">案件なし</option>
                      {projects.map(project => (
                        <option key={project.id} value={project.id}>{project.title}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-gray-700 mb-2">カテゴリ</label>
                    <select
                      value={editCategoryId}
                      onChange={(e) => setEditCategoryId(e.target.value)}
                      className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500"
                    >
                      <option value="">カテゴリなし</option>
                      {categories.map(category => (
                        <option key={category.id} value={category.id}>{category.name}</option>
                      ))}
                    </select>
                  </div>
                </div>

                <div>
                  <label className="block text-gray-700 mb-2 flex items-center gap-2">
                    <Users className="w-4 h-4" />
                    担当者 *（複数選択可）
                  </label>
                  {crossOrgMemberGroups.length > 0 && (
                    <div className="flex gap-2 mb-2">
                      <button type="button" onClick={() => setShowCrossOrgEdit(false)} className={`px-3 py-1 text-xs rounded-full transition-colors ${!showCrossOrgEdit ? 'bg-green-600 text-white' : 'bg-gray-100 text-gray-600'}`}>自団体</button>
                      <button type="button" onClick={() => setShowCrossOrgEdit(true)} className={`px-3 py-1 text-xs rounded-full transition-colors flex items-center gap-1 ${showCrossOrgEdit ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-600'}`}>
                        <Building2 className="w-3 h-3" />他団体
                      </button>
                    </div>
                  )}
                  {!showCrossOrgEdit && <editFilter.FilterBar />}
                  <div className="border border-gray-300 rounded-lg p-4 max-h-48 overflow-y-auto">
                    {!showCrossOrgEdit ? (
                      organizationMembers.filter(editFilter.filterMember).map((member) => (
                        <label key={member.id} className="flex items-center py-2 hover:bg-gray-50 cursor-pointer rounded px-2">
                          <input type="checkbox" checked={editAssignees.includes(member.id)} onChange={() => toggleAssignee(member.id)} className="w-4 h-4 text-green-600 rounded focus:ring-2 focus:ring-green-500" />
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
                              <input type="checkbox" checked={editAssignees.includes(member.id)} onChange={() => toggleAssignee(member.id)} className="w-4 h-4 text-green-600 rounded focus:ring-2 focus:ring-green-500" />
                              <span className="ml-3 text-gray-700">{member.name}</span>
                            </label>
                          ))}
                        </div>
                      ))
                    )}
                  </div>
                  {editAssignees.length === 0 && (
                    <p className="text-red-500 text-sm mt-1">担当者を1人以上選択してください</p>
                  )}
                </div>

                <div className="flex gap-3 pt-2">
                  <button
                    onClick={handleSaveTodo}
                    disabled={savingTodo || !editTitle.trim() || editAssignees.length === 0}
                    className="px-6 py-2 bg-gradient-to-r from-green-500 to-emerald-600 text-white rounded-lg hover:from-green-600 hover:to-emerald-700 transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
                  >
                    {savingTodo ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        保存中...
                      </>
                    ) : (
                      '保存'
                    )}
                  </button>
                  <button
                    onClick={cancelEditingTodo}
                    disabled={savingTodo}
                    className="px-6 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors"
                  >
                    キャンセル
                  </button>
                </div>
              </div>
            ) : (
              /* 表示モード */
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                {currentTodo.description && (
                  <div className="sm:col-span-2 lg:col-span-4">
                    <label className="block text-gray-500 text-sm mb-1">説明</label>
                    <p className="text-gray-700 whitespace-pre-wrap">{currentTodo.description}</p>
                  </div>
                )}

                {currentTodo.assignees.length > 0 && (
                  <div>
                    <label className="block text-gray-500 text-sm mb-1">担当者</label>
                    <div className="flex flex-wrap gap-1">
                      {currentTodo.assignees.map(assignee => (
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

                {currentTodo.due_date && (
                  <div>
                    <label className="block text-gray-500 text-sm mb-1">期限</label>
                    <p className="text-gray-700 flex items-center gap-2 text-sm">
                      <Calendar className="w-4 h-4" />
                      {currentTodo.due_date.split('T')[0]}
                    </p>
                  </div>
                )}

                {currentTodo.location && (
                  <div>
                    <label className="block text-gray-500 text-sm mb-1">場所</label>
                    <p className="text-gray-700 flex items-center gap-2 text-sm">
                      <MapPin className="w-4 h-4" />
                      {currentTodo.location}
                    </p>
                  </div>
                )}

                <div>
                  <label className="block text-gray-500 text-sm mb-1">作成者</label>
                  <p className="text-gray-700 text-sm">{currentTodo.createdByName}</p>
                </div>
              </div>
            )}
          </div>

          {/* サブタスクセクション */}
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
                <div className="mb-4 p-4 bg-gray-50 rounded-lg border border-gray-200">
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
                      className={`flex items-start gap-3 p-3 rounded-lg border ${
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

          {/* コメントセクション */}
          <div className="bg-white">
            <div className="px-4 sm:px-6 py-3 border-b border-gray-200">
              <h2 className="text-gray-900 flex items-center gap-2">
                <MessageCircle className="w-5 h-5" />
                コメント ({comments.length})
              </h2>
            </div>

            <div className="px-4 sm:px-6 py-4 space-y-4">
              {loadingComments ? (
                <div className="flex items-center justify-center py-8">
                  <Loader2 className="w-6 h-6 animate-spin text-green-600" />
                </div>
              ) : comments.length === 0 ? (
                <div className="text-center py-8 text-gray-500">
                  <MessageCircle className="w-12 h-12 mx-auto mb-2 text-gray-300" />
                  <p>まだコメントがありません</p>
                  <p className="text-sm">最初のコメントを投稿しましょう</p>
                </div>
              ) : (
                comments.map((comment) => {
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
                        <div className={`flex items-center gap-2 mb-1 text-xs text-gray-500 ${comment.isOwn ? 'justify-end' : 'justify-start'}`}>
                          <span className="font-medium">{comment.userName}</span>
                          <span>{formatDateTime(comment.created_at)}</span>
                          {comment.updated_at !== comment.created_at && (
                            <span className="text-gray-400">(編集済み)</span>
                          )}
                        </div>

                        {editingCommentId === comment.id ? (
                          <div className="space-y-2">
                            <textarea
                              value={editingContent}
                              onChange={(e) => setEditingContent(e.target.value)}
                              className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500 text-sm"
                              rows={3}
                            />
                            <div className="flex gap-2">
                              <button
                                onClick={() => handleEditComment(comment.id)}
                                className="px-3 py-1 bg-green-500 text-white rounded text-sm hover:bg-green-600"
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
                                ? 'bg-green-500 text-white rounded-tr-sm'
                                : 'bg-gray-100 text-gray-900 rounded-tl-sm'
                            }`}
                          >
                            <p className="whitespace-pre-wrap text-sm break-words">{comment.content}</p>
                          </div>
                        )}

                        {(comment.isOwn || currentUserRole === 'admin') && editingCommentId !== comment.id && (
                          <div className={`flex gap-2 mt-1 ${comment.isOwn ? 'justify-end' : 'justify-start'}`}>
                            {comment.isOwn && (
                              <button
                                onClick={() => {
                                  setEditingCommentId(comment.id);
                                  setEditingContent(comment.content);
                                }}
                                className="text-xs text-gray-400 hover:text-green-500 flex items-center gap-1"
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

      {/* コメント入力 */}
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
            className="flex-1 px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-green-500 resize-none"
            rows={2}
          />
          <button
            onClick={handleSendComment}
            disabled={!newComment.trim() || sendingComment}
            className="px-4 py-2 bg-gradient-to-r from-green-500 to-emerald-600 text-white rounded-lg hover:from-green-600 hover:to-emerald-700 transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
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

      {/* サブタスク削除確認ダイアログ */}
      <ConfirmDialog
        isOpen={showDeleteSubtaskConfirm}
        title="サブタスクの削除"
        message="このサブタスクを削除してもよろしいですか？"
        confirmText="削除"
        cancelText="キャンセル"
        onConfirm={handleDeleteSubtask}
        onCancel={() => {
          setShowDeleteSubtaskConfirm(false);
          setDeleteSubtaskTarget(null);
        }}
      />

      {/* 編集履歴モーダル */}
      {showHistoryModal && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center p-4">
          <div
            className="absolute inset-0 bg-black bg-opacity-50"
            onClick={() => setShowHistoryModal(false)}
          />
          <div className="bg-white rounded-2xl shadow-2xl max-w-lg w-full relative z-10 max-h-[80vh] flex flex-col">
            <div className="p-4 sm:p-6 border-b border-gray-200 flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-xl flex items-center justify-center">
                  <History className="w-5 h-5 text-white" />
                </div>
                <div>
                  <h3 className="text-gray-900 font-bold">編集履歴</h3>
                  <p className="text-gray-500 text-sm">タスクの変更記録</p>
                </div>
              </div>
              <button
                onClick={() => setShowHistoryModal(false)}
                className="p-2 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-lg transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 sm:p-6">
              {loadingHistory ? (
                <div className="flex items-center justify-center py-8">
                  <Loader2 className="w-6 h-6 animate-spin text-blue-500" />
                </div>
              ) : history.length === 0 ? (
                <div className="text-center py-8">
                  <History className="w-12 h-12 text-gray-300 mx-auto mb-2" />
                  <p className="text-gray-500">編集履歴はありません</p>
                </div>
              ) : (
                <div className="space-y-4">
                  {history.map((item) => (
                    <div key={item.id} className="border-l-4 border-blue-500 pl-4 py-2">
                      <div className="flex items-center gap-2 text-sm text-gray-500 mb-1">
                        <User className="w-4 h-4" />
                        <span className="font-medium text-gray-700">{item.userName}</span>
                        <span>•</span>
                        <span>{new Date(item.changedAt).toLocaleString('ja-JP', {
                          year: 'numeric',
                          month: 'short',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit'
                        })}</span>
                      </div>
                      <div className="text-gray-900">
                        {item.action === 'create' ? (
                          <span className="flex items-center gap-2">
                            <span className="px-2 py-0.5 bg-green-100 text-green-700 rounded text-xs">作成</span>
                            タスクを作成しました
                          </span>
                        ) : item.action === 'status_change' ? (
                          <span className="flex items-center gap-2">
                            <span className="px-2 py-0.5 bg-purple-100 text-purple-700 rounded text-xs">状態変更</span>
                            {item.oldValue === 'true' ? '完了' : '未完了'} → {item.newValue === 'true' ? '完了' : '未完了'}
                          </span>
                        ) : (
                          <div>
                            <span className="flex items-center gap-2 mb-1">
                              <span className="px-2 py-0.5 bg-blue-100 text-blue-700 rounded text-xs">編集</span>
                              {item.field === 'title' && 'タイトル'}
                              {item.field === 'description' && '説明'}
                              {item.field === 'due_date' && '期限'}
                              {item.field === 'location' && '場所'}
                              {item.field === 'assignees' && '担当者'}
                              {item.field === 'completed' && '完了状態'}
                              を変更
                            </span>
                            <div className="text-sm mt-1 ml-2">
                              <div className="text-gray-500 line-through">{item.oldValue || '（なし）'}</div>
                              <div className="text-gray-900">{item.newValue || '（なし）'}</div>
                            </div>
                          </div>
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
        isOpen={showDeleteTodoConfirm}
        title="タスクの削除"
        message={`「${currentTodo.title}」を削除してもよろしいですか？この操作は取り消せません。`}
        confirmText="削除"
        cancelText="キャンセル"
        onConfirm={async () => {
          setDeletingTodo(true);
          const success = await onDelete(currentTodo.id);
          setDeletingTodo(false);
          if (success) {
            setShowDeleteTodoConfirm(false);
            onClose();
          }
        }}
        onCancel={() => setShowDeleteTodoConfirm(false)}
      />
    </div>
  );
}
