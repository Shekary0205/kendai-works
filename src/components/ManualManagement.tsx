import React, { useState, useEffect, useRef } from 'react';
import { Plus, X, Search, FileText, Download, Trash2, Loader2, Users, Lock, Globe, Filter, Upload, ChevronDown } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { ConfirmDialog } from './ConfirmDialog';

interface Member {
  id: string;
  name: string;
}

interface Manual {
  id: string;
  title: string;
  description: string;
  category: 'manual' | 'notice' | 'executive' | 'event';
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
}

const CATEGORIES = [
  { value: 'manual', label: 'マニュアル', color: 'bg-blue-500' },
  { value: 'notice', label: '周知文書', color: 'bg-green-500' },
  { value: 'executive', label: '幹部内共有', color: 'bg-purple-500' },
  { value: 'event', label: 'イベント', color: 'bg-yellow-500' },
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
  currentUserRole
}: ManualManagementProps) {
  const [manuals, setManuals] = useState<Manual[]>([]);
  const [loading, setLoading] = useState(true);
  const [showAddModal, setShowAddModal] = useState(false);
  const [showPreviewModal, setShowPreviewModal] = useState(false);
  const [previewManual, setPreviewManual] = useState<Manual | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [filterCategory, setFilterCategory] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Manual | null>(null);
  const [downloading, setDownloading] = useState<string | null>(null);
  const [showFilterDropdown, setShowFilterDropdown] = useState(false);
  const supabase = createClient();

  // マニュアル一覧取得
  const fetchManuals = async () => {
    try {
      setLoading(true);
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
    } catch (error) {
      console.error('Failed to fetch manuals:', error);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchManuals();
  }, [organizationId, filterCategory]);

  // 検索実行（デバウンス）
  useEffect(() => {
    const timer = setTimeout(() => {
      fetchManuals();
    }, 300);
    return () => clearTimeout(timer);
  }, [searchQuery]);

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
        await fetchManuals();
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
        await fetchManuals();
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

  // PDFプレビューを開く
  const handleOpenPreview = async (manual: Manual) => {
    try {
      setPreviewManual(manual);
      setShowPreviewModal(true);
      setPreviewLoading(true);
      setPreviewUrl(null);

      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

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
        setPreviewUrl(result.downloadUrl);
      } else {
        alert(result.error || 'PDFの読み込みに失敗しました');
        setShowPreviewModal(false);
      }
    } catch (error) {
      console.error('Failed to load preview:', error);
      alert('PDFの読み込みに失敗しました');
      setShowPreviewModal(false);
    } finally {
      setPreviewLoading(false);
    }
  };

  // ダウンロード（端末に保存）
  const handleDownload = async (manual: Manual, e?: React.MouseEvent) => {
    if (e) {
      e.stopPropagation();
    }
    try {
      setDownloading(manual.id);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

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
        // ファイルをfetchしてBlobとしてダウンロード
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

  // カテゴリ情報取得
  const getCategoryInfo = (category: string) => {
    return CATEGORIES.find(c => c.value === category) || CATEGORIES[0];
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
    <div className="space-y-4 sm:space-y-6">
      {/* ヘッダー */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <div>
          <h2 className="text-gray-900 text-lg sm:text-xl font-bold">マニュアル</h2>
          <p className="text-gray-600 text-sm">{organizationName}の共有文書</p>
        </div>
        <button
          onClick={() => setShowAddModal(true)}
          className="inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all shadow-md text-sm sm:text-base"
        >
          <Plus className="w-5 h-5" />
          マニュアルを追加
        </button>
      </div>

      {/* 検索・フィルター */}
      <div className="bg-white rounded-2xl shadow-lg p-3 sm:p-4">
        <div className="flex flex-col gap-3">
          {/* 検索 */}
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-gray-400" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="タイトルや説明で検索..."
              className="w-full pl-10 pr-4 py-2.5 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm sm:text-base"
            />
          </div>

          {/* カテゴリフィルター - モバイル: ドロップダウン / PC: ボタン */}
          <div className="sm:hidden relative">
            <button
              onClick={() => setShowFilterDropdown(!showFilterDropdown)}
              className="flex items-center justify-between w-full px-4 py-2.5 border border-gray-300 rounded-lg text-sm"
            >
              <span className="flex items-center gap-2">
                <Filter className="w-4 h-4 text-gray-500" />
                {filterCategory ? getCategoryInfo(filterCategory).label : 'すべてのカテゴリ'}
              </span>
              <ChevronDown className={`w-4 h-4 text-gray-500 transition-transform ${showFilterDropdown ? 'rotate-180' : ''}`} />
            </button>
            {showFilterDropdown && (
              <div className="absolute top-full left-0 right-0 mt-1 bg-white border border-gray-200 rounded-lg shadow-lg z-10">
                <button
                  onClick={() => { setFilterCategory(null); setShowFilterDropdown(false); }}
                  className={`w-full px-4 py-3 text-left text-sm ${filterCategory === null ? 'bg-blue-50 text-blue-600' : 'hover:bg-gray-50'}`}
                >
                  すべて
                </button>
                {CATEGORIES.map(cat => (
                  <button
                    key={cat.value}
                    onClick={() => { setFilterCategory(cat.value); setShowFilterDropdown(false); }}
                    className={`w-full px-4 py-3 text-left text-sm flex items-center gap-2 ${filterCategory === cat.value ? 'bg-blue-50 text-blue-600' : 'hover:bg-gray-50'}`}
                  >
                    <span className={`w-2 h-2 rounded-full ${cat.color}`} />
                    {cat.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* カテゴリフィルター - PC */}
          <div className="hidden sm:flex flex-wrap gap-2 items-center">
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
            {CATEGORIES.map(cat => (
              <button
                key={cat.value}
                onClick={() => setFilterCategory(cat.value)}
                className={`px-3 py-1.5 rounded-lg text-sm transition-colors ${
                  filterCategory === cat.value
                    ? 'bg-blue-500 text-white'
                    : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                }`}
              >
                {cat.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* マニュアル一覧 */}
      <div className="bg-white rounded-2xl shadow-lg p-3 sm:p-6">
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
          <div className="grid gap-3">
            {manuals.map(manual => {
              const categoryInfo = getCategoryInfo(manual.category);
              const canDelete = manual.created_by === currentUserId || currentUserRole === 'admin';

              return (
                <div
                  key={manual.id}
                  onClick={() => handleOpenPreview(manual)}
                  className="flex flex-col sm:flex-row sm:items-center gap-3 p-3 sm:p-4 rounded-lg bg-gray-50 hover:bg-gray-100 transition-colors cursor-pointer"
                >
                  {/* 上部: アイコン + 情報 */}
                  <div className="flex items-start gap-3 flex-1 min-w-0">
                    {/* アイコン */}
                    <div className={`flex-shrink-0 w-10 h-10 sm:w-12 sm:h-12 rounded-lg ${categoryInfo.color} flex items-center justify-center`}>
                      <FileText className="w-5 h-5 sm:w-6 sm:h-6 text-white" />
                    </div>

                    {/* 情報 */}
                    <div className="flex-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2 mb-1">
                        <h3 className="font-medium text-gray-900 text-sm sm:text-base truncate">{manual.title}</h3>
                        <span className={`px-2 py-0.5 rounded-full text-xs text-white ${categoryInfo.color} whitespace-nowrap`}>
                          {categoryInfo.label}
                        </span>
                      </div>
                      {manual.description && (
                        <p className="text-xs sm:text-sm text-gray-500 truncate mb-1">{manual.description}</p>
                      )}
                      <div className="flex flex-wrap items-center gap-2 sm:gap-3 text-xs text-gray-400">
                        <span className="flex items-center gap-1">
                          <ShareTypeIcon shareType={manual.share_type} />
                          <span className="hidden sm:inline">{SHARE_TYPES.find(t => t.value === manual.share_type)?.label}</span>
                        </span>
                        <span className="truncate max-w-[100px] sm:max-w-none">{manual.file_name}</span>
                        <span>{formatFileSize(manual.file_size)}</span>
                        <span className="hidden sm:inline">{manual.createdByName}</span>
                        <span className="hidden sm:inline">{formatDate(manual.created_at)}</span>
                      </div>
                    </div>
                  </div>

                  {/* アクションボタン */}
                  <div className="flex items-center gap-2 self-end sm:self-center ml-auto">
                    <button
                      onClick={(e) => handleDownload(manual, e)}
                      disabled={downloading === manual.id}
                      className="p-2.5 text-blue-600 hover:bg-blue-50 rounded-lg transition-colors disabled:opacity-50"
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
                        className="p-2.5 text-red-600 hover:bg-red-50 rounded-lg transition-colors"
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

      {/* 追加モーダル */}
      {showAddModal && (
        <ManualModal
          organizationMembers={organizationMembers}
          onClose={() => setShowAddModal(false)}
          onSave={async (formData) => {
            const success = await createManual(formData);
            if (success) {
              setShowAddModal(false);
            }
          }}
        />
      )}

      {/* PDFプレビューモーダル */}
      {showPreviewModal && previewManual && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center">
          <div className="absolute inset-0 bg-black bg-opacity-50" onClick={() => {
            setShowPreviewModal(false);
            setPreviewManual(null);
            setPreviewUrl(null);
          }} />
          <div className="bg-white rounded-t-2xl sm:rounded-2xl shadow-2xl w-full sm:max-w-5xl h-[95vh] sm:h-[90vh] sm:mx-4 relative z-10 flex flex-col">
            {/* ヘッダー */}
            <div className="flex items-center justify-between p-3 sm:p-4 border-b border-gray-200">
              <div className="flex items-center gap-2 sm:gap-3 min-w-0 flex-1">
                <div className={`flex-shrink-0 w-8 h-8 sm:w-10 sm:h-10 rounded-lg ${getCategoryInfo(previewManual.category).color} flex items-center justify-center`}>
                  <FileText className="w-4 h-4 sm:w-5 sm:h-5 text-white" />
                </div>
                <div className="min-w-0 flex-1">
                  <h3 className="font-bold text-gray-900 text-sm sm:text-base truncate">{previewManual.title}</h3>
                  <p className="text-xs sm:text-sm text-gray-500 truncate">{previewManual.file_name}</p>
                </div>
              </div>
              <div className="flex items-center gap-1 sm:gap-2 flex-shrink-0">
                <button
                  onClick={() => handleDownload(previewManual)}
                  disabled={downloading === previewManual.id}
                  className="inline-flex items-center gap-1 sm:gap-2 px-2 sm:px-4 py-2 bg-blue-500 text-white rounded-lg hover:bg-blue-600 transition-colors disabled:opacity-50 text-xs sm:text-sm"
                >
                  {downloading === previewManual.id ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span className="hidden sm:inline">ダウンロード中...</span>
                    </>
                  ) : (
                    <>
                      <Download className="w-4 h-4" />
                      <span className="hidden sm:inline">ダウンロード</span>
                    </>
                  )}
                </button>
                <button
                  onClick={() => {
                    setShowPreviewModal(false);
                    setPreviewManual(null);
                    setPreviewUrl(null);
                  }}
                  className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
                >
                  <X className="w-5 h-5 text-gray-600" />
                </button>
              </div>
            </div>

            {/* PDFプレビュー */}
            <div className="flex-1 bg-gray-100 overflow-hidden">
              {previewLoading ? (
                <div className="flex items-center justify-center h-full">
                  <div className="text-center">
                    <Loader2 className="w-10 h-10 animate-spin text-blue-600 mx-auto mb-3" />
                    <p className="text-gray-600">PDFを読み込み中...</p>
                  </div>
                </div>
              ) : previewUrl ? (
                <iframe
                  src={previewUrl}
                  className="w-full h-full border-0"
                  title={previewManual.title}
                />
              ) : (
                <div className="flex items-center justify-center h-full">
                  <div className="text-center">
                    <FileText className="w-16 h-16 text-gray-400 mx-auto mb-3" />
                    <p className="text-gray-600">PDFを読み込めませんでした</p>
                  </div>
                </div>
              )}
            </div>

            {/* フッター情報 */}
            <div className="p-3 sm:p-4 border-t border-gray-200 bg-gray-50">
              <div className="flex flex-wrap items-center gap-2 sm:gap-4 text-xs sm:text-sm text-gray-500">
                <span className="flex items-center gap-1">
                  <ShareTypeIcon shareType={previewManual.share_type} />
                  {SHARE_TYPES.find(t => t.value === previewManual.share_type)?.label}
                </span>
                <span>{formatFileSize(previewManual.file_size)}</span>
                <span>{previewManual.createdByName}</span>
                <span>{formatDate(previewManual.created_at)}</span>
              </div>
              {previewManual.description && (
                <p className="mt-2 text-xs sm:text-sm text-gray-600">{previewManual.description}</p>
              )}
            </div>
          </div>
        </div>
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
    </div>
  );
}

// マニュアル追加モーダル
interface ManualModalProps {
  organizationMembers: Member[];
  onClose: () => void;
  onSave: (formData: FormData) => Promise<void>;
}

function ManualModal({ organizationMembers, onClose, onSave }: ManualModalProps) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState('manual');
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
    if (!title.trim() || !file) return;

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
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center">
      <div className="absolute inset-0 bg-black bg-opacity-50" onClick={onClose} />
      <div className="bg-white rounded-t-2xl sm:rounded-2xl shadow-2xl w-full sm:max-w-2xl max-h-[95vh] sm:max-h-[90vh] overflow-y-auto relative z-10">
        {/* ヘッダー */}
        <div className="sticky top-0 bg-white border-b border-gray-200 px-4 sm:px-6 py-4 flex items-center justify-between">
          <h3 className="text-gray-900 text-base sm:text-lg font-bold">マニュアルを追加</h3>
          <button
            onClick={onClose}
            className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
          >
            <X className="w-5 h-5 text-gray-600" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-4 sm:p-6 space-y-4">
          {/* タイトル */}
          <div>
            <label className="block text-gray-700 text-sm sm:text-base mb-2">タイトル *</label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="w-full px-4 py-2.5 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm sm:text-base"
              placeholder="マニュアルのタイトル"
              required
            />
          </div>

          {/* 説明 */}
          <div>
            <label className="block text-gray-700 text-sm sm:text-base mb-2">説明</label>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="w-full px-4 py-2.5 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 min-h-[80px] text-sm sm:text-base"
              placeholder="マニュアルの説明（任意）"
            />
          </div>

          {/* カテゴリ */}
          <div>
            <label className="block text-gray-700 text-sm sm:text-base mb-2">カテゴリ *</label>
            <div className="grid grid-cols-2 gap-2">
              {CATEGORIES.map(cat => (
                <button
                  key={cat.value}
                  type="button"
                  onClick={() => setCategory(cat.value)}
                  className={`px-3 py-2.5 rounded-lg text-sm transition-colors ${
                    category === cat.value
                      ? `${cat.color} text-white`
                      : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                  }`}
                >
                  {cat.label}
                </button>
              ))}
            </div>
          </div>

          {/* 共有対象 */}
          <div>
            <label className="block text-gray-700 text-sm sm:text-base mb-2">共有対象 *</label>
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
                    <Icon className={`w-5 h-5 flex-shrink-0 ${shareType === type.value ? 'text-blue-600' : 'text-gray-400'}`} />
                    <div className="min-w-0">
                      <p className={`font-medium text-sm sm:text-base ${shareType === type.value ? 'text-blue-600' : 'text-gray-700'}`}>
                        {type.label}
                      </p>
                      <p className="text-xs sm:text-sm text-gray-500">{type.description}</p>
                    </div>
                  </label>
                );
              })}
            </div>
          </div>

          {/* 特定メンバー選択 */}
          {shareType === 'specific' && (
            <div>
              <label className="block text-gray-700 text-sm sm:text-base mb-2">
                共有するメンバー *
              </label>
              <div className="border border-gray-300 rounded-lg p-3 sm:p-4 max-h-48 overflow-y-auto">
                {organizationMembers.map((member) => (
                  <label key={member.id} className="flex items-center py-2 hover:bg-gray-50 cursor-pointer rounded px-2">
                    <input
                      type="checkbox"
                      checked={selectedMembers.includes(member.id)}
                      onChange={() => toggleMember(member.id)}
                      className="w-4 h-4 text-blue-600 rounded focus:ring-2 focus:ring-blue-500"
                    />
                    <span className="ml-3 text-gray-700 text-sm sm:text-base">{member.name}</span>
                  </label>
                ))}
              </div>
              {selectedMembers.length === 0 && (
                <p className="text-red-500 text-xs sm:text-sm mt-1">共有するメンバーを1人以上選択してください</p>
              )}
            </div>
          )}

          {/* ファイルアップロード */}
          <div>
            <label className="block text-gray-700 text-sm sm:text-base mb-2">PDFファイル *</label>
            <div
              className={`border-2 border-dashed rounded-lg p-4 sm:p-6 text-center transition-colors ${
                dragOver ? 'border-blue-500 bg-blue-50' : 'border-gray-300'
              }`}
              onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
              onDragLeave={() => setDragOver(false)}
              onDrop={handleDrop}
            >
              {file ? (
                <div className="flex items-center justify-center gap-3">
                  <FileText className="w-8 h-8 text-blue-600 flex-shrink-0" />
                  <div className="text-left min-w-0">
                    <p className="font-medium text-gray-900 text-sm truncate">{file.name}</p>
                    <p className="text-xs text-gray-500">
                      {(file.size / (1024 * 1024)).toFixed(2)} MB
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setFile(null)}
                    className="p-1 hover:bg-gray-100 rounded flex-shrink-0"
                  >
                    <X className="w-5 h-5 text-gray-500" />
                  </button>
                </div>
              ) : (
                <>
                  <Upload className="w-10 h-10 text-gray-400 mx-auto mb-2" />
                  <p className="text-gray-600 text-sm mb-2">
                    ファイルをドラッグ＆ドロップ
                  </p>
                  <p className="text-gray-400 text-xs mb-3">または</p>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="px-4 py-2 bg-blue-100 text-blue-700 rounded-lg hover:bg-blue-200 transition-colors text-sm"
                  >
                    ファイルを選択
                  </button>
                  <p className="text-gray-400 text-xs mt-2">PDFファイルのみ対応</p>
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
          <div className="flex flex-col-reverse sm:flex-row justify-end gap-2 sm:gap-3 pt-4">
            <button
              type="button"
              onClick={onClose}
              className="w-full sm:w-auto px-6 py-2.5 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors text-sm sm:text-base"
            >
              キャンセル
            </button>
            <button
              type="submit"
              disabled={saving || !title.trim() || !file || (shareType === 'specific' && selectedMembers.length === 0)}
              className="w-full sm:w-auto px-6 py-2.5 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2 text-sm sm:text-base"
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
