import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Plus, X, Search, FileText, Download, Trash2, Loader2, Users, Lock, Globe, Filter, Upload, Eye, ZoomIn, ZoomOut, RotateCcw, Tag } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { ConfirmDialog } from './ConfirmDialog';
import { useBackButtonClose } from '../hooks/useBackButtonClose';

interface Member {
  id: string;
  name: string;
}

interface ManualCategory {
  id: string;
  organization_id: string;
  name: string;
  color: string;
  created_by: string;
  created_at: string;
}

interface Manual {
  id: string;
  title: string;
  description: string;
  category: string;
  share_type: 'all' | 'admin' | 'specific';
  file_path: string;
  file_name: string;
  file_size: number;
  created_by: string;
  createdByName: string;
  sharedMembers: Member[];
  created_at: string;
}

interface ManualManagementProps {
  organizationName: string;
  organizationId: string;
  organizationMembers: Member[];
  currentUserId: string;
  currentUserRole: 'admin' | 'member';
  onModalOpenChange?: (open: boolean) => void;
}

const CATEGORY_COLORS = [
  '#3B82F6', '#10B981', '#8B5CF6', '#F59E0B', '#EF4444', '#EC4899', '#06B6D4', '#6366F1',
];

const SHARE_TYPES = [
  { value: 'all', label: '全体に公開', icon: Globe, description: '団体の全メンバーが閲覧可能' },
  { value: 'admin', label: '管理者のみ', icon: Lock, description: '管理者権限を持つメンバーのみ' },
  { value: 'specific', label: '特定メンバー', icon: Users, description: '選択したメンバーのみ' },
];

