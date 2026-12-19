import React, { useState, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { Plus, X, Search, FileText, Download, Trash2, Loader2, Users, Lock, Globe, Upload, Eye, Tag, ChevronLeft, MoreHorizontal, Check, FileQuestion } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { MemberSearchInput, useMemberSearch } from './MemberSearchInput';
import { ConfirmDialog } from './ConfirmDialog';
import { useBackButtonClose } from '../hooks/useBackButtonClose';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { usePcLayout } from '../hooks/usePcLayout';
import { PcPageHead, pcWide } from './PcPageHead';
import { PdfView } from './PdfViewer';
import { saveFile, savedMessage } from '../utils/saveFile';
import { kwToast } from '../utils/kwToast';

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
  // 一覧取得時に事前生成される署名URL (1時間有効)。タップ後の追加 fetch を避け
  // ホワイトアウト時間をなくすために使用。古いサーバーレスポンスにはまだ
  // 含まれない可能性があるためオプショナル。
  pdf_url?: string;
}

interface ManualManagementProps {
  organizationName: string;
  organizationId: string;
  organizationMembers: Member[];
  currentUserId: string;
  currentUserRole: 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager';
  onModalOpenChange?: (open: boolean) => void;
  /** 通知から開くマニュアル (読み込めたらこのマニュアルの詳細を出す) */
  initialManualId?: string | null;
  onInitialManualHandled?: () => void;
}

const CATEGORY_COLORS = [
  '#3B82F6', '#10B981', '#8B5CF6', '#F59E0B', '#EF4444', '#EC4899', '#06B6D4', '#6366F1',
];

// マニュアルPDFのサイズ上限（サーバー側と同じ20MB）
const MAX_FILE_BYTES = 20 * 1024 * 1024;

const SHARE_TYPES = [
  { value: 'all', label: '全体に公開', icon: Globe, description: '団体の全メンバーが閲覧可能' },
  { value: 'admin', label: '管理者のみ', icon: Lock, description: '管理者権限を持つメンバーのみ' },
  { value: 'specific', label: '特定メンバー', icon: Users, description: '選択したメンバーのみ' },
];

// 画面の土台 (灰色の背景・スクロールは Dashboard 側の包みが持つ)
const kwRoot: React.CSSProperties = { overflow: 'visible', minHeight: '100%', maxWidth: 672, margin: '0 auto', background: 'transparent' };