export function ManualManagement({
  organizationName,
  organizationId,
  organizationMembers,
  currentUserId,
  currentUserRole,
  onModalOpenChange,
}: ManualManagementProps) {
  const [manuals, setManuals] = useState<Manual[]>([]);
  const [categories, setCategories] = useState<ManualCategory[]>([]);
  const [loading, setLoading] = useState(true);
  const [showAddModal, setShowAddModal] = useState(false);
  const [showCategoryModal, setShowCategoryModal] = useState(false);
  const [filterCategory, setFilterCategory] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Manual | null>(null);
  const [showDeleteCategoryConfirm, setShowDeleteCategoryConfirm] = useState(false);
  const [deleteCategoryTarget, setDeleteCategoryTarget] = useState<ManualCategory | null>(null);
  const [downloading, setDownloading] = useState<string | null>(null);
  const [pdfViewerUrl, setPdfViewerUrl] = useState<string | null>(null);
  const [pdfViewerTitle, setPdfViewerTitle] = useState<string>('');
  const [pdfZoom, setPdfZoom] = useState<number>(100);
  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null);

  // supabaseクライアントを遅延初期化
  if (!supabaseRef.current) {
    supabaseRef.current = createClient();
  }
  const supabase = supabaseRef.current;

  // モーダル/カテゴリ管理表示中はタブバーを非表示にする (Dashboard 経由)
  useEffect(() => {
    const anyOpen = showAddModal || showCategoryModal;
    onModalOpenChange?.(anyOpen);
  }, [showAddModal, showCategoryModal, onModalOpenChange]);

  useEffect(() => {
    return () => onModalOpenChange?.(false);
  }, [onModalOpenChange]);

  // 戻るボタンでモーダルを閉じる
  useBackButtonClose(showAddModal, () => setShowAddModal(false));
  useBackButtonClose(showCategoryModal, () => setShowCategoryModal(false));

  // カテゴリ一覧取得
  const fetchCategories = useCallback(async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/manual-categories/${organizationId}`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        setCategories(result.categories || []);
      }
    } catch (err) {
      console.error('Failed to fetch categories:', err);
    }
  }, [organizationId, supabase]);

  // マニュアル一覧取得
  useEffect(() => {
    let isMounted = true;

    const fetchManuals = async () => {
      try {
        if (isMounted) {
          setLoading(true);
        }

        const { data: { session } } = await supabase.auth.getSession();
        if (!session) {
          if (isMounted) {
            setLoading(false);
          }
          return;
        }

        let url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/manuals/${organizationId}`;
        const params = new URLSearchParams();
        if (filterCategory) params.append('category', filterCategory);
        if (searchQuery) params.append('search', searchQuery);
        if (params.toString()) url += `?${params.toString()}`;

        const response = await fetch(url, {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        });

        if (!response.ok) {
          throw new Error(`HTTP error: ${response.status}`);
        }

        const result = await response.json();
        if (isMounted) {
          if (result.success) {
            setManuals(result.manuals || []);
          } else {
            console.error('API error:', result.error);
          }
          setLoading(false);
        }
      } catch (err) {
        console.error('Failed to fetch manuals:', err);
        if (isMounted) {
          setLoading(false);
        }
      }
    };

    fetchManuals();

    return () => {
      isMounted = false;
    };
  }, [organizationId, filterCategory, supabase]);

  // 初回ロード時にカテゴリ取得
  useEffect(() => {
    fetchCategories();
  }, [fetchCategories]);

  // 検索実行（デバウンス）
  useEffect(() => {
    let isMounted = true;

    const fetchManuals = async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) return;

        let url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/manuals/${organizationId}`;
        const params = new URLSearchParams();
        if (filterCategory) params.append('category', filterCategory);
        if (searchQuery) params.append('search', searchQuery);
        if (params.toString()) url += `?${params.toString()}`;

        const response = await fetch(url, {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        });

        const result = await response.json();
        if (isMounted && response.ok && result.success) {
          setManuals(result.manuals || []);
        }
      } catch (err) {
        console.error('Failed to fetch manuals:', err);
      }
    };

    const timer = setTimeout(() => {
      fetchManuals();
    }, 300);

    return () => {
      isMounted = false;
      clearTimeout(timer);
    };
  }, [searchQuery, organizationId, filterCategory, supabase]);

  // マニュアル一覧を再取得するヘルパー
  const refetchManuals = async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      let url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/manuals/${organizationId}`;
      const params = new URLSearchParams();
      if (filterCategory) params.append('category', filterCategory);
      if (searchQuery) params.append('search', searchQuery);
      if (params.toString()) url += `?${params.toString()}`;

      const response = await fetch(url, {
        headers: {
          'Authorization': `Bearer ${session.access_token}`,
        },
      });

      const result = await response.json();
      if (response.ok && result.success) {
        setManuals(result.manuals || []);
      }
    } catch (err) {
      console.error('Failed to refetch manuals:', err);
    }
  };

  // マニュアル作成
  const createManual = async (formData: FormData) => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return false;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/manuals/${organizationId}`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
          body: formData,
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        await refetchManuals();
        return true;
      } else {
        alert(result.error || 'マニュアルの作成に失敗しました');
        return false;
      }
    } catch (error) {
      console.error('Failed to create manual:', error);
      alert('マニュアルの作成に失敗しました');
      return false;
    }
  };

  // マニュアル削除
  const deleteManual = async (manualId: string) => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return false;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/manuals/${organizationId}/${manualId}`,
        {
          method: 'DELETE',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        await refetchManuals();
        return true;
      } else {
        alert(result.error || 'マニュアルの削除に失敗しました');
        return false;
      }
    } catch (error) {
      console.error('Failed to delete manual:', error);
      alert('マニュアルの削除に失敗しました');
      return false;
    }
  };

  // カテゴリ追加
  const addCategory = async (name: string, color: string) => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return false;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/manual-categories/${organizationId}`,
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
        alert(result.error || 'カテゴリの追加に失敗しました');
        return false;
      }
    } catch (error) {
      console.error('Failed to add category:', error);
      alert('カテゴリの追加に失敗しました');
      return false;
    }
  };

  // カテゴリ削除
  const deleteCategory = async (categoryId: string) => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return false;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/manual-categories/${organizationId}/${categoryId}`,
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
        if (filterCategory === categoryId) {
          setFilterCategory(null);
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

  // スマホかどうかを判定
  const isMobile = () => {
    return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
  };

  // マニュアルクリック時の処理 - PCのみダウンロード、スマホは何もしない（ダウンロードボタンを使う）
  const handleManualClick = async (manual: Manual) => {
    // スマホの場合は何もしない（ダウンロードボタンを使ってもらう）
    if (isMobile()) {
      return;
    }

    // PCの場合のみダウンロード
    try {
      setDownloading(manual.id);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        setDownloading(null);
        return;
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/manuals/${organizationId}/${manual.id}/download`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        const fileResponse = await fetch(result.downloadUrl);
        const blob = await fileResponse.blob();
        const url = window.URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = result.fileName;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        window.URL.revokeObjectURL(url);
      } else {
        alert(result.error || 'ファイルを開けませんでした');
      }
    } catch (error) {
      console.error('Failed to open manual:', error);
      alert('ファイルを開けませんでした');
    } finally {
      setDownloading(null);
    }
  };

  // PDFビューワーを閉じる
  const closePdfViewer = () => {
    setPdfViewerUrl(null);
    setPdfViewerTitle('');
    setPdfZoom(100);
  };

  // ズームイン
  const handleZoomIn = () => {
    setPdfZoom(prev => Math.min(prev + 25, 200));
  };

  // ズームアウト
  const handleZoomOut = () => {
    setPdfZoom(prev => Math.max(prev - 25, 50));
  };

  // ズームリセット
  const handleZoomReset = () => {
    setPdfZoom(100);
  };

  // PDFを表示（スマホ用）- アプリ内モーダルでPDFを表示（ページ遷移しない）
  const handleViewPdf = async (manual: Manual, e?: React.MouseEvent) => {
    if (e) {
      e.stopPropagation();
    }
    try {
      setDownloading(manual.id);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        setDownloading(null);
        return;
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/manuals/${organizationId}/${manual.id}/download`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        // アプリ内モーダルでPDFを表示（ページ遷移しないためホワイトアウトを防ぐ）
        setPdfViewerTitle(manual.title);
        setPdfViewerUrl(result.downloadUrl);
      } else {
        alert(result.error || 'ファイルを開けませんでした');
      }
    } catch (error) {
      console.error('Failed to view PDF:', error);
      alert('ファイルを開けませんでした');
    } finally {
      setDownloading(null);
    }
  };

  // ダウンロード（端末に保存）- ダウンロードボタン用（PC用）
  const handleDownload = async (manual: Manual, e?: React.MouseEvent) => {
    if (e) {
      e.stopPropagation();
    }
    try {
      setDownloading(manual.id);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        setDownloading(null);
        return;
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/manuals/${organizationId}/${manual.id}/download`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        const fileResponse = await fetch(result.downloadUrl);
        const blob = await fileResponse.blob();
        const url = window.URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = result.fileName;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        window.URL.revokeObjectURL(url);
      } else {
        alert(result.error || 'ダウンロードに失敗しました');
      }
    } catch (error) {
      console.error('Failed to download:', error);
      alert('ダウンロードに失敗しました');
    } finally {
      setDownloading(null);
    }
  };

  // 削除確認
  const handleDeleteConfirm = async () => {
    if (deleteTarget) {
      await deleteManual(deleteTarget.id);
    }
    setShowDeleteConfirm(false);
    setDeleteTarget(null);
  };

  // カテゴリ削除確認
  const handleDeleteCategoryConfirm = async () => {
    if (deleteCategoryTarget) {
      await deleteCategory(deleteCategoryTarget.id);
    }
    setShowDeleteCategoryConfirm(false);
    setDeleteCategoryTarget(null);
  };

  // ファイルサイズフォーマット
  const formatFileSize = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  // 日付フォーマット
  const formatDate = (dateString: string) => {
    const date = new Date(dateString);
    return date.toLocaleDateString('ja-JP', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
  };

  // カテゴリ情報取得（IDから）
  const getCategoryInfo = (categoryId: string) => {
    const cat = categories.find(c => c.id === categoryId);
    if (cat) {
      return { name: cat.name, color: cat.color };
    }
    return { name: 'マニュアル', color: '#3B82F6' };
  };

  // 共有タイプアイコン
  const ShareTypeIcon = ({ shareType }: { shareType: string }) => {
    const type = SHARE_TYPES.find(t => t.value === shareType);
    if (!type) return null;
    const Icon = type.icon;
    return <Icon className="w-4 h-4" />;
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <div className="text-center">
          <Loader2 className="w-8 h-8 animate-spin text-blue-600 mx-auto mb-2" />
          <p className="text-gray-600">マニュアルを読み込み中...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* ヘッダー */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h2 className="text-gray-900">マニュアル</h2>
          <p className="text-gray-600 mt-1">{organizationName}の共有文書</p>
        </div>
        <div className="flex gap-2">
          <button
            onClick={() => setShowCategoryModal(true)}
            className="inline-flex items-center gap-2 px-4 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-all"
          >
            <Tag className="w-4 h-4" />
            カテゴリ管理
          </button>
          <button
            onClick={() => setShowAddModal(true)}
            className="inline-flex items-center gap-2 px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all shadow-md"
          >
            <Plus className="w-5 h-5" />
            マニュアルを追加
          </button>
        </div>
      </div>

      {/* 検索・フィルター */}
      <div className="bg-white rounded-2xl shadow-lg p-4">
        <div className="flex flex-col sm:flex-row gap-4">
          {/* 検索 */}
          <div className="flex-1 relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-gray-400" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="タイトルや説明で検索..."
              className="w-full pl-10 pr-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>

          {/* カテゴリフィルター */}
          <div className="flex flex-wrap gap-2 items-center">
            <Filter className="w-4 h-4 text-gray-500" />
            <button
              onClick={() => setFilterCategory(null)}
              className={`px-3 py-1.5 rounded-lg text-sm transition-colors ${
                filterCategory === null
                  ? 'bg-blue-500 text-white'
                  : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
              }`}
            >
              すべて
            </button>
            {categories.map(cat => (
              <button
                key={cat.id}
                onClick={() => setFilterCategory(cat.id)}
                className={`px-3 py-1.5 rounded-lg text-sm transition-colors ${
                  filterCategory === cat.id
                    ? 'text-white'
                    : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                }`}
                style={filterCategory === cat.id ? { backgroundColor: cat.color } : undefined}
              >
                {cat.name}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* マニュアル一覧 */}
      <div className="bg-white rounded-2xl shadow-lg p-6">
        {manuals.length === 0 ? (
          <div className="text-center py-12">
            <div className="inline-flex items-center justify-center w-16 h-16 bg-gray-100 rounded-full mb-4">
              <FileText className="w-8 h-8 text-gray-400" />
            </div>
            <p className="text-gray-600">マニュアルがありません</p>
            <p className="text-gray-400 text-sm mt-1">
              「マニュアルを追加」ボタンから追加してください
            </p>
          </div>
        ) : (
          <div className="grid gap-4">
            {manuals.map(manual => {
              const categoryInfo = getCategoryInfo(manual.category);
              const canDelete = manual.created_by === currentUserId || currentUserRole === 'admin';

              return (
                <div
                  key={manual.id}
                  onClick={() => handleManualClick(manual)}
                  className="flex items-start gap-4 p-4 rounded-lg bg-gray-50 hover:bg-gray-100 transition-colors cursor-pointer"
                >
                  {/* アイコン */}
                  <div
                    className="flex-shrink-0 w-12 h-12 rounded-lg flex items-center justify-center"
                    style={{ backgroundColor: categoryInfo.color }}
                  >
                    <FileText className="w-6 h-6 text-white" />
                  </div>

                  {/* 情報 */}
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-1 flex-wrap">
                      <h3 className="font-medium text-gray-900">{manual.title}</h3>
                      <span
                        className="px-2 py-0.5 rounded-full text-xs text-white"
                        style={{ backgroundColor: categoryInfo.color }}
                      >
                        {categoryInfo.name}
                      </span>
                    </div>
                    {manual.description && (
                      <p className="text-sm text-gray-500 mb-2 whitespace-pre-wrap break-words">{manual.description}</p>
                    )}
                    <div className="flex flex-wrap items-center gap-3 text-xs text-gray-400">
                      <span className="flex items-center gap-1">
                        <ShareTypeIcon shareType={manual.share_type} />
                        {SHARE_TYPES.find(t => t.value === manual.share_type)?.label}
                      </span>
                      <span>{manual.file_name}</span>
                      <span>{formatFileSize(manual.file_size)}</span>
                      <span>{manual.createdByName}</span>
                      <span>{formatDate(manual.created_at)}</span>
                    </div>
                  </div>

                  {/* アクションボタン */}
                  <div className="flex items-center gap-2 flex-shrink-0">
                    {/* スマホ: PDF表示ボタン */}
                    <button
                      onClick={(e) => handleViewPdf(manual, e)}
                      disabled={downloading === manual.id}
                      className="sm:hidden p-2 text-green-600 hover:bg-green-50 rounded-lg transition-colors disabled:opacity-50"
                      title="PDFを表示"
                    >
                      {downloading === manual.id ? (
                        <Loader2 className="w-5 h-5 animate-spin" />
                      ) : (
                        <Eye className="w-5 h-5" />
                      )}
                    </button>
                    {/* PC: ダウンロードボタン */}
                    <button
                      onClick={(e) => handleDownload(manual, e)}
                      disabled={downloading === manual.id}
                      className="hidden sm:block p-2 text-blue-600 hover:bg-blue-50 rounded-lg transition-colors disabled:opacity-50"
                      title="ダウンロード"
                    >
                      {downloading === manual.id ? (
                        <Loader2 className="w-5 h-5 animate-spin" />
                      ) : (
                        <Download className="w-5 h-5" />
                      )}
                    </button>
                    {canDelete && (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setDeleteTarget(manual);
                          setShowDeleteConfirm(true);
                        }}
                        className="p-2 text-red-600 hover:bg-red-50 rounded-lg transition-colors"
                        title="削除"
                      >
                        <Trash2 className="w-5 h-5" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* マニュアル追加モーダル */}
      {showAddModal && (
        <ManualModal
          organizationMembers={organizationMembers}
          categories={categories}
          onClose={() => setShowAddModal(false)}
          onSave={async (formData) => {
            const success = await createManual(formData);
            if (success) {
              setShowAddModal(false);
            }
          }}
        />
      )}

      {/* カテゴリ管理モーダル */}
      {showCategoryModal && (
        <CategoryManageModal
          categories={categories}
          currentUserRole={currentUserRole}
          onClose={() => setShowCategoryModal(false)}
          onAdd={addCategory}
          onDelete={(cat) => {
            setDeleteCategoryTarget(cat);
            setShowDeleteCategoryConfirm(true);
          }}
        />
      )}

      {/* 削除確認ダイアログ */}
      <ConfirmDialog
        isOpen={showDeleteConfirm}
        title="マニュアルの削除"
        message={`「${deleteTarget?.title}」を削除してもよろしいですか？\nこの操作は取り消せません。`}
        confirmText="削除"
        cancelText="キャンセル"
        onConfirm={handleDeleteConfirm}
        onCancel={() => {
          setShowDeleteConfirm(false);
          setDeleteTarget(null);
        }}
      />

      {/* カテゴリ削除確認ダイアログ */}
      <ConfirmDialog
        isOpen={showDeleteCategoryConfirm}
        title="カテゴリの削除"
        message={`カテゴリ「${deleteCategoryTarget?.name}」を削除してもよろしいですか？\nこのカテゴリを使用しているマニュアルがある場合は削除できません。`}
        confirmText="削除"
        cancelText="キャンセル"
        onConfirm={handleDeleteCategoryConfirm}
        onCancel={() => {
          setShowDeleteCategoryConfirm(false);
          setDeleteCategoryTarget(null);
        }}
      />

      {/* PDFビューワーモーダル（スマホ用 - ページ遷移せずアプリ内で表示） */}
      {pdfViewerUrl && (
        <div className="fixed inset-0 z-50 flex flex-col bg-black">
          {/* ヘッダー */}
          <div className="flex items-center justify-between px-4 py-3 bg-gray-900 text-white flex-shrink-0">
            <h3 className="font-medium truncate flex-1 mr-4">{pdfViewerTitle}</h3>
            <button
              onClick={closePdfViewer}
              className="p-2 hover:bg-gray-700 rounded-lg transition-colors flex-shrink-0"
              aria-label="閉じる"
            >
              <X className="w-6 h-6" />
            </button>
          </div>
          {/* PDF表示エリア - Google Docs Viewerで全ページ表示 */}
          <div className="flex-1 bg-gray-800 flex flex-col">
            <iframe
              src={`https://docs.google.com/viewer?url=${encodeURIComponent(pdfViewerUrl)}&embedded=true`}
              className="flex-1 w-full border-0"
              title={pdfViewerTitle}
              style={{
                transform: `scale(${pdfZoom / 100})`,
                transformOrigin: 'top center',
                width: `${10000 / pdfZoom}%`,
                height: `${10000 / pdfZoom}%`,
                marginLeft: `${(100 - 10000 / pdfZoom) / 2}%`,
              }}
            />
          </div>
          {/* ズームコントロール */}
          <div className="flex items-center justify-center gap-4 px-4 py-2 bg-gray-800 border-t border-gray-700">
            <button
              onClick={handleZoomOut}
              disabled={pdfZoom <= 50}
              className="p-2 text-white hover:bg-gray-700 rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              aria-label="ズームアウト"
            >
              <ZoomOut className="w-5 h-5" />
            </button>
            <button
              onClick={handleZoomReset}
              className="px-3 py-1 text-white hover:bg-gray-700 rounded-lg transition-colors text-sm font-medium min-w-[60px]"
            >
              {pdfZoom}%
            </button>
            <button
              onClick={handleZoomIn}
              disabled={pdfZoom >= 200}
              className="p-2 text-white hover:bg-gray-700 rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              aria-label="ズームイン"
            >
              <ZoomIn className="w-5 h-5" />
            </button>
            <button
              onClick={handleZoomReset}
              className="p-2 text-white hover:bg-gray-700 rounded-lg transition-colors ml-2"
              aria-label="リセット"
            >
              <RotateCcw className="w-5 h-5" />
            </button>
          </div>
          {/* フッター（戻るボタン） */}
          <div className="px-4 py-3 bg-gray-900">
            <button
              onClick={closePdfViewer}
              className="w-full py-3 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors font-medium"
            >
              一覧に戻る
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// カテゴリ管理モーダル
interface CategoryManageModalProps {
  categories: ManualCategory[];
  currentUserRole: 'admin' | 'member';
  onClose: () => void;
  onAdd: (name: string, color: string) => Promise<boolean>;
  onDelete: (category: ManualCategory) => void;
}

function CategoryManageModal({ categories, currentUserRole, onClose, onAdd, onDelete }: CategoryManageModalProps) {
  const [newCategoryName, setNewCategoryName] = useState('');
  const [selectedColor, setSelectedColor] = useState(CATEGORY_COLORS[0]);
  const [adding, setAdding] = useState(false);

  const handleAdd = async () => {
    if (!newCategoryName.trim()) return;
    setAdding(true);
    const success = await onAdd(newCategoryName.trim(), selectedColor);
    if (success) {
      setNewCategoryName('');
      setSelectedColor(CATEGORY_COLORS[0]);
    }
    setAdding(false);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black bg-opacity-50" onClick={onClose} />
      <div className="bg-white rounded-2xl shadow-2xl max-w-lg w-full max-h-[90vh] overflow-y-auto relative z-10">
        {/* ヘッダー */}
        <div className="sticky top-0 bg-white border-b border-gray-200 px-6 py-4 flex items-center justify-between">
          <h3 className="text-gray-900 font-bold">カテゴリ管理</h3>
          <button
            onClick={onClose}
            className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
          >
            <X className="w-5 h-5 text-gray-600" />
          </button>
        </div>

        <div className="p-6 space-y-6">
          {/* カテゴリ追加フォーム */}
          <div className="space-y-3">
            <label className="block text-gray-700 font-medium">カテゴリを追加</label>
            {/* カテゴリ名入力 */}
            <div className="flex gap-2">
              <input
                type="text"
                value={newCategoryName}
                onChange={(e) => setNewCategoryName(e.target.value)}
                placeholder="カテゴリ名を入力"
                className="flex-1 px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleAdd();
                  }
                }}
              />
              <button
                onClick={handleAdd}
                disabled={adding || !newCategoryName.trim()}
                className="px-4 py-2 bg-blue-500 text-white rounded-lg hover:bg-blue-600 transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
              >
                {adding ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
                追加
              </button>
            </div>
            {/* カラー選択 */}
            <div>
              <p className="text-sm text-gray-500 mb-2">カラーを選択</p>
              <div className="flex flex-wrap gap-2">
                {CATEGORY_COLORS.map(color => (
                  <button
                    key={color}
                    type="button"
                    onClick={() => setSelectedColor(color)}
                    className={`w-8 h-8 rounded-full transition-all ${
                      selectedColor === color ? 'ring-2 ring-offset-2 ring-blue-500 scale-110' : 'hover:scale-105'
                    }`}
                    style={{ backgroundColor: color }}
                  />
                ))}
              </div>
            </div>
          </div>

          {/* カテゴリ一覧 */}
          <div>
            <label className="block text-gray-700 mb-2 font-medium">
              カテゴリ一覧（{categories.length}件）
            </label>
            {categories.length === 0 ? (
              <p className="text-gray-400 text-sm py-4 text-center">カテゴリがありません</p>
            ) : (
              <div className="space-y-2">
                {categories.map(cat => (
                  <div
                    key={cat.id}
                    className="flex items-center justify-between p-3 bg-gray-50 rounded-lg"
                  >
                    <div className="flex items-center gap-3">
                      <div
                        className="w-4 h-4 rounded-full flex-shrink-0"
                        style={{ backgroundColor: cat.color }}
                      />
                      <span className="text-gray-900">{cat.name}</span>
                    </div>
                    {currentUserRole === 'admin' && (
                      <button
                        onClick={() => onDelete(cat)}
                        className="p-1.5 text-red-500 hover:bg-red-50 rounded-lg transition-colors"
                        title="カテゴリを削除"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// マニュアル追加モーダル
interface ManualModalProps {
  organizationMembers: Member[];
  categories: ManualCategory[];
  onClose: () => void;
  onSave: (formData: FormData) => Promise<void>;
}

function ManualModal({ organizationMembers, categories, onClose, onSave }: ManualModalProps) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState(categories.length > 0 ? categories[0].id : '');
  const [shareType, setShareType] = useState('all');
  const [selectedMembers, setSelectedMembers] = useState<string[]>([]);
  const [file, setFile] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const toggleMember = (memberId: string) => {
    if (selectedMembers.includes(memberId)) {
      setSelectedMembers(selectedMembers.filter(id => id !== memberId));
    } else {
      setSelectedMembers([...selectedMembers, memberId]);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const selectedFile = e.target.files?.[0];
    if (selectedFile) {
      if (selectedFile.type !== 'application/pdf') {
        alert('PDFファイルのみアップロード可能です');
        return;
      }
      setFile(selectedFile);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    const droppedFile = e.dataTransfer.files[0];
    if (droppedFile) {
      if (droppedFile.type !== 'application/pdf') {
        alert('PDFファイルのみアップロード可能です');
        return;
      }
      setFile(droppedFile);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !file || !category) return;

    setSaving(true);
    const formData = new FormData();
    formData.append('title', title.trim());
    formData.append('description', description.trim());
    formData.append('category', category);
    formData.append('shareType', shareType);
    formData.append('sharedMemberIds', JSON.stringify(selectedMembers));
    formData.append('file', file);

    await onSave(formData);
    setSaving(false);
  };

  return (
    <div className="fixed inset-0 z-50 bg-white flex flex-col" style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}>
      {/* ヘッダー */}
      <div className="flex items-center justify-between px-4 sm:px-6 py-3 sm:py-4 border-b border-gray-200 flex-shrink-0">
        <h3 className="text-gray-900 font-bold">マニュアルを追加</h3>
        <button
          onClick={onClose}
          className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
        >
          <X className="w-5 h-5 text-gray-600" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-4 sm:py-6">
        <form onSubmit={handleSubmit} className="space-y-4 max-w-2xl mx-auto">
          {/* タイトル */}
          <div>
            <label className="block text-gray-700 mb-2">タイトル *</label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
              placeholder="マニュアルのタイトル"
              required
            />
          </div>

          {/* 説明 */}
          <div>
            <label className="block text-gray-700 mb-2">説明</label>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 min-h-[100px]"
              placeholder="マニュアルの説明（任意）"
            />
          </div>

          {/* カテゴリ */}
          <div>
            <label className="block text-gray-700 mb-2">カテゴリ *</label>
            {categories.length === 0 ? (
              <p className="text-gray-400 text-sm">カテゴリがありません。先に「カテゴリ管理」からカテゴリを追加してください。</p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {categories.map(cat => (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => setCategory(cat.id)}
                    className={`px-3 py-2 rounded-lg text-sm transition-colors ${
                      category === cat.id
                        ? 'text-white'
                        : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                    }`}
                    style={category === cat.id ? { backgroundColor: cat.color } : undefined}
                  >
                    {cat.name}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* 共有対象 */}
          <div>
            <label className="block text-gray-700 mb-2">共有対象 *</label>
            <div className="space-y-2">
              {SHARE_TYPES.map(type => {
                const Icon = type.icon;
                return (
                  <label
                    key={type.value}
                    className={`flex items-center gap-3 p-3 rounded-lg cursor-pointer border-2 transition-colors ${
                      shareType === type.value
                        ? 'border-blue-500 bg-blue-50'
                        : 'border-gray-200 hover:border-gray-300'
                    }`}
                  >
                    <input
                      type="radio"
                      name="shareType"
                      value={type.value}
                      checked={shareType === type.value}
                      onChange={(e) => setShareType(e.target.value)}
                      className="sr-only"
                    />
                    <Icon className={`w-5 h-5 ${shareType === type.value ? 'text-blue-600' : 'text-gray-400'}`} />
                    <div>
                      <p className={`font-medium ${shareType === type.value ? 'text-blue-600' : 'text-gray-700'}`}>
                        {type.label}
                      </p>
                      <p className="text-sm text-gray-500">{type.description}</p>
                    </div>
                  </label>
                );
              })}
            </div>
          </div>

          {/* 特定メンバー選択 */}
          {shareType === 'specific' && (
            <div>
              <label className="block text-gray-700 mb-2">
                共有するメンバー *
              </label>
              <div className="border border-gray-300 rounded-lg p-4 max-h-48 overflow-y-auto">
                {organizationMembers.map((member) => (
                  <label key={member.id} className="flex items-center py-2 hover:bg-gray-50 cursor-pointer rounded px-2">
                    <input
                      type="checkbox"
                      checked={selectedMembers.includes(member.id)}
                      onChange={() => toggleMember(member.id)}
                      className="w-4 h-4 text-blue-600 rounded focus:ring-2 focus:ring-blue-500"
                    />
                    <span className="ml-3 text-gray-700">{member.name}</span>
                  </label>
                ))}
              </div>
              {selectedMembers.length === 0 && (
                <p className="text-red-500 text-sm mt-1">共有するメンバーを1人以上選択してください</p>
              )}
            </div>
          )}

          {/* ファイルアップロード */}
          <div>
            <label className="block text-gray-700 mb-2">PDFファイル *</label>
            <div
              className={`border-2 border-dashed rounded-lg p-6 text-center transition-colors ${
                dragOver ? 'border-blue-500 bg-blue-50' : 'border-gray-300'
              }`}
              onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
              onDragLeave={() => setDragOver(false)}
              onDrop={handleDrop}
            >
              {file ? (
                <div className="flex items-center justify-center gap-3">
                  <FileText className="w-8 h-8 text-blue-600" />
                  <div className="text-left">
                    <p className="font-medium text-gray-900">{file.name}</p>
                    <p className="text-sm text-gray-500">
                      {(file.size / (1024 * 1024)).toFixed(2)} MB
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setFile(null)}
                    className="p-1 hover:bg-gray-100 rounded"
                  >
                    <X className="w-5 h-5 text-gray-500" />
                  </button>
                </div>
              ) : (
                <>
                  <Upload className="w-12 h-12 text-gray-400 mx-auto mb-2" />
                  <p className="text-gray-600 mb-2">
                    ファイルをドラッグ＆ドロップ
                  </p>
                  <p className="text-gray-400 text-sm mb-3">または</p>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="px-4 py-2 bg-blue-100 text-blue-700 rounded-lg hover:bg-blue-200 transition-colors"
                  >
                    ファイルを選択
                  </button>
                  <p className="text-gray-400 text-sm mt-2">PDFファイルのみ対応</p>
                </>
              )}
              <input
                ref={fileInputRef}
                type="file"
                accept=".pdf,application/pdf"
                onChange={handleFileChange}
                className="hidden"
              />
            </div>
          </div>

          {/* 送信ボタン */}
          <div className="flex justify-end gap-3 pt-4">
            <button
              type="button"
              onClick={onClose}
              className="px-6 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors"
            >
              キャンセル
            </button>
            <button
              type="submit"
              disabled={saving || !title.trim() || !file || !category || (shareType === 'specific' && selectedMembers.length === 0)}
              className="px-6 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
            >
              {saving ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  アップロード中...
                </>
              ) : (
                <>
                  <Upload className="w-4 h-4" />
                  アップロード
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