export function ManualManagement({
  organizationName,
  organizationId,
  organizationMembers,
  currentUserId,
  currentUserRole,
  onModalOpenChange,
  initialManualId,
  onInitialManualHandled,
}: ManualManagementProps) {
  const [manuals, setManuals] = useState<Manual[]>([]);
  const [categories, setCategories] = useState<ManualCategory[]>([]);
  const isPc = usePcLayout();
  const [loading, setLoading] = useState(true);
  const [showAddModal, setShowAddModal] = useState(false);
  const [showCategoryModal, setShowCategoryModal] = useState(false);
  // カテゴリ追加は管理者・書記のみ
  const canManageCategories = currentUserRole === 'admin' || currentUserRole === 'secretary';
  const [filterCategory, setFilterCategory] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Manual | null>(null);
  const [showDeleteCategoryConfirm, setShowDeleteCategoryConfirm] = useState(false);
  const [deleteCategoryTarget, setDeleteCategoryTarget] = useState<ManualCategory | null>(null);
  const [downloading, setDownloading] = useState<string | null>(null);
  // 「…」の操作シート
  const [showMenu, setShowMenu] = useState(false);
  const [menuTarget, setMenuTarget] = useState<Manual | null>(null);
  const menuModal = useAnimatedModal(showMenu, () => setShowMenu(false));
  // 詳細画面
  const [showDetail, setShowDetail] = useState(false);
  const [detailTarget, setDetailTarget] = useState<Manual | null>(null);
  const detailModal = useAnimatedModal(showDetail, () => setShowDetail(false));
  const openDetail = (manual: Manual) => { setDetailTarget(manual); setShowDetail(true); };
  // PDF の表示 (スマホは全画面の窓、PC は右側)
  const [showPdf, setShowPdf] = useState(false);
  const [pdfTarget, setPdfTarget] = useState<Manual | null>(null);
  const pdfModal = useAnimatedModal(showPdf && !isPc, () => setShowPdf(false));
  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null);

  // supabaseクライアントを遅延初期化
  if (!supabaseRef.current) {
    supabaseRef.current = createClient();
  }
  const supabase = supabaseRef.current;

  // モーダル/カテゴリ管理表示中はタブバーを非表示にする (Dashboard 経由)
  useEffect(() => {
    const anyOpen = showAddModal || showCategoryModal || showDetail || (showPdf && !isPc);
    onModalOpenChange?.(anyOpen);
  }, [showAddModal, showCategoryModal, showDetail, showPdf, isPc, onModalOpenChange]);

  useEffect(() => {
    return () => onModalOpenChange?.(false);
  }, [onModalOpenChange]);

  // 戻るボタン/開閉アニメーションは各モーダル側の useAnimatedModal で処理する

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

  // 通知から開くマニュアル: 一覧が読み込めたら詳細を出す (見つからなければ一覧のまま)
  useEffect(() => {
    if (!initialManualId || loading) return;
    const target = manuals.find(m => m.id === initialManualId);
    if (target) openDetail(target);
    onInitialManualHandled?.();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialManualId, loading, manuals]);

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

  // PDF の署名 URL を取り直す (一覧で配られた URL は 1 時間で切れるため、読めなかったときに使う)
  const fetchDownloadUrl = useCallback(async (manual: Manual): Promise<{ downloadUrl: string; fileName: string }> => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('ログインし直してください');
    const response = await fetch(
      `https://${projectId}.supabase.co/functions/v1/make-server-04680042/manuals/${organizationId}/${manual.id}/download`,
      { headers: { 'Authorization': `Bearer ${session.access_token}` } }
    );
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.success) throw new Error(result.error || 'ファイルを開けませんでした');
    return { downloadUrl: result.downloadUrl as string, fileName: (result.fileName as string) || manual.file_name };
  }, [supabase, organizationId]);

  // PDF をアプリ内で表示する (以前は別タブ・外部ブラウザで開いていた)。
  // スマホは全画面の窓、PC は一覧の右側に出す (Google Drive のファイル表示と同じ形)。
  const handleViewPdf = (manual: Manual, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    setPdfTarget(manual);
    setShowPdf(true);
  };
  const closePdf = () => {
    if (isPc) { setShowPdf(false); setPdfTarget(null); return; }
    pdfModal.requestClose();
  };

  // ダウンロード（端末に保存）- ダウンロードボタン用（PC用）
  const handleDownload = async (manual: Manual, e?: React.MouseEvent) => {
    if (e) {
      e.stopPropagation();
    }
    try {
      setDownloading(manual.id);
      // 表示中の PDF はもう手元にあるので、それを保存する
      const cached = manualPdfCache.get(manual.id);
      let blob: Blob;
      let fileName = manual.file_name;
      if (cached) {
        blob = new Blob([cached], { type: 'application/pdf' });
      } else {
        const result = await fetchDownloadUrl(manual);
        fileName = result.fileName;
        const fileResponse = await fetch(result.downloadUrl);
        if (!fileResponse.ok) throw new Error('ダウンロードに失敗しました');
        blob = await fileResponse.blob();
      }
      const r = await saveFile(blob, fileName);
      const msg = savedMessage(r);
      if (msg) kwToast(msg);
    } catch (error: any) {
      console.error('Failed to download:', error);
      alert(error?.message || 'ダウンロードに失敗しました');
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
      <div className="kw" style={{ ...kwRoot, alignItems: 'center', justifyContent: 'center', minHeight: 400 }}>
        <Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} />
        <p className="kw-sub" style={{ marginTop: 8 }}>マニュアルを読み込み中...</p>
      </div>
    );
  }

  const menuManual = menuTarget;
  const menuRow: React.CSSProperties = { width: '100%', textAlign: 'left' };
  const menuIconStyle: React.CSSProperties = { width: 20, height: 20, flex: 'none' };
  const closeMenuThen = (fn: () => void) => { setShowMenu(false); fn(); };

  return (
    <div className={`kw kw-enter${isPc ? ' pc-split' : ''}`} style={isPc ? { ...pcWide(kwRoot), margin: 0 } : kwRoot}>
      {/* PC: 右側に選んだマニュアルの PDF */}
      {isPc && !(showPdf && pdfTarget) && createPortal(
        <div className="kw pc-pane is-empty">マニュアルを選ぶと、ここに PDF が出ます</div>,
        document.body,
      )}
      {isPc ? (
        <PcPageHead title={<span style={{ whiteSpace: 'nowrap' }}>マニュアル</span>}>
          {canManageCategories && (
            <button className="kw-btn is-tonal is-sm" onClick={() => setShowCategoryModal(true)}><Tag />カテゴリ</button>
          )}
          <button className="kw-btn is-primary is-sm" onClick={() => setShowAddModal(true)}><Plus />追加</button>
        </PcPageHead>
      ) : (
      <header className="kw-top is-sub">
        <button className="kw-icon-btn" aria-label="戻る" onClick={() => window.history.back()}><ChevronLeft /></button>
        <h1>マニュアル</h1>
        {/* カテゴリの追加は管理者・書記のみ（サーバー側でも制限） */}
        {canManageCategories ? (
          <button className="kw-icon-btn" aria-label="カテゴリ管理" onClick={() => setShowCategoryModal(true)}><Tag /></button>
        ) : <span className="kw-top-space" />}
      </header>
      )}

      <main className="kw-body" style={{ gap: 14 }}>
        {!isPc && <span className="kw-sub" style={{ padding: '0 4px' }}>{organizationName}の共有文書</span>}

        {/* 検索 */}
        <div className="kw-search">
          <Search />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="タイトルや説明で検索"
            aria-label="検索"
          />
        </div>

        {/* カテゴリフィルター */}
        <div className={`kw-chips is-white${isPc ? '' : ' is-scroll'}`} style={isPc ? { flexWrap: 'wrap' } : { marginRight: -16, paddingRight: 16 }}>
          <button className={`kw-chip${filterCategory === null ? ' is-on' : ''}`} aria-pressed={filterCategory === null} onClick={() => setFilterCategory(null)}>すべて</button>
          {categories.map(cat => (
            <button
              key={cat.id}
              className={`kw-chip${filterCategory === cat.id ? ' is-on' : ''}`}
              aria-pressed={filterCategory === cat.id}
              onClick={() => setFilterCategory(cat.id)}
            >
              <span className="kw-color" style={{ background: cat.color }} />
              {cat.name}
            </button>
          ))}
        </div>

        {/* マニュアル一覧 */}
        {manuals.length === 0 ? (
          <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', padding: '40px 20px', gap: 10 }}>
            <span className="kw-ic"><FileText /></span>
            <b>マニュアルがありません</b>
            <span className="kw-sub">「マニュアルを追加」から追加できます</span>
          </div>
        ) : (
          <div className="kw-group">
            {manuals.map(manual => {
              const categoryInfo = getCategoryInfo(manual.category);
              const shareLabel = SHARE_TYPES.find(t => t.value === manual.share_type)?.label;

              return (
                <div
                  key={manual.id}
                  className="kw-row kw-press"
                  // PC は押すと右側に PDF を出す (Google Drive と同じ)。スマホは詳細画面へ
                  onClick={() => (isPc ? handleViewPdf(manual) : openDetail(manual))}
                  aria-current={isPc && showPdf && pdfTarget?.id === manual.id ? 'true' : undefined}
                  style={{ cursor: 'pointer', alignItems: 'flex-start', background: isPc && showPdf && pdfTarget?.id === manual.id ? 'var(--kw-p-soft)' : undefined }}
                >
                  <span className="kw-ic" style={{ background: `${categoryInfo.color}22`, color: categoryInfo.color }}>
                    <FileText />
                  </span>
                  <span className="kw-row-main" style={{ paddingTop: 2 }}>
                    <b className="kw-ellip">{manual.title}</b>
                    <span className="kw-ellip">{categoryInfo.name} ・ {shareLabel}</span>
                    {manual.description && (
                      <span style={{ overflowWrap: 'anywhere', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{manual.description}</span>
                    )}
                    <span className="kw-num" style={{ overflowWrap: 'anywhere' }}>
                      {manual.file_name} ・ {formatFileSize(manual.file_size)} ・ {manual.createdByName} ・ {formatDate(manual.created_at)}
                    </span>
                  </span>
                  {!isPc && (
                  <button
                    className="kw-icon-btn is-bare"
                    aria-label="このマニュアルの操作"
                    disabled={downloading === manual.id}
                    style={{ marginRight: -10, color: '#8A909C' }}
                    onClick={(e) => {
                      e.stopPropagation();
                      setMenuTarget(manual);
                      setShowMenu(true);
                    }}
                  >
                    {downloading === manual.id ? <Loader2 className="animate-spin" /> : <MoreHorizontal />}
                  </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </main>

      {!isPc && (
      <div className="kw-actionbar" style={{ position: 'sticky', bottom: 0, zIndex: 2, background: 'linear-gradient(to top, var(--kw-bg) 70%, transparent)', paddingBottom: 'calc(16px + env(safe-area-inset-bottom, 0px))' }}>
        <button className="kw-btn is-primary" onClick={() => setShowAddModal(true)}><Plus />マニュアルを追加</button>
      </div>
      )}

      {/* マニュアル詳細 */}
      {detailModal.render && detailTarget && (() => {
        const dm = manuals.find(m => m.id === detailTarget.id) || detailTarget;
        return (
          <ManualDetail
            manual={dm}
            closing={detailModal.closing}
            categoryInfo={getCategoryInfo(dm.category)}
            canDelete={dm.created_by === currentUserId || currentUserRole === 'admin'}
            busy={downloading === dm.id}
            formatDate={formatDate}
            formatFileSize={formatFileSize}
            onClose={detailModal.requestClose}
            onView={() => handleViewPdf(dm)}
            onDownload={() => handleDownload(dm)}
            onDelete={() => {
              detailModal.requestClose();
              setTimeout(() => { setDeleteTarget(dm); setShowDeleteConfirm(true); }, 260);
            }}
          />
        );
      })()}

      {/* PDF の表示 (スマホは全画面の窓、PC は右側) */}
      {pdfTarget && (isPc ? showPdf : pdfModal.render) && (() => {
        const pm = manuals.find(m => m.id === pdfTarget.id) || pdfTarget;
        const canDelete = pm.created_by === currentUserId || currentUserRole === 'admin';
        return (
          <ManualPdfWindow
            manual={pm}
            isPc={isPc}
            closing={!isPc && pdfModal.closing}
            categoryInfo={getCategoryInfo(pm.category)}
            canDelete={canDelete}
            busy={downloading === pm.id}
            formatDate={formatDate}
            formatFileSize={formatFileSize}
            fetchDownloadUrl={fetchDownloadUrl}
            onClose={closePdf}
            onDownload={() => handleDownload(pm)}
            onDelete={() => {
              closePdf();
              setTimeout(() => { setDeleteTarget(pm); setShowDeleteConfirm(true); }, isPc ? 0 : 260);
            }}
          />
        );
      })()}

      {/* 「…」の操作: PDF表示・ダウンロード・削除 */}
      {menuModal.render && menuManual && createPortal(
        <div className={`kw${menuModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={menuModal.requestClose} />
          <div className="kw-sheet" style={{ gap: 16, paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <h2 className="kw-ellip">{menuManual.title}</h2>
            <div className="kw-group" style={{ background: 'var(--kw-soft)' }}>
              <button type="button" className="kw-row" style={menuRow} onClick={() => closeMenuThen(() => handleViewPdf(menuManual))}>
                <Eye style={menuIconStyle} /><span className="kw-row-main"><b>PDFを表示</b></span>
              </button>
              <button type="button" className="kw-row" style={menuRow} onClick={() => closeMenuThen(() => handleDownload(menuManual))}>
                <Download style={menuIconStyle} /><span className="kw-row-main"><b>ダウンロード</b></span>
              </button>
              {(menuManual.created_by === currentUserId || currentUserRole === 'admin') && (
                <button
                  type="button"
                  className="kw-row"
                  style={{ ...menuRow, color: 'var(--kw-ng)' }}
                  onClick={() => closeMenuThen(() => { setDeleteTarget(menuManual); setShowDeleteConfirm(true); })}
                >
                  <Trash2 style={menuIconStyle} /><span className="kw-row-main"><b>削除</b></span>
                </button>
              )}
            </div>
          </div>
        </div>
      , document.body)}

      {/* マニュアル追加モーダル */}
      <ManualModal
        isOpen={showAddModal}
        organizationId={organizationId}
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

      {/* カテゴリ管理モーダル */}
      <CategoryManageModal
        isOpen={showCategoryModal}
        categories={categories}
        currentUserRole={currentUserRole}
        onClose={() => setShowCategoryModal(false)}
        onAdd={addCategory}
        onDelete={(cat) => {
          setDeleteCategoryTarget(cat);
          setShowDeleteCategoryConfirm(true);
        }}
      />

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
    </div>
  );
}

// ===== PDF をアプリ内で表示する =====

// 開いた PDF を少しだけ覚えておく (行き来したとき・ダウンロードのときに取り直さない)
const manualPdfCache = new Map<string, ArrayBuffer>();
const MANUAL_PDF_CACHE_MAX = 3;
function rememberPdf(id: string, data: ArrayBuffer) {
  manualPdfCache.delete(id);
  manualPdfCache.set(id, data);
  while (manualPdfCache.size > MANUAL_PDF_CACHE_MAX) {
    const oldest = manualPdfCache.keys().next().value;
    if (oldest === undefined) break;
    manualPdfCache.delete(oldest);
  }
}

// 署名 URL から PDF を読む。一覧で配られた URL が切れていたら取り直す。
async function loadManualPdf(
  manual: Manual,
  fetchDownloadUrl: (m: Manual) => Promise<{ downloadUrl: string }>,
  signal: AbortSignal,
): Promise<ArrayBuffer> {
  const cached = manualPdfCache.get(manual.id);
  if (cached) return cached;
  const read = async (url: string) => {
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.arrayBuffer();
  };
  let data: ArrayBuffer;
  try {
    if (!manual.pdf_url) throw new Error('no url');
    data = await read(manual.pdf_url);
  } catch (e) {
    if (signal.aborted) throw e;
    const { downloadUrl } = await fetchDownloadUrl(manual);
    data = await read(downloadUrl);
  }
  rememberPdf(manual.id, data);
  return data;
}

function ManualPdfView({ manual, fetchDownloadUrl }: { manual: Manual; fetchDownloadUrl: (m: Manual) => Promise<{ downloadUrl: string }> }) {
  const [state, setState] = useState<{ kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'pdf'; data: ArrayBuffer }>(
    () => {
      const cached = manualPdfCache.get(manual.id);
      return cached ? { kind: 'pdf', data: cached } : { kind: 'loading' };
    }
  );
  useEffect(() => {
    const cached = manualPdfCache.get(manual.id);
    if (cached) { setState({ kind: 'pdf', data: cached }); return; }
    const ctrl = new AbortController();
    setState({ kind: 'loading' });
    loadManualPdf(manual, fetchDownloadUrl, ctrl.signal)
      .then((data) => { if (!ctrl.signal.aborted) setState({ kind: 'pdf', data }); })
      .catch((e: any) => {
        if (ctrl.signal.aborted) return;
        console.error('[Manual] pdf fetch error:', e);
        setState({ kind: 'error', message: e?.message && !/^HTTP|fetch/i.test(e.message) ? e.message : 'PDF を読み込めませんでした。通信を確かめて、もう一度開いてください' });
      });
    return () => ctrl.abort();
    // pdf_url は一覧の取り直しで毎回変わるので、同じマニュアルなら読み直さない
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [manual.id]);

  if (state.kind === 'loading') {
    return (
      <div className="kw-drive-empty">
        <Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} />
        <span className="kw-sub">読み込んでいます</span>
      </div>
    );
  }
  if (state.kind === 'error') {
    return (
      <div className="kw-drive-empty">
        <span className="kw-ic is-ng"><FileQuestion /></span>
        <span className="kw-sub" style={{ textAlign: 'center' }}>{state.message}</span>
      </div>
    );
  }
  return <PdfView data={state.data} errorText="PDF を表示できませんでした。「ダウンロード」から端末で開いてください" />;
}

interface ManualPdfWindowProps {
  manual: Manual;
  isPc: boolean;
  closing?: boolean;
  categoryInfo: { name: string; color: string };
  canDelete: boolean;
  busy: boolean;
  formatDate: (d: string) => string;
  formatFileSize: (b: number) => string;
  fetchDownloadUrl: (m: Manual) => Promise<{ downloadUrl: string }>;
  onClose: () => void;
  onDownload: () => void;
  onDelete: () => void;
}

// スマホ: 全画面の窓 / PC: 一覧の右側 (GoogleDriveSettings の FileDetail と同じ形)
function ManualPdfWindow({ manual, isPc, closing, categoryInfo, canDelete, busy, formatDate, formatFileSize, fetchDownloadUrl, onClose, onDownload, onDelete }: ManualPdfWindowProps) {
  const share = SHARE_TYPES.find(t => t.value === manual.share_type);
  const info = [
    categoryInfo.name,
    share?.label,
    formatFileSize(manual.file_size),
    manual.createdByName,
    formatDate(manual.created_at),
  ].filter(Boolean).join(' ・ ');

  const downloadBtn = (
    <button type="button" className="kw-btn is-primary is-sm" disabled={busy} onClick={onDownload}>
      {busy ? <Loader2 className="animate-spin" /> : <Download />}ダウンロード
    </button>
  );
  const deleteBtn = canDelete && (
    <button type="button" className="kw-btn is-text is-sm" style={{ color: 'var(--kw-ng)' }} onClick={onDelete}>
      <Trash2 />削除
    </button>
  );

  const body = (
    <main className="kw-body" style={{ gap: 16, ...(isPc ? { overflowY: 'auto', overscrollBehavior: 'contain', minHeight: 0 } : {}) }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <h2 style={{ fontSize: isPc ? 22 : 19, fontWeight: 700, lineHeight: 1.4, overflowWrap: 'anywhere' }}>{manual.title}</h2>
        <span className="kw-sub">{info}</span>
        {isPc && manual.description && (
          <p style={{ margin: '4px 0 0', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 14, lineHeight: 1.7 }}>{manual.description}</p>
        )}
        {isPc && manual.share_type === 'specific' && (
          <span className="kw-sub" style={{ overflowWrap: 'anywhere' }}>見られるメンバー: {(manual.sharedMembers || []).map(m => m.name).join('、') || 'なし'}</span>
        )}
      </div>
      {!isPc && <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>{downloadBtn}</div>}
      <div className="kw-card kw-drive-view">
        <ManualPdfView manual={manual} fetchDownloadUrl={fetchDownloadUrl} />
      </div>
    </main>
  );

  if (isPc) {
    return createPortal(
      <div className={`kw pc-pane${closing ? ' is-closing' : ''}`} key={manual.id}>
        <div className="pc-pane-head">
          <button type="button" className="pc-acc-back" style={{ margin: 0 }} onClick={onClose}><X />閉じる</button>
          <span style={{ flex: 1 }} />
          {downloadBtn}
          {deleteBtn}
        </div>
        {body}
      </div>,
      document.body,
    );
  }
  return createPortal(
    <div
      className={`kw kw-full kw-enter${closing ? ' is-closing' : ''}`}
      style={{ position: 'fixed', inset: 0, zIndex: 60, overflowX: 'hidden', overflowY: 'auto', overscrollBehavior: 'contain', paddingTop: 'env(safe-area-inset-top, 0px)' }}
    >
      <div style={{ width: '100%', maxWidth: 720, margin: '0 auto', minHeight: '100%', display: 'flex', flexDirection: 'column' }}>
        <header className="kw-top is-sub">
          <button type="button" className="kw-icon-btn" aria-label="戻る" onClick={onClose}><ChevronLeft /></button>
          <h1 className="kw-ellip">PDF</h1>
          <span className="kw-top-space" />
        </header>
        {body}
      </div>
    </div>,
    document.body,
  );
}

// マニュアル詳細（全画面。PC では中央の窓）
interface ManualDetailProps {
  manual: Manual;
  closing: boolean;
  categoryInfo: { name: string; color: string };
  canDelete: boolean;
  busy: boolean;
  formatDate: (d: string) => string;
  formatFileSize: (b: number) => string;
  onClose: () => void;
  onView: () => void;
  onDownload: () => void;
  onDelete: () => void;
}

function ManualDetail({ manual, closing, categoryInfo, canDelete, busy, formatDate, formatFileSize, onClose, onView, onDownload, onDelete }: ManualDetailProps) {
  const share = SHARE_TYPES.find(t => t.value === manual.share_type);
  const ShareIcon = share?.icon;
  const kv = (label: string, value: React.ReactNode) => (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, fontSize: 15 }}>
      <span style={{ color: 'var(--kw-sub)', flex: 'none' }}>{label}</span>
      <b className="kw-num" style={{ fontWeight: 600, textAlign: 'right', minWidth: 0, overflowWrap: 'anywhere' }}>{value}</b>
    </div>
  );
  return createPortal(
    <div
      // 閉じるときは is-closing でほかの窓と同じ動き(kw.css / pc.css の kw-full)にする。
      // 以前の opacity の切り替えは kw-enter の動き(最後の状態を保つ)に上書きされて効かず、
      // さらに「透明=自分で閉じている」と見なされて共通の閉じる動き(utils/modalExit.ts)も
      // 付かなかったため、一瞬で消えていた。
      className={`kw kw-full kw-enter is-wide is-fit${closing ? ' is-closing' : ''}`}
      style={{
        position: 'fixed', inset: 0, zIndex: 50, overflow: 'hidden',
        paddingTop: 'env(safe-area-inset-top, 0px)',
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', width: '100%', maxWidth: 672, margin: '0 auto', flex: 1, minHeight: 0 }}>
        <header className="kw-top is-sub">
          <button type="button" className="kw-icon-btn" aria-label="戻る" onClick={onClose}><ChevronLeft /></button>
          <h1>マニュアル詳細</h1>
          <span className="kw-top-space" />
        </header>

        <main className="kw-body" style={{ gap: 16, overflowY: 'auto', minHeight: 0, overscrollBehavior: 'contain' }}>
          {/* PC は左に題名と説明、右にファイルの情報。スマホは今までどおり縦1列 */}
          <div className="kw-cols">
          <div>
          <div className="kw-card" style={{ gap: 16 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'flex-start' }}>
              <span className="kw-pill" style={{ background: `${categoryInfo.color}22`, color: categoryInfo.color }}>{categoryInfo.name}</span>
              <h2 style={{ fontSize: 22, lineHeight: 1.4, overflowWrap: 'anywhere' }}>{manual.title}</h2>
            </div>
            <div>
              <div style={{ marginBottom: 6, fontSize: 13, color: 'var(--kw-sub)', fontWeight: 600 }}>説明</div>
              {manual.description ? (
                <p style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', overflowWrap: 'anywhere', fontSize: 15, lineHeight: 1.7, margin: 0 }}>{manual.description}</p>
              ) : (
                <span className="kw-sub">説明はありません</span>
              )}
            </div>
          </div>
          </div>
          <div>
          <div className="kw-card" style={{ gap: 10 }}>
            {kv('ファイル名', manual.file_name)}
            {kv('サイズ', formatFileSize(manual.file_size))}
            {kv('追加した人', manual.createdByName)}
            {kv('追加日', formatDate(manual.created_at))}
            {kv('公開範囲', (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                {ShareIcon && <ShareIcon style={{ width: 16, height: 16 }} />}{share?.label}
              </span>
            ))}
            {manual.share_type === 'specific' && (
              <div style={{ paddingTop: 10, borderTop: '1px solid var(--kw-line)', display: 'flex', flexDirection: 'column', gap: 8 }}>
                <span style={{ color: 'var(--kw-sub)', fontSize: 13 }}>見られるメンバー（{manual.sharedMembers?.length || 0}人）</span>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {(manual.sharedMembers || []).map(m => (
                    <span key={m.id} className="kw-pill is-info" style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' }}>{m.name}</span>
                  ))}
                </div>
              </div>
            )}
          </div>
          </div>
          </div>
        </main>

        <div className="kw-actionbar pc-end pc-acts" style={{ flexDirection: 'column', paddingBottom: 'calc(16px + env(safe-area-inset-bottom, 0px))' }}>
          <button type="button" className="kw-btn is-primary" style={{ flex: 'none' }} disabled={busy} onClick={onView}>
            {busy ? <Loader2 className="animate-spin" /> : <Eye />}PDFを表示
          </button>
          <div className="pc-acts-sub" style={{ display: 'flex', gap: 10, flex: 'none' }}>
            <button type="button" className="kw-btn is-secondary" style={{ flex: 1 }} disabled={busy} onClick={onDownload}><Download />ダウンロード</button>
            {canDelete && (
              <button type="button" className="kw-btn is-danger" style={{ flex: 1 }} onClick={onDelete}><Trash2 />削除</button>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}

// カテゴリ管理モーダル
interface CategoryManageModalProps {
  isOpen: boolean;
  categories: ManualCategory[];
  currentUserRole: 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager';
  onClose: () => void;
  onAdd: (name: string, color: string) => Promise<boolean>;
  onDelete: (category: ManualCategory) => void;
}

function CategoryManageModal({ isOpen, categories, currentUserRole, onClose, onAdd, onDelete }: CategoryManageModalProps) {
  const { render, closing, requestClose } = useAnimatedModal(isOpen, onClose);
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

  if (!render) return null;

  return createPortal(
    <div className={`kw${closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'transparent' }}>
      <button className="kw-scrim" aria-label="閉じる" onClick={requestClose} />
      <div className="kw-sheet" style={{ gap: 16, maxHeight: '90%', paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
        <span className="kw-grab" />
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <h2 style={{ flex: 1 }}>カテゴリ管理</h2>
          <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={requestClose}><X /></button>
        </div>

        <div className="kw-scroll" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* カテゴリ追加フォーム */}
          <div className="kw-field">
            <div className="kw-label">カテゴリを追加</div>
            <input
              type="text"
              className="kw-input"
              value={newCategoryName}
              onChange={(e) => setNewCategoryName(e.target.value)}
              placeholder="カテゴリ名を入力"
              aria-label="カテゴリ名"
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  handleAdd();
                }
              }}
            />
          </div>
          {/* カラー選択 */}
          <div className="kw-field">
            <div className="kw-label">カラーを選択</div>
            <div className="kw-swatches">
              {CATEGORY_COLORS.map(color => (
                <button
                  key={color}
                  type="button"
                  className={`kw-swatch${selectedColor === color ? ' is-on' : ''}`}
                  aria-label={`カラー ${color}`}
                  aria-pressed={selectedColor === color}
                  onClick={() => setSelectedColor(color)}
                  style={{ background: color, boxShadow: selectedColor === color ? '0 0 0 3px var(--kw-surface), 0 0 0 5px var(--kw-text)' : undefined }}
                >
                  {selectedColor === color && <Check />}
                </button>
              ))}
            </div>
          </div>
          <button
            type="button"
            className="kw-btn is-tonal is-block"
            onClick={handleAdd}
            disabled={adding || !newCategoryName.trim()}
          >
            {adding ? <Loader2 className="animate-spin" /> : <Plus />}
            追加
          </button>

          {/* カテゴリ一覧 */}
          <div className="kw-field">
            <div className="kw-label">カテゴリ一覧（{categories.length}件）</div>
            {categories.length === 0 ? (
              <p className="kw-sub" style={{ textAlign: 'center', padding: '12px 0' }}>カテゴリがありません</p>
            ) : (
              <div className="kw-group" style={{ background: 'var(--kw-soft)' }}>
                {categories.map(cat => (
                  <div key={cat.id} className="kw-row">
                    <span className="kw-color" style={{ background: cat.color, width: 14, height: 14 }} />
                    <span className="kw-row-main"><b className="kw-ellip">{cat.name}</b></span>
                    {currentUserRole === 'admin' && (
                      <button
                        type="button"
                        className="kw-icon-btn is-bare"
                        style={{ color: 'var(--kw-ng)', marginRight: -10 }}
                        onClick={() => onDelete(cat)}
                        aria-label="カテゴリを削除"
                      >
                        <Trash2 />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}

// マニュアル追加モーダル
interface ManualModalProps {
  isOpen: boolean;
  organizationId: string;
  organizationMembers: Member[];
  categories: ManualCategory[];
  onClose: () => void;
  onSave: (formData: FormData) => Promise<void>;
}

function ManualModal({ isOpen, organizationId, organizationMembers, categories, onClose, onSave }: ManualModalProps) {
  const { render, closing, requestClose } = useAnimatedModal(isOpen, onClose);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState(categories.length > 0 ? categories[0].id : '');
  const [shareType, setShareType] = useState('all');
  const [selectedMembers, setSelectedMembers] = useState<string[]>([]);
  const memberSearch = useMemberSearch(organizationId);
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
      if (selectedFile.size > MAX_FILE_BYTES) {
        alert('ファイルサイズは20MB以内にしてください');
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
      if (droppedFile.size > MAX_FILE_BYTES) {
        alert('ファイルサイズは20MB以内にしてください');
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

  if (!render) return null;

  const currentShare = SHARE_TYPES.find(t => t.value === shareType);

  return createPortal(
    <div
      // 閉じるときは is-closing でほかの窓と同じ動き(kw.css / pc.css の kw-full)にする。
      // 以前の opacity の切り替えは kw-enter の動き(最後の状態を保つ)に上書きされて効かず、
      // さらに「透明=自分で閉じている」と見なされて共通の閉じる動き(utils/modalExit.ts)も
      // 付かなかったため、一瞬で消えていた。
      className={`kw kw-full kw-enter is-wide${closing ? ' is-closing' : ''}`}
      style={{
        position: 'fixed', inset: 0, zIndex: 50, overflow: 'hidden',
        paddingTop: 'env(safe-area-inset-top, 0px)',
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', width: '100%', maxWidth: 672, margin: '0 auto', flex: 1, minHeight: 0 }}>
        <header className="kw-top is-sub">
          <button type="button" className="kw-icon-btn" aria-label="キャンセル" onClick={requestClose}><X /></button>
          <h1>マニュアルを追加</h1>
          <span className="kw-top-space" />
        </header>

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
          <main className="kw-body" style={{ gap: 16, overflowY: 'auto', minHeight: 0 }}>
            {/* PC は左に題名・説明・カテゴリ、右に共有対象とファイル。スマホは今までどおり縦1列 */}
            <div className="kw-cols is-even">
            <div>
            {/* タイトル */}
            <div className="kw-field">
              <label>タイトル<span className="kw-req">必須</span></label>
              <input
                type="text"
                className="kw-input"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="マニュアルのタイトル"
                required
              />
            </div>

            {/* 説明 */}
            <div className="kw-field">
              <label>説明</label>
              <textarea
                className="kw-input is-area"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="マニュアルの説明（任意）"
              />
            </div>

            {/* カテゴリ */}
            <div className="kw-field">
              <div className="kw-label">カテゴリ<span className="kw-req">必須</span></div>
              {categories.length === 0 ? (
                <div className="kw-note">カテゴリがありません。先に「カテゴリ管理」から追加してください。</div>
              ) : (
                <div className="kw-chips is-white">
                  {categories.map(cat => (
                    <button
                      key={cat.id}
                      type="button"
                      className={`kw-chip${category === cat.id ? ' is-on' : ''}`}
                      aria-pressed={category === cat.id}
                      onClick={() => setCategory(cat.id)}
                    >
                      <span className="kw-color" style={{ background: cat.color }} />
                      {cat.name}
                    </button>
                  ))}
                </div>
              )}
            </div>

            </div>
            <div>
            {/* 共有対象 */}
            <div className="kw-field">
              <div className="kw-label">共有対象<span className="kw-req">必須</span></div>
              <div className="kw-seg" style={{ background: 'var(--kw-fill)' }}>
                {SHARE_TYPES.map(type => (
                  <button
                    key={type.value}
                    type="button"
                    className={shareType === type.value ? 'is-on' : undefined}
                    aria-pressed={shareType === type.value}
                    onClick={() => setShareType(type.value)}
                  >
                    {type.label}
                  </button>
                ))}
              </div>
              {currentShare && <span className="kw-hint">{currentShare.description}</span>}
            </div>

            {/* 特定メンバー選択 */}
            {shareType === 'specific' && (
              <div className="kw-field">
                <div className="kw-label">共有するメンバー<span className="kw-req">必須</span></div>
                <MemberSearchInput value={memberSearch.query} onChange={memberSearch.setQuery} />
                <div className="kw-group" style={{ maxHeight: 240, overflowY: 'auto' }}>
                  {organizationMembers.filter(memberSearch.matches).length === 0 && (
                    <div className="kw-row"><span className="kw-row-main"><span>該当するメンバーがいません</span></span></div>
                  )}
                  {organizationMembers.filter(memberSearch.matches).map((member) => {
                    const on = selectedMembers.includes(member.id);
                    return (
                      <button
                        key={member.id}
                        type="button"
                        className="kw-row"
                        style={{ width: '100%', textAlign: 'left' }}
                        aria-pressed={on}
                        onClick={() => toggleMember(member.id)}
                      >
                        <span className={`kw-check${on ? ' is-on' : ''}`}>{on && <Check />}</span>
                        <span className="kw-row-main"><b className="kw-ellip">{member.name}</b></span>
                      </button>
                    );
                  })}
                </div>
                {selectedMembers.length === 0 && (
                  <div className="kw-note">共有するメンバーを1人以上選択してください</div>
                )}
              </div>
            )}

            {/* ファイルアップロード */}
            <div className="kw-field">
              <div className="kw-label">PDFファイル<span className="kw-req">必須</span></div>
              <div
                style={{
                  borderRadius: 20, background: 'var(--kw-surface)', padding: 20, minHeight: 120,
                  display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8,
                  boxShadow: dragOver ? 'inset 0 0 0 2px var(--kw-p)' : undefined,
                }}
                onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
                onDragLeave={() => setDragOver(false)}
                onDrop={handleDrop}
              >
                {file ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 12, width: '100%' }}>
                    <span className="kw-ic is-p"><FileText /></span>
                    <span className="kw-row-main" style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
                      <b className="kw-ellip" style={{ fontSize: 15 }}>{file.name}</b>
                      <span className="kw-sub kw-num">{(file.size / (1024 * 1024)).toFixed(2)} MB</span>
                    </span>
                    <button type="button" className="kw-icon-btn is-bare" aria-label="ファイルを外す" onClick={() => setFile(null)}>
                      <X />
                    </button>
                  </div>
                ) : (
                  <>
                    <button type="button" className="kw-btn is-tonal" onClick={() => fileInputRef.current?.click()}>
                      <Upload />PDFファイルを選ぶ
                    </button>
                    <span className="kw-sub">20MBまで</span>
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
            </div>
            </div>
          </main>

          {/* 送信ボタン */}
          <div className="kw-actionbar pc-end" style={{ paddingBottom: 'calc(16px + env(safe-area-inset-bottom, 0px))' }}>
            <button
              type="submit"
              className="kw-btn is-primary"
              disabled={saving || !title.trim() || !file || !category || (shareType === 'specific' && selectedMembers.length === 0)}
            >
              {saving ? (
                <>
                  <Loader2 className="animate-spin" />
                  アップロード中...
                </>
              ) : (
                <>
                  <Upload />
                  アップロード
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
}
