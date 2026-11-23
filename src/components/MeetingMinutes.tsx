/**
 * 議事録機能（全団体共通）
 * - すべての団体が自分で登録するカテゴリで分類
 * - 議事録一覧 (タブ切替)
 * - 議事録登録 (PDF自動生成 + アップロード)
 * - PDFを開く / 削除
 */
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { ArrowLeft, Plus, FileText, Loader2, Calendar, MapPin, Trash2, Settings, X, Pencil, ImagePlus, ExternalLink, Link2 } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { ConfirmDialog } from './ConfirmDialog';
import { useBackButtonClose } from '../hooks/useBackButtonClose';
import { useAnimatedModal } from '../hooks/useAnimatedModal';

interface Category {
  id: string;
  name: string;
}

interface Minute {
  id: string;
  department: string;
  meeting_date: string;
  location: string;
  title: string;
  today_content: string;
  completed_work?: string;
  in_progress_work?: string;
  next_actions?: string;
  announcements?: string;
  questions_ideas?: string;
  free_text?: string;
  pdf_path?: string;
  pdf_url?: string;
  image_paths?: string[];
  external_url?: string;
  is_external?: boolean;
  created_by: string;
  created_by_name?: string;
  created_at: string;
}

interface MeetingMinutesProps {
  organizationId: string;
  organizationName: string;
  currentUserId: string;
  currentUserRole: 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager';
  onBack: () => void;
  onModalOpenChange?: (open: boolean) => void;
}

export function MeetingMinutes({ organizationId, organizationName, currentUserId, currentUserRole, onBack, onModalOpenChange }: MeetingMinutesProps) {
  // 権限ヘルパー
  // - 書記(secretary): 議事録の編集 + カテゴリの追加が可能（管理者は書記の機能を内包）
  // - カテゴリの削除は管理者のみ
  const canManageCategories = currentUserRole === 'admin' || currentUserRole === 'secretary';
  const canEditAnyMinute = currentUserRole === 'admin' || currentUserRole === 'secretary';
  const isAdmin = currentUserRole === 'admin';

  const [minutes, setMinutes] = useState<Minute[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState<'list' | 'create' | 'edit'>('list');
  const [editingMinute, setEditingMinute] = useState<Minute | null>(null);
  // 「下書きから開始」フラグ。create に遷移する際にこのフラグが true なら
  // 下書きを復元し、false なら空のフォームを開く。
  const [resumeFromDraft, setResumeFromDraft] = useState(false);
  // 下書きの存在状態 (一覧画面の「下書きから開始」ボタン表示判定用)
  const [hasDraft, setHasDraft] = useState(false);
  // 「議事録を登録(新規)」を押したとき、書きかけの下書きが残っている場合の確認
  const [confirmNewOverDraft, setConfirmNewOverDraft] = useState(false);
  // カテゴリ名(string)でタブを識別
  const [activeTab, setActiveTab] = useState<string>('');
  const [deleteTarget, setDeleteTarget] = useState<Minute | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [openingPdfId, setOpeningPdfId] = useState<string | null>(null);
  // 外部ファイル登録モーダル
  const [showExternalFileModal, setShowExternalFileModal] = useState(false);
  const [extFileDept, setExtFileDept] = useState('');
  const [extFileDate, setExtFileDate] = useState('');
  const [extFileTitle, setExtFileTitle] = useState('');
  const [extFile, setExtFile] = useState<File | null>(null);
  const [extFileSubmitting, setExtFileSubmitting] = useState(false);
  // 外部ファイル編集モーダル（日付・時刻・タイトル・カテゴリ・任意でファイル差し替え）
  const [editExtTarget, setEditExtTarget] = useState<Minute | null>(null);
  const [editExtDate, setEditExtDate] = useState('');
  const [editExtTitle, setEditExtTitle] = useState('');
  const [editExtDept, setEditExtDept] = useState('');
  const [editExtFile, setEditExtFile] = useState<File | null>(null);
  const [editExtSubmitting, setEditExtSubmitting] = useState(false);

  // カテゴリ管理 (藤龍祭以外)
  const [showCategoryManager, setShowCategoryManager] = useState(false);
  const [newCategoryName, setNewCategoryName] = useState('');
  const [addingCategory, setAddingCategory] = useState(false);
  const [deleteCategoryTarget, setDeleteCategoryTarget] = useState<Category | null>(null);
  const [deletingCategory, setDeletingCategory] = useState(false);

  const supabase = createClient();
  const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/meeting-minutes/${organizationId}`;
  const categoryApiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/meeting-minute-categories/${organizationId}`;
  // 下書きの存在判定 (一覧表示時 / create→list に戻ったときに再評価)。
  // 下書きはアカウント(サーバー)に保存されるため、サーバーに問い合わせる。
  // これによりPCで書いた下書きをスマホから、またその逆から再開できる。
  const refreshHasDraft = useCallback(async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) { setHasDraft(false); return; }
      const res = await fetch(`${apiBase}/draft`, { headers: { Authorization: `Bearer ${session.access_token}` } });
      if (!res.ok) { setHasDraft(false); return; }
      const r = await res.json();
      const d = r?.draft;
      if (!d) { setHasDraft(false); return; }
      const payload = d.payload || {};
      const fields = ['location','title','todayContent','completedWork','inProgressWork','nextActions','announcements','questionsIdeas','freeText'];
      const hasText = fields.some(k => (payload[k] || '').trim().length > 0);
      const hasImages = Array.isArray(d.images) && d.images.length > 0;
      setHasDraft(hasText || hasImages);
    } catch { setHasDraft(false); }
  }, [apiBase, supabase]);

  // 一覧表示時 / view 切替時に下書き存在を再評価
  useEffect(() => {
    if (view === 'list') refreshHasDraft();
  }, [view, refreshHasDraft]);

  // モーダル開閉時にタブバー非表示
  useEffect(() => {
    onModalOpenChange?.(view !== 'list' || showCategoryManager || showExternalFileModal || !!editExtTarget);
  }, [view, showCategoryManager, showExternalFileModal, editExtTarget, onModalOpenChange]);
  useEffect(() => {
    return () => onModalOpenChange?.(false);
  }, [onModalOpenChange]);

  // 戻るボタン: 登録/編集画面/カテゴリ管理 → 一覧へ
  // (一覧→ホームの戻り処理は Dashboard 側の useBackButtonClose で処理)
  useBackButtonClose(view !== 'list', () => { setView('list'); setEditingMinute(null); });
  const categoryManagerModal = useAnimatedModal(showCategoryManager, () => setShowCategoryManager(false));
  const externalFileModal = useAnimatedModal(showExternalFileModal, () => setShowExternalFileModal(false));
  // 編集モーダルは editExtTarget(オブジェクト)に依存するため、閉じアニメ中に null 参照で
  // クラッシュしないよう開くアニメーションのみ（戻るボタンは従来通り）
  useBackButtonClose(!!editExtTarget, () => setEditExtTarget(null));

  const fetchMinutes = useCallback(async () => {
    try {
      setLoading(true);
      // Direct Supabase access: meeting_minutes テーブル + Storage signed URL
      const { data, error } = await supabase
        .from('meeting_minutes')
        .select('*')
        .eq('organization_id', organizationId)
        .order('meeting_date', { ascending: false });
      if (error) throw error;

      const rows = (data || []) as Minute[];
      // PDF 署名 URL をまとめて生成 (1時間有効)
      const paths = rows
        .map(m => m.pdf_path)
        .filter((p): p is string => !!p);
      let urlMap: Map<string, string> = new Map();
      if (paths.length > 0) {
        const { data: signed } = await supabase.storage
          .from('meeting-minutes')
          .createSignedUrls(paths, 3600);
        urlMap = new Map(
          (signed || []).map(s => [s.path || '', s.signedUrl])
            .filter(([k, v]) => k && v),
        );
      }
      const enriched = rows.map(m => ({
        ...m,
        pdf_url: m.pdf_path ? urlMap.get(m.pdf_path) : undefined,
      }));
      setMinutes(enriched);
    } catch (e) {
      console.error('[Minutes] fetch error:', e);
    } finally {
      setLoading(false);
    }
  }, [organizationId]);

  useEffect(() => { fetchMinutes(); }, [fetchMinutes]);

  // ヘッダー更新ボタンの appRefresh イベントで議事録一覧再取得
  useEffect(() => {
    const onRefresh = () => fetchMinutes();
    window.addEventListener('appRefresh', onRefresh);
    return () => window.removeEventListener('appRefresh', onRefresh);
  }, [fetchMinutes]);

  // カテゴリ取得 (全団体)
  const fetchCategories = useCallback(async () => {
    try {
      // Direct Supabase access: meeting_minute_categories テーブル
      const { data, error } = await supabase
        .from('meeting_minute_categories')
        .select('*')
        .eq('organization_id', organizationId)
        .order('created_at', { ascending: true });
      if (error) throw error;
      const cats = (data || []) as Category[];
      setCategories(cats);
      // activeTab が未設定 or 削除されたカテゴリの場合は先頭に切替
      setActiveTab(prev => {
        if (cats.length === 0) return '';
        if (!prev || !cats.some(c => c.name === prev)) return cats[0].name;
        return prev;
      });
    } catch (e) {
      console.error('[Minutes] fetch categories error:', e);
    }
  }, [organizationId]);
  useEffect(() => { fetchCategories(); }, [fetchCategories]);

  // ヘッダー更新ボタンの appRefresh イベントでカテゴリ再取得
  useEffect(() => {
    const onRefresh = () => fetchCategories();
    window.addEventListener('appRefresh', onRefresh);
    return () => window.removeEventListener('appRefresh', onRefresh);
  }, [fetchCategories]);

  // タブリスト (登録カテゴリ)
  const tabNames = useMemo<string[]>(() => {
    return categories.map(c => c.name);
  }, [categories]);

  // フィルタ済み議事録 (タブでフィルタ)
  const filteredMinutes = useMemo(() =>
    activeTab ? minutes.filter(m => m.department === activeTab) : []
  , [minutes, activeTab]);

  // タブ別の件数
  const deptCount = useMemo(() => {
    const counts = new Map<string, number>();
    for (const m of minutes) counts.set(m.department, (counts.get(m.department) || 0) + 1);
    return counts;
  }, [minutes]);

  // カテゴリ追加
  const handleAddCategory = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const name = newCategoryName.trim();
    if (!name || addingCategory) return;
    setAddingCategory(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(categoryApiBase, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${session.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name }),
      });
      const r = await res.json();
      if (res.ok && r.success) {
        setNewCategoryName('');
        await fetchCategories();
        // 追加直後にそのカテゴリをアクティブに
        setActiveTab(name);
      } else {
        alert(r.error || 'カテゴリの追加に失敗しました');
      }
    } catch (err) {
      console.error('[Minutes] add category error:', err);
      alert('カテゴリの追加中にエラーが発生しました');
    } finally {
      setAddingCategory(false);
    }
  };

  // カテゴリ削除
  const handleDeleteCategory = async () => {
    if (!deleteCategoryTarget) return;
    setDeletingCategory(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) { alert('ログイン状態が切れています。再度ログインしてください'); return; }
      const res = await fetch(`${categoryApiBase}/${deleteCategoryTarget.id}`, {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });
      const r = await res.json().catch(() => ({}));
      if (res.ok) {
        await fetchCategories();
      } else {
        alert(r.error || 'カテゴリの削除に失敗しました');
      }
    } catch (err) {
      console.error('[Minutes] delete category error:', err);
      alert('カテゴリの削除に失敗しました。通信状況を確認してもう一度お試しください');
    } finally {
      setDeletingCategory(false);
      setDeleteCategoryTarget(null);
    }
  };

  const formatDate = (iso: string) => {
    const d = new Date(iso);
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };

  // ファイルまたは外部URLを開く
  // - ネイティブアプリ: Browser プラグイン (なければ window.open) で外部ブラウザを起動
  // - Webブラウザ: 新規タブで開く
  const handleOpenPdf = async (minute: Minute) => {
    const url = minute.external_url || minute.pdf_url;
    if (!url || openingPdfId) return;
    setOpeningPdfId(minute.id);
    try {
      const w = window as any;
      const isNative = !!(w.Capacitor && (
        (typeof w.Capacitor.isNativePlatform === 'function' && w.Capacitor.isNativePlatform()) ||
        w.Capacitor.platform === 'android' ||
        w.Capacitor.platform === 'ios'
      ));

      if (isNative) {
        try {
          const browserMod = await import('@capacitor/browser').catch(() => null as any);
          if (browserMod?.Browser?.open) {
            await browserMod.Browser.open({ url });
            return;
          }
        } catch (e) {
          console.warn('[Minutes] Browser plugin not available, falling back', e);
        }
        window.open(url, '_blank');
        return;
      }

      window.open(url, '_blank', 'noopener,noreferrer');
    } catch (e: any) {
      console.error('[Minutes] open file error:', e);
      alert(`ファイルを開けませんでした\n${e?.message || ''}`);
    } finally {
      setOpeningPdfId(null);
    }
  };

  // 外部ファイル登録モーダルを開く
  const handleOpenExternalFileModal = () => {
    if (categories.length === 0) {
      alert('議事録を登録するには、先にカテゴリを追加してください');
      if (canManageCategories) setShowCategoryManager(true);
      return;
    }
    const now = new Date();
    const localDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    setExtFileDate(localDate);
    setExtFileDept(activeTab || (categories[0]?.name || ''));
    setExtFileTitle('');
    setExtFile(null);
    setShowExternalFileModal(true);
  };

  // 外部ファイル登録送信
  const handleSubmitExternalFile = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (extFileSubmitting) return;
    if (!extFileDept || !extFileDate || !extFileTitle.trim()) {
      alert('すべての必須項目を入力してください');
      return;
    }
    if (!extFile) {
      alert('ファイルを選択してください');
      return;
    }
    setExtFileSubmitting(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) throw new Error('未ログイン');
      const fd = new FormData();
      fd.append('department', extFileDept);
      fd.append('meetingDate', new Date(extFileDate).toISOString());
      fd.append('title', extFileTitle.trim());
      fd.append('file', extFile, extFile.name);
      const res = await fetch(`${apiBase}/external`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${session.access_token}` },
        body: fd,
      });
      const r = await res.json();
      if (res.ok && r.success) {
        setShowExternalFileModal(false);
        await fetchMinutes();
        // 登録したカテゴリのタブに切り替え
        setActiveTab(extFileDept);
      } else {
        alert(r.error || '登録に失敗しました');
      }
    } catch (err: any) {
      console.error('[Minutes] external file register error:', err);
      alert(`登録に失敗しました: ${err?.message || ''}`);
    } finally {
      setExtFileSubmitting(false);
    }
  };

  // ISO 文字列を datetime-local 入力用のローカル時刻文字列 (YYYY-MM-DDTHH:mm) に変換
  const toDatetimeLocal = (iso: string) => {
    const d = new Date(iso);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };

  // 外部ファイル編集モーダルを開く（既存値をプリフィル）
  const openEditExternal = (m: Minute) => {
    setEditExtTarget(m);
    setEditExtDate(toDatetimeLocal(m.meeting_date));
    setEditExtTitle(m.title);
    setEditExtDept(m.department);
    setEditExtFile(null);
  };

  // 外部ファイル編集送信（日付・時刻・タイトル・カテゴリ、任意でファイル差し替え）
  const handleSubmitEditExternal = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (editExtSubmitting || !editExtTarget) return;
    if (!editExtDept || !editExtDate || !editExtTitle.trim()) {
      alert('すべての必須項目を入力してください');
      return;
    }
    setEditExtSubmitting(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) throw new Error('未ログイン');
      const fd = new FormData();
      fd.append('department', editExtDept);
      fd.append('meetingDate', new Date(editExtDate).toISOString());
      fd.append('title', editExtTitle.trim());
      if (editExtFile) fd.append('file', editExtFile, editExtFile.name);
      const res = await fetch(`${apiBase}/${editExtTarget.id}/external`, {
        method: 'PUT',
        headers: { 'Authorization': `Bearer ${session.access_token}` },
        body: fd,
      });
      const r = await res.json();
      if (res.ok && r.success) {
        setEditExtTarget(null);
        await fetchMinutes();
      } else {
        alert(r.error || '更新に失敗しました');
      }
    } catch (err: any) {
      console.error('[Minutes] external file edit error:', err);
      alert(`更新に失敗しました: ${err?.message || ''}`);
    } finally {
      setEditExtSubmitting(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(`${apiBase}/${deleteTarget.id}`, {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });
      if (res.ok) {
        setMinutes(prev => prev.filter(m => m.id !== deleteTarget.id));
      } else {
        const r = await res.json();
        alert(r.error || '削除に失敗しました');
      }
    } catch (e) {
      console.error('[Minutes] delete error:', e);
    } finally {
      setDeleting(false);
      setDeleteTarget(null);
    }
  };

  // ===== 一覧画面 =====
  if (view === 'list') {
    return (
      <div key="minutes-list" className="max-w-4xl mx-auto space-y-4 animate-view-enter">
        {/* ヘッダー（薄い青） */}
        <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
          <button
            onClick={onBack}
            className="flex items-center gap-2 text-gray-600 hover:text-gray-900 mb-4 transition-colors text-sm"
          >
            <ArrowLeft className="w-4 h-4" />
            ホームに戻る
          </button>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 bg-blue-50 rounded-lg flex items-center justify-center border border-blue-200">
                <FileText className="w-5 h-5 text-blue-500" />
              </div>
              <div>
                <h2 className="text-gray-900 font-bold text-lg">議事録</h2>
                <p className="text-gray-500 text-xs">{organizationName}</p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              {/* カテゴリ管理 (管理者・書記) */}
              {canManageCategories && (
                <button
                  onClick={() => setShowCategoryManager(true)}
                  className="flex items-center justify-center gap-2 px-3 py-2 bg-gray-50 hover:bg-gray-100 text-gray-700 border-2 border-gray-200 rounded-lg transition-colors font-bold text-sm"
                  title="カテゴリ管理"
                >
                  <Settings className="w-4 h-4" />
                </button>
              )}
              <button
                onClick={handleOpenExternalFileModal}
                className="flex items-center justify-center gap-2 px-3 py-2 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border-2 border-emerald-200 rounded-lg transition-colors font-bold text-sm"
                title="外部ファイルのURLを議事録として登録"
              >
                <Link2 className="w-4 h-4" />
                外部ファイル登録
              </button>
              <button
                onClick={() => {
                  if (categories.length === 0) {
                    alert('議事録を登録するには、先にカテゴリを追加してください');
                    if (canManageCategories) setShowCategoryManager(true);
                    return;
                  }
                  // 書きかけの下書きがある場合は、誤って破棄しないよう確認する
                  if (hasDraft) {
                    setConfirmNewOverDraft(true);
                    return;
                  }
                  setResumeFromDraft(false);
                  setView('create');
                }}
                className="flex items-center justify-center gap-2 px-4 py-2 bg-blue-50 hover:bg-blue-100 text-blue-700 border-2 border-blue-200 rounded-lg transition-colors font-bold text-sm"
              >
                <Plus className="w-4 h-4" />
                議事録を登録
              </button>
            </div>
          </div>

          {/* 途中から再開: 上のボタン行に並べるとスマホで窮屈になり文字が折り返す
              ため、設定/外部ファイル登録/議事録を登録 の行の下に独立したフル幅の行と
              して配置する (下書きがあるときだけ表示) */}
          {hasDraft && (
            <button
              onClick={() => {
                if (categories.length === 0) {
                  alert('議事録を登録するには、先にカテゴリを追加してください');
                  if (canManageCategories) setShowCategoryManager(true);
                  return;
                }
                setResumeFromDraft(true);
                setView('create');
              }}
              className="w-full mt-4 flex items-center justify-center gap-2 px-3 py-2 bg-amber-50 hover:bg-amber-100 text-amber-700 border-2 border-amber-200 rounded-lg transition-colors font-bold text-sm"
              title="自動保存された書きかけの続きから再開します"
            >
              <FileText className="w-4 h-4" />
              途中から再開
            </button>
          )}
        </div>

        {/* タブ (カテゴリ) */}
        {tabNames.length > 0 ? (
          <div className="bg-white rounded-2xl shadow-lg p-2 sm:p-3 overflow-x-auto">
            <div className="flex gap-1 min-w-max">
              {tabNames.map(d => {
                const count = deptCount.get(d) || 0;
                const isActive = activeTab === d;
                return (
                  <button
                    key={d}
                    onClick={() => setActiveTab(d)}
                    className={`px-3 py-2 rounded-lg text-sm font-medium transition-colors flex-shrink-0 ${
                      isActive
                        ? 'bg-blue-50 text-blue-700 border-2 border-blue-300'
                        : 'bg-gray-50 text-gray-700 border-2 border-transparent hover:bg-blue-50 hover:border-blue-200'
                    }`}
                  >
                    {d}
                    {count > 0 && (
                      <span className={`ml-1.5 px-1.5 py-0.5 text-[10px] rounded-full ${isActive ? 'bg-blue-100 text-blue-700' : 'bg-gray-200 text-gray-600'}`}>
                        {count}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="bg-white rounded-2xl shadow-lg p-6 text-center">
            <div className="w-12 h-12 bg-blue-50 rounded-full flex items-center justify-center mx-auto mb-3 border border-blue-100">
              <Settings className="w-6 h-6 text-blue-400" />
            </div>
            <p className="text-gray-700 font-medium text-sm mb-1">カテゴリがまだありません</p>
            <p className="text-gray-500 text-xs mb-3">議事録を分類するカテゴリを追加してください</p>
            {canManageCategories ? (
              <button
                onClick={() => setShowCategoryManager(true)}
                className="inline-flex items-center gap-1.5 px-4 py-2 bg-blue-50 hover:bg-blue-100 text-blue-700 border-2 border-blue-200 rounded-lg transition-colors font-bold text-sm"
              >
                <Plus className="w-4 h-4" />
                カテゴリを追加
              </button>
            ) : (
              <p className="text-gray-400 text-xs">管理者・書記にカテゴリの追加を依頼してください</p>
            )}
          </div>
        )}

        {/* 議事録リスト */}
        <div className="bg-white rounded-2xl shadow-lg overflow-hidden">
          {loading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
            </div>
          ) : filteredMinutes.length === 0 ? (
            <div className="text-center py-12 px-4 bg-blue-50/40">
              <div className="w-16 h-16 bg-blue-50 rounded-2xl flex items-center justify-center mx-auto mb-3 border border-blue-100">
                <FileText className="w-8 h-8 text-blue-300" />
              </div>
              <p className="text-gray-700 font-medium text-sm">
                {activeTab ? `${activeTab} の議事録はまだありません` : '議事録はまだありません'}
              </p>
              <p className="text-gray-500 text-xs mt-1">右上の「議事録を登録」から追加できます</p>
            </div>
          ) : (
            <div className="divide-y divide-gray-100">
              {filteredMinutes.map(m => {
                const hasExternal = !!m.is_external;
                const hasPdf = !!m.pdf_url && !m.is_external;
                const isOpenable = !!m.pdf_url || !!m.external_url;
                const isOpening = openingPdfId === m.id;
                return (
                  <div
                    key={m.id}
                    onClick={() => {
                      if (isOpenable && !isOpening) handleOpenPdf(m);
                    }}
                    className={`p-4 transition-colors ${isOpenable ? 'hover:bg-blue-50/50 active:bg-blue-100/50 cursor-pointer' : 'opacity-70'}`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap mb-1.5">
                          <h3 className="text-gray-900 font-bold text-sm sm:text-base truncate">{m.title}</h3>
                          {hasExternal && (
                            <span className="p-1 bg-emerald-100 text-emerald-700 rounded-full flex items-center">
                              <ExternalLink className="w-3 h-3" />
                            </span>
                          )}
                          {!hasPdf && !hasExternal && (
                            <span className="px-2 py-0.5 text-[10px] bg-gray-100 text-gray-600 rounded-full">
                              PDF未生成
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-3 text-xs text-gray-600 flex-wrap">
                          <span className="flex items-center gap-1">
                            <Calendar className="w-3 h-3 text-blue-400" />
                            {formatDate(m.meeting_date)}
                          </span>
                          {m.location && (
                            <span className="flex items-center gap-1">
                              <MapPin className="w-3 h-3 text-blue-400" />
                              {m.location}
                            </span>
                          )}
                        </div>
                        {m.created_by_name && (
                          <p className="text-xs text-gray-500 mt-1">作成者: {m.created_by_name}</p>
                        )}
                      </div>
                      <div className="flex items-center gap-1 flex-shrink-0">
                        {isOpenable && (
                          <div className={`p-2 ${hasExternal ? 'text-emerald-500' : 'text-blue-500'}`}>
                            {isOpening
                              ? <Loader2 className="w-4 h-4 animate-spin" />
                              : hasExternal
                                ? <ExternalLink className="w-4 h-4" />
                                : <FileText className="w-4 h-4" />}
                          </div>
                        )}
                        {(m.created_by === currentUserId || canEditAnyMinute) && (
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              if (hasExternal) {
                                openEditExternal(m);
                              } else {
                                setEditingMinute(m);
                                setView('edit');
                              }
                            }}
                            className={`p-2 rounded-lg transition-colors ${hasExternal ? 'text-emerald-500 hover:bg-emerald-50' : 'text-blue-500 hover:bg-blue-50'}`}
                            title="編集"
                          >
                            <Pencil className="w-4 h-4" />
                          </button>
                        )}
                        {(m.created_by === currentUserId || currentUserRole === 'admin') && (
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              setDeleteTarget(m);
                            }}
                            className="p-2 text-red-500 hover:bg-red-50 rounded-lg transition-colors"
                            title="削除"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* 削除確認 */}
        <ConfirmDialog
          isOpen={!!deleteTarget}
          title="議事録を削除"
          message={`「${deleteTarget?.title}」を削除します。よろしいですか？`}
          confirmText={deleting ? '削除中...' : '削除'}
          cancelText="キャンセル"
          onConfirm={handleDelete}
          onCancel={() => setDeleteTarget(null)}
        />

        {/* 新規作成で書きかけの下書きを破棄する前の確認 */}
        <ConfirmDialog
          isOpen={confirmNewOverDraft}
          title="新しく作成しますか？"
          message={'書きかけの下書きが自動保存されています。新規作成すると、この下書きは破棄されます。\n続きから書く場合は「キャンセル」を押して「途中から再開」を選んでください。'}
          confirmText="破棄して新規作成"
          cancelText="キャンセル"
          onConfirm={async () => {
            try {
              const { data: { session } } = await supabase.auth.getSession();
              if (session) await fetch(`${apiBase}/draft`, { method: 'DELETE', headers: { Authorization: `Bearer ${session.access_token}` } });
            } catch { /* ignore */ }
            setHasDraft(false);
            setConfirmNewOverDraft(false);
            setResumeFromDraft(false);
            setView('create');
          }}
          onCancel={() => setConfirmNewOverDraft(false)}
        />

        {/* カテゴリ管理モーダル
            カテゴリ削除の ConfirmDialog はこのモーダルの「後」に配置することで、
            同じ z-50 でも DOM 順序により ConfirmDialog が上に表示される。 */}
        {categoryManagerModal.render && (
          <div
            className={`fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/50 ${categoryManagerModal.closing ? 'animate-modal-fade-out' : 'animate-modal-fade-in'}`}
            onClick={() => setShowCategoryManager(false)}
            onTouchMove={(e) => e.preventDefault()}
          >
            <div
              className={`bg-white w-full max-w-md sm:rounded-2xl rounded-t-2xl flex flex-col overflow-hidden ${categoryManagerModal.closing ? 'animate-modal-slide-down' : 'animate-modal-slide-up'}`}
              style={{ maxHeight: '85vh' }}
              onClick={e => e.stopPropagation()}
              onTouchMove={e => e.stopPropagation()}
            >
              <div className="flex items-center justify-between p-4 border-b border-gray-200">
                <h3 className="text-gray-900 font-bold flex items-center gap-2">
                  <Settings className="w-4 h-4 text-blue-500" />
                  カテゴリ管理
                </h3>
                <button onClick={() => setShowCategoryManager(false)} className="p-1.5 hover:bg-gray-100 rounded-lg">
                  <X className="w-5 h-5 text-gray-600" />
                </button>
              </div>
              <div className="flex-1 overflow-y-auto p-4 space-y-3" style={{ overscrollBehavior: 'contain' }}>
                {/* 追加フォーム
                    captureInput=false で IME が正常動作するため、標準的な
                    controlled input でOK。Enter キーは確定 Enter (IME) を
                    nativeEvent.isComposing で除外しつつ submit する。 */}
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={newCategoryName}
                    onChange={(e) => setNewCategoryName(e.target.value)}
                    onKeyDown={(e) => {
                      if (
                        e.key === 'Enter'
                        && !(e.nativeEvent as any).isComposing
                        && e.keyCode !== 229
                      ) {
                        e.preventDefault();
                        if (newCategoryName.trim() && !addingCategory) {
                          handleAddCategory();
                        }
                      }
                    }}
                    placeholder="新しいカテゴリ名"
                    maxLength={30}
                    enterKeyHint="done"
                    autoComplete="off"
                    className="flex-1 px-3 py-2 border-2 border-gray-300 rounded-lg focus:border-blue-500 focus:ring-2 focus:ring-blue-200 focus:outline-none text-gray-900 text-sm"
                  />
                  <button
                    type="button"
                    onClick={() => handleAddCategory()}
                    disabled={!newCategoryName.trim() || addingCategory}
                    className="px-4 py-2 bg-blue-50 hover:bg-blue-100 text-blue-700 border-2 border-blue-200 rounded-lg font-bold text-sm disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1.5"
                  >
                    {addingCategory ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
                    追加
                  </button>
                </div>

                {/* 一覧 */}
                {categories.length === 0 ? (
                  <div className="text-center py-8 text-sm text-gray-500">
                    カテゴリがまだありません
                  </div>
                ) : (
                  <ul className="space-y-1.5">
                    {categories.map(cat => (
                      <li
                        key={cat.id}
                        className="flex items-center justify-between px-3 py-2 bg-gray-50 border border-gray-200 rounded-lg"
                      >
                        <span className="text-sm text-gray-800 font-medium truncate">{cat.name}</span>
                        {isAdmin && (
                          <button
                            onClick={() => setDeleteCategoryTarget(cat)}
                            className="p-1.5 text-red-500 hover:bg-red-50 rounded-lg transition-colors flex-shrink-0"
                            title="削除"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </div>
        )}

        {/* カテゴリ削除確認 (カテゴリ管理モーダルより後に配置して上に重ねる) */}
        <ConfirmDialog
          isOpen={!!deleteCategoryTarget}
          title="カテゴリを削除"
          message={`カテゴリ「${deleteCategoryTarget?.name}」を削除します。よろしいですか？\n（このカテゴリを使用している議事録がある場合は削除できません。先に議事録を削除するか、別のカテゴリに移してください）`}
          confirmText={deletingCategory ? '削除中...' : '削除'}
          cancelText="キャンセル"
          onConfirm={handleDeleteCategory}
          onCancel={() => setDeleteCategoryTarget(null)}
        />

        {/* 外部ファイル登録モーダル */}
        {externalFileModal.render && (
          <div
            className={`fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/50 ${externalFileModal.closing ? 'animate-modal-fade-out' : 'animate-modal-fade-in'}`}
            onClick={() => { if (!extFileSubmitting) setShowExternalFileModal(false); }}
            onTouchMove={(e) => e.preventDefault()}
          >
            <div
              className={`bg-white w-full max-w-md sm:rounded-2xl rounded-t-2xl flex flex-col overflow-hidden ${externalFileModal.closing ? 'animate-modal-slide-down' : 'animate-modal-slide-up'}`}
              style={{ maxHeight: '90vh' }}
              onClick={e => e.stopPropagation()}
              onTouchMove={e => e.stopPropagation()}
            >
              {/* ヘッダー */}
              <div className="flex items-center justify-between p-4 border-b border-gray-200">
                <h3 className="text-gray-900 font-bold flex items-center gap-2">
                  <Link2 className="w-4 h-4 text-emerald-500" />
                  外部ファイル登録
                </h3>
                <button
                  onClick={() => { if (!extFileSubmitting) setShowExternalFileModal(false); }}
                  className="p-1.5 hover:bg-gray-100 rounded-lg"
                >
                  <X className="w-5 h-5 text-gray-600" />
                </button>
              </div>

              {/* フォーム */}
              <form
                onSubmit={handleSubmitExternalFile}
                className="flex-1 overflow-y-auto p-4 space-y-4"
                style={{ overscrollBehavior: 'contain' }}
              >
                {/* 日付・時刻 */}
                <div>
                  <label className="block text-gray-700 font-medium text-sm mb-1.5">
                    日付・時刻<span className="ml-1 text-red-500">*</span>
                  </label>
                  <input
                    type="datetime-local"
                    value={extFileDate}
                    onChange={e => setExtFileDate(e.target.value)}
                    required
                    className="w-full px-3 py-2 border-2 border-gray-300 rounded-lg focus:border-emerald-500 focus:ring-2 focus:ring-emerald-200 focus:outline-none text-gray-900"
                    style={{ minWidth: 0, maxWidth: '100%', width: '100%', boxSizing: 'border-box', fontSize: '16px', WebkitAppearance: 'none', appearance: 'none' }}
                  />
                </div>

                {/* タイトル */}
                <div>
                  <label className="block text-gray-700 font-medium text-sm mb-1.5">
                    タイトル<span className="ml-1 text-red-500">*</span>
                  </label>
                  <input
                    type="text"
                    value={extFileTitle}
                    onChange={e => setExtFileTitle(e.target.value)}
                    placeholder="例: 5月度全体会議 議事録"
                    required
                    maxLength={100}
                    className="w-full px-3 py-2 border-2 border-gray-300 rounded-lg focus:border-emerald-500 focus:ring-2 focus:ring-emerald-200 focus:outline-none text-gray-900 text-sm"
                  />
                </div>

                {/* カテゴリ */}
                <div>
                  <label className="block text-gray-700 font-medium text-sm mb-1.5">
                    カテゴリ<span className="ml-1 text-red-500">*</span>
                  </label>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                    {tabNames.map(d => (
                      <button
                        key={d}
                        type="button"
                        onClick={() => setExtFileDept(d)}
                        className={`px-2 py-2 text-sm font-medium rounded-lg border-2 transition-colors ${
                          extFileDept === d
                            ? 'bg-emerald-50 text-emerald-700 border-emerald-300'
                            : 'bg-gray-50 text-gray-700 border-gray-200 hover:bg-emerald-50 hover:border-emerald-200'
                        }`}
                      >
                        {d}
                      </button>
                    ))}
                  </div>
                </div>

                {/* ファイル選択 */}
                <div>
                  <label className="block text-gray-700 font-medium text-sm mb-1.5">
                    ファイル<span className="ml-1 text-red-500">*</span>
                  </label>
                  {extFile ? (
                    <div className="flex items-center gap-3 px-3 py-3 bg-emerald-50 border-2 border-emerald-300 rounded-lg">
                      <FileText className="w-5 h-5 text-emerald-600 flex-shrink-0" />
                      <span className="flex-1 text-sm text-gray-900 truncate min-w-0">{extFile.name}</span>
                      <span className="text-xs text-gray-500 flex-shrink-0">
                        {extFile.size < 1024 * 1024
                          ? `${Math.round(extFile.size / 1024)} KB`
                          : `${(extFile.size / (1024 * 1024)).toFixed(1)} MB`}
                      </span>
                      <button
                        type="button"
                        onClick={() => setExtFile(null)}
                        className="p-1 hover:bg-emerald-100 rounded text-emerald-600"
                        title="選択解除"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  ) : (
                    <label className="flex flex-col items-center justify-center gap-2 px-4 py-6 border-2 border-dashed border-gray-300 hover:border-emerald-400 hover:bg-emerald-50 rounded-lg cursor-pointer transition-colors">
                      <ExternalLink className="w-6 h-6 text-gray-400" />
                      <span className="text-sm text-gray-600 font-medium">ファイルを選択</span>
                      <span className="text-xs text-gray-400">PDF / Word / Excel / PowerPoint など</span>
                      <input
                        type="file"
                        className="hidden"
                        accept=".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.zip,.png,.jpg,.jpeg"
                        onChange={e => {
                          const f = e.target.files?.[0] || null;
                          setExtFile(f);
                          e.target.value = '';
                        }}
                      />
                    </label>
                  )}
                </div>
              </form>

              {/* フッター */}
              <div className="p-4 border-t border-gray-200 flex gap-3">
                <button
                  type="button"
                  onClick={() => { if (!extFileSubmitting) setShowExternalFileModal(false); }}
                  disabled={extFileSubmitting}
                  className="flex-1 py-2 border-2 border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors font-medium disabled:opacity-50 text-sm"
                >
                  キャンセル
                </button>
                <button
                  type="button"
                  onClick={() => handleSubmitExternalFile()}
                  disabled={extFileSubmitting || !extFileDept || !extFileDate || !extFileTitle.trim() || !extFile}
                  className={`flex-1 py-2 rounded-lg transition-all font-bold flex items-center justify-center gap-2 border-2 text-sm ${
                    extFileSubmitting || !extFileDept || !extFileDate || !extFileTitle.trim() || !extFile
                      ? 'bg-gray-100 text-gray-400 border-gray-200 cursor-not-allowed'
                      : 'bg-emerald-50 text-emerald-700 border-emerald-300 hover:bg-emerald-100'
                  }`}
                >
                  {extFileSubmitting && <Loader2 className="w-4 h-4 animate-spin" />}
                  {extFileSubmitting ? 'アップロード中...' : '登録'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* 外部ファイル編集モーダル */}
        {editExtTarget && (
          <div
            className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/50 animate-modal-fade-in"
            onClick={() => { if (!editExtSubmitting) setEditExtTarget(null); }}
            onTouchMove={(e) => e.preventDefault()}
          >
            <div
              className="bg-white w-full max-w-md sm:rounded-2xl rounded-t-2xl flex flex-col overflow-hidden animate-modal-slide-up"
              style={{ maxHeight: '90vh' }}
              onClick={e => e.stopPropagation()}
              onTouchMove={e => e.stopPropagation()}
            >
              {/* ヘッダー */}
              <div className="flex items-center justify-between p-4 border-b border-gray-200">
                <h3 className="text-gray-900 font-bold flex items-center gap-2">
                  <Pencil className="w-4 h-4 text-emerald-500" />
                  外部ファイルを編集
                </h3>
                <button
                  onClick={() => { if (!editExtSubmitting) setEditExtTarget(null); }}
                  className="p-1.5 hover:bg-gray-100 rounded-lg"
                >
                  <X className="w-5 h-5 text-gray-600" />
                </button>
              </div>

              {/* フォーム */}
              <form
                onSubmit={handleSubmitEditExternal}
                className="flex-1 overflow-y-auto p-4 space-y-4"
                style={{ overscrollBehavior: 'contain' }}
              >
                {/* 日付・時刻 */}
                <div>
                  <label className="block text-gray-700 font-medium text-sm mb-1.5">
                    日付・時刻<span className="ml-1 text-red-500">*</span>
                  </label>
                  <input
                    type="datetime-local"
                    value={editExtDate}
                    onChange={e => setEditExtDate(e.target.value)}
                    required
                    className="w-full px-3 py-2 border-2 border-gray-300 rounded-lg focus:border-emerald-500 focus:ring-2 focus:ring-emerald-200 focus:outline-none text-gray-900"
                    style={{ minWidth: 0, maxWidth: '100%', width: '100%', boxSizing: 'border-box', fontSize: '16px', WebkitAppearance: 'none', appearance: 'none' }}
                  />
                </div>

                {/* タイトル */}
                <div>
                  <label className="block text-gray-700 font-medium text-sm mb-1.5">
                    タイトル<span className="ml-1 text-red-500">*</span>
                  </label>
                  <input
                    type="text"
                    value={editExtTitle}
                    onChange={e => setEditExtTitle(e.target.value)}
                    placeholder="例: 5月度全体会議 議事録"
                    required
                    maxLength={100}
                    className="w-full px-3 py-2 border-2 border-gray-300 rounded-lg focus:border-emerald-500 focus:ring-2 focus:ring-emerald-200 focus:outline-none text-gray-900 text-sm"
                  />
                </div>

                {/* カテゴリ */}
                <div>
                  <label className="block text-gray-700 font-medium text-sm mb-1.5">
                    カテゴリ<span className="ml-1 text-red-500">*</span>
                  </label>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                    {tabNames.map(d => (
                      <button
                        key={d}
                        type="button"
                        onClick={() => setEditExtDept(d)}
                        className={`px-2 py-2 text-sm font-medium rounded-lg border-2 transition-colors ${
                          editExtDept === d
                            ? 'bg-emerald-50 text-emerald-700 border-emerald-300'
                            : 'bg-gray-50 text-gray-700 border-gray-200 hover:bg-emerald-50 hover:border-emerald-200'
                        }`}
                      >
                        {d}
                      </button>
                    ))}
                  </div>
                </div>

                {/* ファイル差し替え（任意） */}
                <div>
                  <label className="block text-gray-700 font-medium text-sm mb-1.5">
                    ファイルを差し替える<span className="ml-1 text-gray-400 text-xs">(任意)</span>
                  </label>
                  {editExtFile ? (
                    <div className="flex items-center gap-3 px-3 py-3 bg-emerald-50 border-2 border-emerald-300 rounded-lg">
                      <FileText className="w-5 h-5 text-emerald-600 flex-shrink-0" />
                      <span className="flex-1 text-sm text-gray-900 truncate min-w-0">{editExtFile.name}</span>
                      <span className="text-xs text-gray-500 flex-shrink-0">
                        {editExtFile.size < 1024 * 1024
                          ? `${Math.round(editExtFile.size / 1024)} KB`
                          : `${(editExtFile.size / (1024 * 1024)).toFixed(1)} MB`}
                      </span>
                      <button
                        type="button"
                        onClick={() => setEditExtFile(null)}
                        className="p-1 hover:bg-emerald-100 rounded text-emerald-600"
                        title="選択解除"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  ) : (
                    <label className="flex flex-col items-center justify-center gap-2 px-4 py-5 border-2 border-dashed border-gray-300 hover:border-emerald-400 hover:bg-emerald-50 rounded-lg cursor-pointer transition-colors">
                      <ExternalLink className="w-6 h-6 text-gray-400" />
                      <span className="text-sm text-gray-600 font-medium">ファイルを選択</span>
                      <span className="text-xs text-gray-400">選択しない場合は現在のファイルを保持します</span>
                      <input
                        type="file"
                        className="hidden"
                        accept=".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.zip,.png,.jpg,.jpeg"
                        onChange={e => {
                          const f = e.target.files?.[0] || null;
                          setEditExtFile(f);
                          e.target.value = '';
                        }}
                      />
                    </label>
                  )}
                </div>
              </form>

              {/* フッター */}
              <div className="p-4 border-t border-gray-200 flex gap-3">
                <button
                  type="button"
                  onClick={() => { if (!editExtSubmitting) setEditExtTarget(null); }}
                  disabled={editExtSubmitting}
                  className="flex-1 py-2 border-2 border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors font-medium disabled:opacity-50 text-sm"
                >
                  キャンセル
                </button>
                <button
                  type="button"
                  onClick={() => handleSubmitEditExternal()}
                  disabled={editExtSubmitting || !editExtDept || !editExtDate || !editExtTitle.trim()}
                  className={`flex-1 py-2 rounded-lg transition-all font-bold flex items-center justify-center gap-2 border-2 text-sm ${
                    editExtSubmitting || !editExtDept || !editExtDate || !editExtTitle.trim()
                      ? 'bg-gray-100 text-gray-400 border-gray-200 cursor-not-allowed'
                      : 'bg-emerald-50 text-emerald-700 border-emerald-300 hover:bg-emerald-100'
                  }`}
                >
                  {editExtSubmitting && <Loader2 className="w-4 h-4 animate-spin" />}
                  {editExtSubmitting ? '更新中...' : '更新'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  // ===== 登録 / 編集画面 =====
  return (
    <CreateMinuteForm
      organizationName={organizationName}
      organizationId={organizationId}
      apiBase={apiBase}
      categories={categories}
      defaultTab={activeTab}
      currentUserId={currentUserId}
      // 編集モードのみ既存データを渡す
      editingMinute={view === 'edit' ? editingMinute : null}
      // 「下書きから開始」経由のときだけ true
      resumeFromDraft={view === 'create' && resumeFromDraft}
      onBack={() => {
        setView('list');
        setEditingMinute(null);
        setResumeFromDraft(false);
      }}
      onCreated={() => {
        setView('list');
        setEditingMinute(null);
        setResumeFromDraft(false);
        fetchMinutes();
      }}
    />
  );
}

// =====================
// 議事録登録 / 編集フォーム
// editingMinute が指定されていれば編集モードで動作:
// - 既存値を初期値としてプリフィル
// - PUT /:minuteId でサーバーへ送信し、PDF も再生成して差し替え
// =====================
function CreateMinuteForm({ organizationName, organizationId, apiBase, categories, defaultTab, currentUserId, editingMinute, resumeFromDraft, onBack, onCreated }: {
  organizationName: string;
  organizationId: string;
  apiBase: string;
  categories: Category[];
  defaultTab: string;
  currentUserId: string;
  editingMinute?: Minute | null;
  resumeFromDraft?: boolean;
  onBack: () => void;
  onCreated: () => void;
}) {
  const supabase = createClient();
  const isEditing = !!editingMinute;
  // フォームを開いた時点の画面高さで固定し、キーボード表示でコンテナを縮めない。
  // これで下部のボタンバー(キャンセル/下書き保存/登録)がキーボードの上へ押し上げ
  // られず、画面下端(キーボードの裏)に留まる。誤ってキャンセルを押す事故を防ぐ。
  const [lockedHeight] = useState(() => (typeof window !== 'undefined' ? window.innerHeight : 0));
  // ソフトキーボード表示中はフッター(キャンセル/下書き保存/登録)を隠す。
  // iOS では下部の入力にフォーカスすると固定コンテナごとせり上がり、フッターが
  // キーボードの上に出て「閉じる時に誤タップ」の原因になる。表示中は非表示にして
  // 物理的に押せないようにし、キーボードを閉じると元通り表示する。
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const onResize = () => {
      const base = lockedHeight || window.innerHeight;
      // 視覚ビューポートが基準より150px以上小さい = ソフトキーボード表示中
      // (URLバーの開閉程度では誤検知しない閾値)
      setKeyboardOpen(base - vv.height > 150);
    };
    onResize();
    vv.addEventListener('resize', onResize);
    return () => vv.removeEventListener('resize', onResize);
  }, [lockedHeight]);
  // 下書きAPI: 新規作成専用。下書きはアカウント(サーバー)に保存し、PC/スマホ等
  // どの端末からでも同じ下書きを再開できる（本文はPC・写真添付はスマホ等の使い分けに対応）。
  const draftApi = `${apiBase}/draft`;
  // カテゴリラベル
  const tabLabel = 'カテゴリ';
  const tabOptions = categories.map(c => c.name);
  const now = new Date();
  const isoLocal = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}T${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

  // ISO 文字列を <input type="datetime-local"> 用のローカル文字列に変換
  const toLocalInput = (iso: string): string => {
    try {
      const d = new Date(iso);
      if (isNaN(d.getTime())) return isoLocal;
      const y = d.getFullYear();
      const M = String(d.getMonth() + 1).padStart(2, '0');
      const D = String(d.getDate()).padStart(2, '0');
      const h = String(d.getHours()).padStart(2, '0');
      const m = String(d.getMinutes()).padStart(2, '0');
      return `${y}-${M}-${D}T${h}:${m}`;
    } catch {
      return isoLocal;
    }
  };

  // 下書きはサーバーから非同期で読み込む（初期値は空。resumeFromDraft のとき下の
  // useEffect でサーバーの下書きを取得してフォームに反映する）。
  const initialDraft: (Record<string, string> & { savedAt?: number }) | null = null;

  const [meetingDate, setMeetingDate] = useState(
    editingMinute
      ? toLocalInput(editingMinute.meeting_date)
      : (initialDraft?.meetingDate || isoLocal)
  );
  const [location, setLocation] = useState(editingMinute?.location || initialDraft?.location || '');
  const [department, setDepartment] = useState<string>(() => {
    if (editingMinute?.department) return editingMinute.department;
    if (initialDraft?.department && tabOptions.includes(initialDraft.department)) return initialDraft.department;
    if (defaultTab) return defaultTab;
    return tabOptions[0] || '';
  });
  const [title, setTitle] = useState(editingMinute?.title || initialDraft?.title || '');
  const [todayContent, setTodayContent] = useState(editingMinute?.today_content || initialDraft?.todayContent || '');
  const [completedWork, setCompletedWork] = useState(editingMinute?.completed_work || initialDraft?.completedWork || '');
  const [inProgressWork, setInProgressWork] = useState(editingMinute?.in_progress_work || initialDraft?.inProgressWork || '');
  const [nextActions, setNextActions] = useState(editingMinute?.next_actions || initialDraft?.nextActions || '');
  const [announcements, setAnnouncements] = useState(editingMinute?.announcements || initialDraft?.announcements || '');
  const [questionsIdeas, setQuestionsIdeas] = useState(editingMinute?.questions_ideas || initialDraft?.questionsIdeas || '');
  const [freeText, setFreeText] = useState(editingMinute?.free_text || initialDraft?.freeText || '');
  const [submitting, setSubmitting] = useState(false);
  const [generatingPdf, setGeneratingPdf] = useState(false);
  // 下書き保存状態
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(initialDraft?.savedAt ?? null);
  const [savingDraft, setSavingDraft] = useState(false);
  const [draftRestored, setDraftRestored] = useState(!!initialDraft);
  // 「下書きを保存しました」の一時通知 (3秒で自動非表示)
  const [draftSavedToast, setDraftSavedToast] = useState(false);
  // 自動保存は新規作成では最初から常時有効(手動保存を待たない)。誤って「議事録を
  // 登録(新規)」を開いて既存下書きを上書きする事故は、親側で「破棄して新規作成」の
  // 確認を挟むことで防ぐ。
  const previewRef = useRef<HTMLDivElement>(null);

  // 添付画像
  // 新規追加分: { dataUrl, file, name, width, height } / 既存(編集): { existingPath, dataUrl, name, width, height }
  type AttachedImage = {
    id: string;
    dataUrl: string;
    name: string;
    width: number;   // 自然サイズ (px) - 縦横比保持に使う
    height: number;
    file?: File;
    existingPath?: string;
    draftPath?: string; // サーバー下書きの画像パス（drafts/配下）。設定時は既にアップロード済み
  };
  const [images, setImages] = useState<AttachedImage[]>([]);
  const [loadingExistingImages, setLoadingExistingImages] = useState(!!editingMinute?.image_paths?.length);
  // 読み込みに失敗した既存画像のパス。表示はできないが、保存時に keepImagePaths へ含めてサーバーに消させない
  const [failedImagePaths, setFailedImagePaths] = useState<string[]>([]);
  // 下書き読込中フラグ・読込完了フラグ（サーバー下書きをフォームへ反映するまで自動保存を止める）
  const [loadingDraft, setLoadingDraft] = useState(!isEditing && !!resumeFromDraft);
  const [draftReady, setDraftReady] = useState(isEditing || !resumeFromDraft);
  // 画像アップロード中フラグ（下書きへの写真アップロード）
  const [uploadingImages, setUploadingImages] = useState(false);

  // 編集モードで既存画像をsigned URL→dataURLにロード
  useEffect(() => {
    if (!editingMinute?.image_paths?.length) {
      setLoadingExistingImages(false);
      return;
    }
    let cancelled = false;
    const loaded: AttachedImage[] = [];
    (async () => {
      try {
        const { data: signed } = await supabase.storage
          .from('meeting-minutes')
          .createSignedUrls(editingMinute.image_paths!, 3600);
        if (cancelled || !signed) return;
        for (const s of signed) {
          if (!s.path || !s.signedUrl) continue;
          try {
            const r = await fetch(s.signedUrl);
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            const blob = await r.blob();
            const dataUrl = await new Promise<string>((resolve, reject) => {
              const fr = new FileReader();
              fr.onload = () => resolve(fr.result as string);
              fr.onerror = () => reject(fr.error);
              fr.readAsDataURL(blob);
            });
            // 画像の自然サイズ (縦横比) を取得
            const dims = await new Promise<{ w: number; h: number }>((resolve) => {
              const im = new Image();
              im.onload = () => resolve({ w: im.naturalWidth, h: im.naturalHeight });
              im.onerror = () => resolve({ w: 0, h: 0 });
              im.src = dataUrl;
            });
            loaded.push({
              id: s.path,
              dataUrl,
              name: s.path.split('/').pop() || 'image',
              width: dims.w,
              height: dims.h,
              existingPath: s.path,
            });
          } catch (e) {
            console.warn('[Minutes] failed to load existing image', s.path, e);
          }
        }
        if (!cancelled) setImages(loaded);
      } catch (e) {
        console.warn('[Minutes] failed to load existing images', e);
      } finally {
        if (!cancelled) {
          // 読み込めなかった既存画像は保存時も保持する（サーバーは keepImagePaths に無い画像を削除するため）
          const loadedPaths = new Set(loaded.map(im => im.existingPath));
          setFailedImagePaths((editingMinute.image_paths || []).filter(path => !loadedPaths.has(path)));
          setLoadingExistingImages(false);
        }
      }
    })();
    return () => { cancelled = true; };
  }, [editingMinute, supabase]);

  // サーバーから下書きを読み込む（「途中から再開」経由の新規作成時のみ）。
  // 本文フィールドを反映し、添付画像は署名URL→dataURLに変換してプレビュー表示する。
  useEffect(() => {
    if (isEditing || !resumeFromDraft) return;
    let cancelled = false;
    (async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) return;
        const res = await fetch(draftApi, { headers: { Authorization: `Bearer ${session.access_token}` } });
        if (!res.ok) return;
        const r = await res.json();
        const d = r?.draft;
        if (cancelled || !d) return;
        const p = d.payload || {};
        if (p.meetingDate) setMeetingDate(p.meetingDate);
        if (typeof p.location === 'string') setLocation(p.location);
        if (p.department && tabOptions.includes(p.department)) setDepartment(p.department);
        if (typeof p.title === 'string') setTitle(p.title);
        if (typeof p.todayContent === 'string') setTodayContent(p.todayContent);
        if (typeof p.completedWork === 'string') setCompletedWork(p.completedWork);
        if (typeof p.inProgressWork === 'string') setInProgressWork(p.inProgressWork);
        if (typeof p.nextActions === 'string') setNextActions(p.nextActions);
        if (typeof p.announcements === 'string') setAnnouncements(p.announcements);
        if (typeof p.questionsIdeas === 'string') setQuestionsIdeas(p.questionsIdeas);
        if (typeof p.freeText === 'string') setFreeText(p.freeText);
        if (d.updatedAt) setLastSavedAt(new Date(d.updatedAt).getTime());
        setDraftRestored(true);
        // 画像: 署名URL → dataURL に変換して表示（PDF生成・プレビュー用）
        const metas = Array.isArray(d.images) ? d.images : [];
        const loaded: AttachedImage[] = [];
        for (const m of metas) {
          if (!m?.path || !m?.url) continue;
          try {
            const rr = await fetch(m.url);
            const blob = await rr.blob();
            const dataUrl = await new Promise<string>((resolve, reject) => {
              const fr = new FileReader();
              fr.onload = () => resolve(fr.result as string);
              fr.onerror = () => reject(fr.error);
              fr.readAsDataURL(blob);
            });
            loaded.push({ id: m.path, dataUrl, name: m.name || 'image', width: Number(m.width) || 0, height: Number(m.height) || 0, draftPath: m.path });
          } catch (e) { console.warn('[Minutes] draft image load failed', m.path, e); }
        }
        if (!cancelled && loaded.length > 0) setImages(loaded);
      } catch (e) {
        console.warn('[Minutes] draft load error', e);
      } finally {
        if (!cancelled) { setLoadingDraft(false); setDraftReady(true); }
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEditing, resumeFromDraft, draftApi, supabase]);

  // ファイル選択 → リサイズして dataURL + File を保持
  // 大きすぎる写真をそのままアップロードするとPDFが膨大になるため
  // 最大幅 1600px, JPEG 品質 0.85 にクライアント側で縮小する
  const resizeImage = async (file: File): Promise<{ dataUrl: string; blob: Blob; width: number; height: number }> => {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const reader = new FileReader();
      reader.onload = () => {
        img.onload = () => {
          const maxW = 1600;
          let w = img.width, h = img.height;
          if (w > maxW) { h = (h * maxW) / w; w = maxW; }
          const canvas = document.createElement('canvas');
          canvas.width = w; canvas.height = h;
          const ctx = canvas.getContext('2d');
          if (!ctx) { reject(new Error('canvas context null')); return; }
          ctx.drawImage(img, 0, 0, w, h);
          canvas.toBlob((blob) => {
            if (!blob) { reject(new Error('toBlob failed')); return; }
            const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
            resolve({ dataUrl, blob, width: w, height: h });
          }, 'image/jpeg', 0.85);
        };
        img.onerror = () => reject(new Error('image load error'));
        img.src = reader.result as string;
      };
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
  };

  const handlePickImages = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    // まずクライアント側でリサイズ
    const resized: { dataUrl: string; file: File; name: string; width: number; height: number }[] = [];
    for (const f of Array.from(files)) {
      if (!f.type.startsWith('image/')) continue;
      try {
        const { dataUrl, blob, width, height } = await resizeImage(f);
        const resizedFile = new File([blob], (f.name.replace(/\.[^.]+$/, '') || 'image') + '.jpg', { type: 'image/jpeg' });
        resized.push({ dataUrl, file: resizedFile, name: f.name, width, height });
      } catch (e) {
        console.warn('[Minutes] failed to attach image', f.name, e);
      }
    }
    if (resized.length === 0) return;

    // 編集モードは従来どおり（送信時にまとめてアップロード）
    if (isEditing) {
      const next: AttachedImage[] = resized.map(r => ({
        id: `new-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        dataUrl: r.dataUrl, name: r.name, width: r.width, height: r.height, file: r.file,
      }));
      setImages(prev => [...prev, ...next].slice(0, 20));
      return;
    }

    // 新規作成モード: 下書き(サーバー)へ即アップロード。これにより、スマホで添付した
    // 写真をPCの下書きからも開ける（端末間で共有される）。
    setUploadingImages(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) { alert('未ログインのため画像を保存できませんでした'); return; }
      const fd = new FormData();
      resized.forEach((r, i) => fd.append(`image${i}`, r.file, r.name || `image${i}.jpg`));
      fd.append('meta', JSON.stringify(resized.map(r => ({ name: r.name, width: r.width, height: r.height }))));
      const res = await fetch(`${draftApi}/images`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${session.access_token}` },
        body: fd,
      });
      const r = await res.json();
      if (!res.ok || !r.success) { alert(r.error || '画像の保存に失敗しました'); return; }
      const returned: any[] = Array.isArray(r.images) ? r.images : [];
      const next: AttachedImage[] = returned.map((ri, i) => ({
        id: ri.path,
        dataUrl: resized[i]?.dataUrl || ri.url || '',
        name: ri.name || resized[i]?.name || 'image',
        width: Number(ri.width) || resized[i]?.width || 0,
        height: Number(ri.height) || resized[i]?.height || 0,
        draftPath: ri.path,
      }));
      setImages(prev => [...prev, ...next].slice(0, 20));
    } catch (e) {
      console.error('[Minutes] draft image upload error', e);
      alert('画像の保存に失敗しました');
    } finally {
      setUploadingImages(false);
    }
  };

  const handleRemoveImage = async (id: string) => {
    const target = images.find(im => im.id === id);
    setImages(prev => prev.filter(im => im.id !== id));
    // 下書き(サーバー)の画像ならサーバーからも削除
    if (target?.draftPath && !isEditing) {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (session) {
          await fetch(`${draftApi}/images/remove`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: target.draftPath }),
          });
        }
      } catch (e) { console.warn('[Minutes] draft image remove error', e); }
    }
  };

  const isValid = meetingDate && location.trim() && department && title.trim() && todayContent.trim();

  const formatDateForPdf = (iso: string) => {
    const d = new Date(iso);
    const wd = ['日', '月', '火', '水', '木', '金', '土'][d.getDay()];
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日（${wd}） ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };

  // PDFを生成して Blob を返す（失敗時は null）
  const generatePdfBlob = async (): Promise<Blob | null> => {
    try {
      console.log('[Minutes] PDF生成開始');
      const [{ default: html2canvas }, { default: jsPDF }] = await Promise.all([
        import('html2canvas'),
        import('jspdf'),
      ]);
      console.log('[Minutes] ライブラリ読み込み完了');

      if (!previewRef.current) {
        console.error('[Minutes] previewRef.current が null');
        return null;
      }

      // テンプレートを画面内に opacity:1 で表示（オーバーレイで隠す）
      // html2canvas が確実に要素をキャプチャできるように
      setGeneratingPdf(true);
      // 3フレーム待つ（state→render→paint）
      await new Promise(r => requestAnimationFrame(() =>
        requestAnimationFrame(() => requestAnimationFrame(r))
      ));

      const el = previewRef.current;
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      console.log('[Minutes] テンプレート寸法:', w, 'x', h);
      if (w === 0 || h === 0) {
        console.error('[Minutes] テンプレート寸法が 0');
        setGeneratingPdf(false);
        return null;
      }

      const SCALE = 2;
      const canvas = await html2canvas(el, {
        scale: SCALE,
        backgroundColor: '#ffffff',
        useCORS: true,
        logging: false,
        windowWidth: 794,
        width: w,
        height: h,
        scrollX: 0,
        scrollY: 0,
      });
      console.log('[Minutes] canvas:', canvas.width, 'x', canvas.height);
      setGeneratingPdf(false);

      if (canvas.width === 0 || canvas.height === 0) {
        console.error('[Minutes] canvas サイズが 0');
        return null;
      }

      // A4 幅(210mm)を基準にする。各ページの高さは中身に合わせて可変にし、
      // ページ下部に余分な余白が出ないようにする(PDF は後で生成)。
      const pdfW = 210; // A4 幅(mm)
      const pdfH = 297; // 1ページの最大高さ(mm)
      const imgW = pdfW;

      // === ピクセル解析で「文字が無い余白の行」を検出 ===
      // DOM の getClientRects は WebView 差異で行を取れないことがあるため、
      // 生成済みキャンバスのピクセルを直接走査し、インク(文字/画像)が
      // 無い行だけを改ページ可能位置とする。これにより行の途中(縦位置)で
      // 文字が分断されることが無くなる。
      const W = canvas.width;
      const H = canvas.height;
      const srcCtx = canvas.getContext('2d');
      // インクのある行(=文字や画像がある行)を 1 とするフラグ配列
      const inkRow = new Uint8Array(H);
      let pixels: Uint8ClampedArray | null = null;
      try {
        if (srcCtx) pixels = srcCtx.getImageData(0, 0, W, H).data;
      } catch (e) {
        console.warn('[Minutes] getImageData 失敗(余白検出をスキップ):', e);
      }
      if (pixels) {
        const imgData = pixels;
        const sampleStep = 2;          // x 方向のサンプリング間隔(高速化)
        const inkLuminance = 175;       // これより暗ければ「インク」とみなす
        const inkCountThreshold = 1;    // 行内のインク画素がこの数を超えたら inkRow=1
        for (let y = 0; y < H; y++) {
          const base = y * W * 4;
          let ink = 0;
          for (let x = 0; x < W; x += sampleStep) {
            const i = base + x * 4;
            const a = imgData[i + 3];
            if (a < 16) continue;
            const r = imgData[i], g = imgData[i + 1], b = imgData[i + 2];
            const lum = 0.299 * r + 0.587 * g + 0.114 * b;
            if (lum < inkLuminance) {
              ink++;
              if (ink > inkCountThreshold) break;
            }
          }
          inkRow[y] = ink > inkCountThreshold ? 1 : 0;
        }
      }
      // 連続する余白行の長さ(上方向/下方向)を求め、十分に厚い余白帯の
      // 中央付近でのみ切れるようにする(文字のすぐ脇で切らない)。
      const upClean = new Int32Array(H);
      const downClean = new Int32Array(H);
      for (let y = 0; y < H; y++) upClean[y] = inkRow[y] ? 0 : (y > 0 ? upClean[y - 1] + 1 : 1);
      for (let y = H - 1; y >= 0; y--) downClean[y] = inkRow[y] ? 0 : (y < H - 1 ? downClean[y + 1] + 1 : 1);
      const bandHalf = Math.max(3, Math.round(3 * SCALE)); // 余白帯の上下に必要な厚み
      const isCuttable = (y: number) =>
        !inkRow[y] && upClean[y] >= bandHalf && downClean[y] >= bandHalf;

      // === ページ分割 ===
      // 1ページ分の高さ(canvas px) と px→mm 換算
      const pageHeightPx = (pdfH * canvas.width) / pdfW;
      const mmPerPx = pdfW / canvas.width;
      const guardPx = 2; // 端数許容

      // まず各ページの切り出し範囲(canvas px)を確定する
      const sliceRanges: Array<{ start: number; height: number }> = [];
      {
        let pageStart = 0;
        let safety = 0;
        while (pageStart < H - guardPx && safety < 300) {
          safety++;
          let cut: number;
          if (pageStart + pageHeightPx >= H) {
            // 残りが1ページに収まる
            cut = H;
          } else {
            // target(1ページ最大)から上に走査し、最初に見つかる余白行で切る。
            // ページが極端に小さくならないよう最低でも 40% は進める。
            const target = Math.min(Math.floor(pageStart + pageHeightPx), H - 1);
            const minProgress = pageStart + Math.floor(pageHeightPx * 0.4);
            let found = -1;
            for (let y = target; y > minProgress; y--) {
              if (isCuttable(y)) { found = y; break; }
            }
            // 余白行が無い場合(1要素がページより大きい等)はやむを得ず機械的に切る
            cut = found > 0 ? found : Math.min(Math.floor(pageStart + pageHeightPx), H);
          }
          const sliceH = Math.round(cut - pageStart);
          if (sliceH <= 0) break;
          sliceRanges.push({ start: pageStart, height: sliceH });
          pageStart = cut;
        }
      }
      if (sliceRanges.length === 0) {
        sliceRanges.push({ start: 0, height: H });
      }

      // 各ページを「ページ高さ = 中身の高さ」で生成し、下部余白を無くす。
      // 幅は常に A4 幅(210mm)。高さがそれ以上なら portrait、未満なら landscape
      // としてページサイズを指定する(jsPDF が幅/高さを入れ替えないようにするため)。
      let pdf: any = null;
      sliceRanges.forEach((s, idx) => {
        const sliceHmm = s.height * mmPerPx;
        const orientation = sliceHmm >= pdfW ? 'p' : 'l';
        const format = [pdfW, sliceHmm];

        // ページ分のキャンバスを切り出し
        const pageCanvas = document.createElement('canvas');
        pageCanvas.width = W;
        pageCanvas.height = s.height;
        const ctx = pageCanvas.getContext('2d');
        if (!ctx) return;
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, pageCanvas.width, pageCanvas.height);
        ctx.drawImage(canvas, 0, s.start, W, s.height, 0, 0, W, s.height);
        const pageImg = pageCanvas.toDataURL('image/jpeg', 0.92);

        if (idx === 0) {
          pdf = new jsPDF({ unit: 'mm', format, orientation });
        } else {
          pdf.addPage(format, orientation);
        }
        // ページ全面に配置(中身の高さ=ページ高さなので余白なし)
        pdf.addImage(pageImg, 'JPEG', 0, 0, imgW, sliceHmm);
      });
      if (!pdf) {
        console.error('[Minutes] PDF生成失敗: ページが作成されませんでした');
        return null;
      }

      const pdfBlob = pdf.output('blob');
      console.log('[Minutes] PDF blob size:', pdfBlob.size, 'bytes');
      if (pdfBlob.size === 0) {
        console.error('[Minutes] PDF blob が空');
        return null;
      }
      return pdfBlob;
    } catch (e: any) {
      console.error('[Minutes] PDF生成エラー:', e);
      setGeneratingPdf(false);
      return null;
    }
  };

  // 下書き本体を組み立てる (現在のフォーム値スナップショット)
  // 下書き本文(payload)を組み立てる
  const buildPayload = useCallback(() => ({
    meetingDate,
    location,
    department,
    title,
    todayContent,
    completedWork,
    inProgressWork,
    nextActions,
    announcements,
    questionsIdeas,
    freeText,
  }), [meetingDate, location, department, title, todayContent, completedWork, inProgressWork, nextActions, announcements, questionsIdeas, freeText]);

  // 本文が空かどうか (全テキストが空文字。画像のみの下書きは別途あり得る)
  const isDraftEmpty = useCallback(() => {
    return !location.trim() && !title.trim() && !todayContent.trim()
      && !completedWork.trim() && !inProgressWork.trim() && !nextActions.trim()
      && !announcements.trim() && !questionsIdeas.trim() && !freeText.trim();
  }, [location, title, todayContent, completedWork, inProgressWork, nextActions, announcements, questionsIdeas, freeText]);

  // 下書き本文をサーバー(アカウント)へ保存する
  const putDraft = useCallback(async (payload: any, keepalive = false) => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('no session');
    const res = await fetch(draftApi, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload }),
      keepalive,
    });
    if (!res.ok) throw new Error('save failed');
  }, [supabase, draftApi]);

  // 自動保存: フォーム値が変化してから 2.5 秒でサーバーへ保存。
  // 下書き読込完了後のみ(空で上書きしない)。編集モード・空本文は対象外。
  useEffect(() => {
    if (isEditing) return;
    if (!draftReady) return;
    if (isDraftEmpty()) return;
    const timer = window.setTimeout(() => {
      putDraft(buildPayload()).then(() => setLastSavedAt(Date.now())).catch(e => console.warn('[Minutes] auto-save error:', e));
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [isEditing, draftReady, isDraftEmpty, buildPayload, putDraft]);

  // 取りこぼし防止: 背面化/閉じる直前に keepalive でベストエフォート保存。
  const buildPayloadRef = useRef(buildPayload);
  buildPayloadRef.current = buildPayload;
  const isDraftEmptyRef = useRef(isDraftEmpty);
  isDraftEmptyRef.current = isDraftEmpty;
  const draftReadyRef = useRef(draftReady);
  draftReadyRef.current = draftReady;
  useEffect(() => {
    if (isEditing) return;
    const flush = () => {
      if (!draftReadyRef.current) return;
      if (isDraftEmptyRef.current()) return;
      putDraft(buildPayloadRef.current(), true).catch(() => { /* best-effort */ });
    };
    const onVisibility = () => { if (document.visibilityState === 'hidden') flush(); };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', flush);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', flush);
    };
  }, [isEditing, putDraft]);

  // 手動保存: ボタンタップで即座にサーバーへ下書き保存
  const handleSaveDraft = useCallback(async () => {
    if (isEditing) return;
    if (savingDraft) return;
    if (isDraftEmpty() && images.length === 0) {
      alert('入力内容がありません');
      return;
    }
    setSavingDraft(true);
    try {
      await putDraft(buildPayload());
      setLastSavedAt(Date.now());
      setDraftRestored(false);
      setDraftSavedToast(true);
      window.setTimeout(() => setDraftSavedToast(false), 3000);
    } catch (e) {
      console.error('[Minutes] save draft error:', e);
      alert('下書きの保存に失敗しました（通信環境をご確認ください）');
    } finally {
      setTimeout(() => setSavingDraft(false), 400);
    }
  }, [isEditing, savingDraft, isDraftEmpty, images.length, putDraft, buildPayload]);

  // 下書きを破棄 (サーバーの下書きを削除してフォームをリセット)
  const handleDiscardDraft = useCallback(async () => {
    if (!confirm('下書きを破棄してフォームをリセットしますか？（他の端末の下書きも削除されます）')) return;
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (session) await fetch(draftApi, { method: 'DELETE', headers: { Authorization: `Bearer ${session.access_token}` } });
    } catch (e) { console.warn('[Minutes] discard draft error', e); }
    setMeetingDate(isoLocal);
    setLocation('');
    setDepartment(defaultTab || tabOptions[0] || '');
    setTitle('');
    setTodayContent('');
    setCompletedWork('');
    setInProgressWork('');
    setNextActions('');
    setAnnouncements('');
    setQuestionsIdeas('');
    setFreeText('');
    setImages([]);
    setLastSavedAt(null);
    setDraftRestored(false);
  }, [supabase, draftApi, isoLocal, defaultTab, tabOptions]);

  // 下書き保存時刻のフォーマット
  const formatSavedAt = (ts: number): string => {
    const diff = Date.now() - ts;
    if (diff < 60000) return 'たった今';
    if (diff < 3600000) return `${Math.floor(diff / 60000)}分前`;
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isValid || submitting || loadingExistingImages || loadingDraft) return;
    setSubmitting(true);
    try {
      // 1) PDF生成（失敗してもデータ送信は続行）
      const pdfBlob = await generatePdfBlob();
      if (!pdfBlob) {
        const msg = isEditing
          ? 'PDFの生成に失敗しました。PDFを更新せず、本文のみ保存しますか？\n（PDFは前回の内容のままになります）'
          : 'PDFの生成に失敗しました。PDFなしで議事録を保存しますか？\n（保存後、一覧画面から再度登録し直すこともできます）';
        const proceed = confirm(msg);
        if (!proceed) {
          setSubmitting(false);
          return;
        }
      }

      // 2) サーバーへ multipart で送信
      const fd = new FormData();
      fd.append('department', department);
      fd.append('meetingDate', new Date(meetingDate).toISOString());
      fd.append('location', location.trim());
      fd.append('title', title.trim());
      fd.append('todayContent', todayContent.trim());
      if (completedWork.trim()) fd.append('completedWork', completedWork.trim());
      if (inProgressWork.trim()) fd.append('inProgressWork', inProgressWork.trim());
      if (nextActions.trim()) fd.append('nextActions', nextActions.trim());
      if (announcements.trim()) fd.append('announcements', announcements.trim());
      if (questionsIdeas.trim()) fd.append('questionsIdeas', questionsIdeas.trim());
      if (freeText.trim()) fd.append('freeText', freeText.trim());
      if (pdfBlob) {
        fd.append('pdf', pdfBlob, `${title.trim() || 'minute'}.pdf`);
      }

      // dataURL → File 変換（下書きから読み込んだ画像を送信するため）
      const dataUrlToFile = (dataUrl: string, filename: string): File | null => {
        try {
          const [head, b64] = dataUrl.split(',');
          const mime = (head.match(/data:([^;]+)/)?.[1]) || 'image/jpeg';
          const bin = atob(b64);
          const arr = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
          return new File([arr], filename, { type: mime });
        } catch { return null; }
      };

      // 添付画像を multipart に詰める (image0, image1, ...)
      // - file 有り: そのまま送信
      // - 新規作成で下書きから読み込んだ画像(file 無し・dataUrl 有り): dataURL を File 化して送信
      let imgIdx = 0;
      for (const im of images) {
        let fileToSend: File | null = im.file || null;
        if (!fileToSend && !isEditing && im.dataUrl && !im.existingPath) {
          fileToSend = dataUrlToFile(im.dataUrl, im.name || `image${imgIdx}.jpg`);
        }
        if (fileToSend) {
          fd.append(`image${imgIdx}`, fileToSend, im.name || `image${imgIdx}.jpg`);
          imgIdx++;
        }
      }
      // 編集時: 保持する既存画像パス一覧
      if (isEditing) {
        const keep = [
          ...images.filter(im => im.existingPath).map(im => im.existingPath!),
          ...failedImagePaths,
        ];
        fd.append('keepImagePaths', JSON.stringify(keep));
      }

      const { data: { session } } = await supabase.auth.getSession();
      if (!session) throw new Error('未ログイン');

      // 編集モード: PUT /:minuteId、新規モード: POST
      const url = isEditing && editingMinute
        ? `${apiBase}/${editingMinute.id}`
        : apiBase;
      const method = isEditing ? 'PUT' : 'POST';
      const res = await fetch(url, {
        method,
        headers: { 'Authorization': `Bearer ${session.access_token}` },
        body: fd,
      });
      const r = await res.json();
      console.log('[Minutes] サーバー応答:', r);
      if (res.ok && r.success) {
        if (r.pdfUploadError) {
          const msg = isEditing
            ? `議事録を更新しましたが、PDFのアップロードに失敗しました:\n${r.pdfUploadError}`
            : `議事録を保存しましたが、PDFのアップロードに失敗しました:\n${r.pdfUploadError}`;
          alert(msg);
        }
        // 新規作成成功時のみ、サーバーの下書きを削除
        if (!isEditing) {
          try { await fetch(draftApi, { method: 'DELETE', headers: { Authorization: `Bearer ${session.access_token}` } }); } catch { /* ignore */ }
        }
        onCreated();
      } else {
        alert(r.error || (isEditing ? '更新に失敗しました' : '登録に失敗しました'));
      }
    } catch (e: any) {
      console.error('[Minutes] save error:', e);
      alert(`${isEditing ? '更新' : '登録'}に失敗しました: ${e?.message || ''}`);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div key={isEditing ? 'minutes-edit' : 'minutes-create'} className="fixed inset-0 z-50 bg-gray-50 flex flex-col animate-view-enter" style={{ height: lockedHeight ? `${lockedHeight}px` : '100dvh', paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}>
      {/* ヘッダー（白背景 + 薄い青アクセント） */}
      <div className="bg-white flex items-center justify-between px-4 sm:px-6 py-3 sm:py-4 flex-shrink-0 border-b border-gray-200">
        <button
          onClick={onBack}
          className="flex items-center gap-2 text-gray-600 hover:text-gray-900 transition-colors"
        >
          <ArrowLeft className="w-5 h-5" />
          <span className="text-sm">戻る</span>
        </button>
        <h3 className="text-gray-900 font-bold">{isEditing ? '議事録編集' : '議事録登録'}</h3>
        <div className="w-16" />
      </div>

      {/* overscrollBehavior: 'contain' で最上部からのオーバースクロールが
          ルート(body)へ連鎖して pull-to-refresh(再読込)を誘発するのを防ぐ。
          再読込は SW の network-first(最大1.5秒)により「約1秒フリーズ」して見える。
          他のモーダルのスクロール領域と同じ対策。 */}
      <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-4 sm:py-6" style={{ overflowX: 'hidden', overscrollBehavior: 'contain' }}>
        <form onSubmit={handleSubmit} className="space-y-4 max-w-2xl mx-auto bg-white rounded-2xl shadow-sm p-4 sm:p-6">
          {/* 下書き復元バナー (新規作成モードのみ) */}
          {!isEditing && draftRestored && lastSavedAt && (
            <div className="flex items-start gap-2 px-3 py-2 bg-amber-50 border border-amber-200 rounded-lg text-sm">
              <FileText className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
              <div className="flex-1 min-w-0 text-amber-800">
                前回の下書きを復元しました（{formatSavedAt(lastSavedAt)}保存）
              </div>
              <button
                type="button"
                onClick={() => setDraftRestored(false)}
                className="p-1 hover:bg-amber-100 rounded text-amber-600"
                title="閉じる"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* 下書き状態インジケータ (新規作成モードのみ、保存済みのとき)。
              自動保存が効いていることを伝え、閉じても続きから再開できると分かるようにする。 */}
          {!isEditing && !draftRestored && lastSavedAt && (
            <p className="text-xs text-gray-500">自動保存しました（{formatSavedAt(lastSavedAt)}）・閉じても「途中から再開」から続けられます</p>
          )}

          {/* 日時 */}
          <Field label="日時" required>
            <input
              type="datetime-local"
              value={meetingDate}
              onChange={(e) => setMeetingDate(e.target.value)}
              className="w-full px-4 py-2 border-2 border-gray-300 rounded-lg focus:border-blue-500 focus:ring-2 focus:ring-blue-200 focus:outline-none text-gray-900"
              style={{ minWidth: 0, maxWidth: '100%', width: '100%', boxSizing: 'border-box', fontSize: '16px', WebkitAppearance: 'none', appearance: 'none' }}
              required
            />
          </Field>

          {/* 場所 */}
          <Field label="場所" required>
            <input
              type="text"
              value={location}
              onChange={(e) => setLocation(e.target.value)}
              className="w-full px-4 py-2 border-2 border-gray-300 rounded-lg focus:border-blue-500 focus:ring-2 focus:ring-blue-200 focus:outline-none text-gray-900"
              placeholder="例: 会議室A"
              required
            />
          </Field>

          {/* 部門 / カテゴリ */}
          <Field label={tabLabel} required>
            {tabOptions.length === 0 ? (
              <p className="text-sm text-gray-500 px-3 py-2 bg-gray-50 border border-gray-200 rounded-lg">
                登録済みのカテゴリがありません。一覧画面の「カテゴリ管理」から先に追加してください。
              </p>
            ) : (
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                {tabOptions.map(d => (
                  <button
                    key={d}
                    type="button"
                    onClick={() => setDepartment(d)}
                    className={`px-2 py-2 text-sm font-medium rounded-lg border-2 transition-colors ${
                      department === d
                        ? 'bg-blue-50 text-blue-700 border-blue-300'
                        : 'bg-gray-50 text-gray-700 border-gray-200 hover:bg-blue-50 hover:border-blue-200'
                    }`}
                  >
                    {d}
                  </button>
                ))}
              </div>
            )}
          </Field>

          {/* タイトル */}
          <Field label="タイトル" required>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="w-full px-4 py-2 border-2 border-gray-300 rounded-lg focus:border-blue-500 focus:ring-2 focus:ring-blue-200 focus:outline-none text-gray-900"
              placeholder="例: 5月度定例会議"
              required
            />
          </Field>

          {/* 今日の内容 */}
          <Field label="今日の内容" required>
            <textarea
              value={todayContent}
              onChange={(e) => setTodayContent(e.target.value)}
              rows={8}
              className="w-full px-4 py-2 border-2 border-gray-300 rounded-lg focus:border-blue-500 focus:ring-2 focus:ring-blue-200 focus:outline-none text-gray-900 resize-none"
              placeholder="本日の会議の内容をまとめて記入してください"
              required
            />
          </Field>

          {/* 任意項目 */}
          <Field label="完了した仕事">
            <textarea value={completedWork} onChange={(e) => setCompletedWork(e.target.value)} rows={6}
              className="w-full px-4 py-2 border-2 border-gray-300 rounded-lg focus:border-blue-500 focus:ring-2 focus:ring-blue-200 focus:outline-none text-gray-900 resize-none" />
          </Field>
          <Field label="進行中の仕事">
            <textarea value={inProgressWork} onChange={(e) => setInProgressWork(e.target.value)} rows={6}
              className="w-full px-4 py-2 border-2 border-gray-300 rounded-lg focus:border-blue-500 focus:ring-2 focus:ring-blue-200 focus:outline-none text-gray-900 resize-none" />
          </Field>
          <Field label="次回やること">
            <textarea value={nextActions} onChange={(e) => setNextActions(e.target.value)} rows={6}
              className="w-full px-4 py-2 border-2 border-gray-300 rounded-lg focus:border-blue-500 focus:ring-2 focus:ring-blue-200 focus:outline-none text-gray-900 resize-none" />
          </Field>
          <Field label="周知事項">
            <textarea value={announcements} onChange={(e) => setAnnouncements(e.target.value)} rows={6}
              className="w-full px-4 py-2 border-2 border-gray-300 rounded-lg focus:border-blue-500 focus:ring-2 focus:ring-blue-200 focus:outline-none text-gray-900 resize-none" />
          </Field>
          <Field label="質問・アイデア・やりたいこと">
            <textarea value={questionsIdeas} onChange={(e) => setQuestionsIdeas(e.target.value)} rows={6}
              className="w-full px-4 py-2 border-2 border-gray-300 rounded-lg focus:border-blue-500 focus:ring-2 focus:ring-blue-200 focus:outline-none text-gray-900 resize-none" />
          </Field>
          <Field label="自由記述">
            <textarea value={freeText} onChange={(e) => setFreeText(e.target.value)} rows={3}
              className="w-full px-4 py-2 border-2 border-gray-300 rounded-lg focus:border-blue-500 focus:ring-2 focus:ring-blue-200 focus:outline-none text-gray-900 resize-none" />
          </Field>

          {/* 添付画像 */}
          <Field label={`添付画像（${images.length}枚 / 最大20枚）`}>
            {(loadingExistingImages || loadingDraft) ? (
              <div className="flex items-center justify-center py-4 text-sm text-gray-500">
                <Loader2 className="w-4 h-4 animate-spin mr-2" />
                {loadingDraft ? '下書きの画像を読み込み中...' : '既存の画像を読み込み中...'}
              </div>
            ) : (
              <>
                {failedImagePaths.length > 0 && (
                  <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-1 mb-2">
                    一部の画像（{failedImagePaths.length}枚）を表示できませんでしたが、保存しても削除されず保持されます。
                  </p>
                )}
                {images.length > 0 && (
                  <div className="flex flex-wrap gap-3 mb-2">
                    {images.map(im => {
                      // 長辺基準で 160px に等比縮小（縦横比は厳密に保持）
                      const maxSide = 160;
                      const natW = im.width || maxSide;
                      const natH = im.height || maxSide;
                      const ratio = Math.min(maxSide / natW, maxSide / natH, 1);
                      const w = Math.round(natW * ratio);
                      const h = Math.round(natH * ratio);
                      return (
                        <div
                          key={im.id}
                          className="relative flex-shrink-0 bg-white rounded-lg overflow-hidden border border-gray-200 shadow-sm"
                          style={{ width: `${w}px`, height: `${h}px` }}
                        >
                          <img
                            src={im.dataUrl}
                            alt={im.name}
                            className="block"
                            style={{ width: `${w}px`, height: `${h}px` }}
                          />
                          {im.existingPath && (
                            <span className="absolute bottom-1 left-1 px-1.5 py-0.5 text-[10px] bg-blue-600/90 text-white rounded">
                              既存
                            </span>
                          )}
                          {/* 削除アイコン: 画像の右上内側に常時表示。
                              Tailwind 生成タイミングの揺れを避けるため位置・色は
                              inline style で確実に当てる。 */}
                          <button
                            type="button"
                            onClick={() => handleRemoveImage(im.id)}
                            aria-label="この画像を削除"
                            title="この画像を削除"
                            style={{
                              position: 'absolute',
                              top: '6px',
                              right: '6px',
                              width: '28px',
                              height: '28px',
                              borderRadius: '9999px',
                              background: 'rgba(0,0,0,0.65)',
                              color: '#ffffff',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              cursor: 'pointer',
                              boxShadow: '0 2px 6px rgba(0,0,0,0.25)',
                              border: 'none',
                              padding: 0,
                              zIndex: 2,
                            }}
                            onMouseEnter={(e) => { (e.currentTarget as HTMLButtonElement).style.background = '#dc2626'; }}
                            onMouseLeave={(e) => { (e.currentTarget as HTMLButtonElement).style.background = 'rgba(0,0,0,0.65)'; }}
                          >
                            <X size={16} strokeWidth={2.5} />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
                {images.length < 20 && (
                  <label className={`flex items-center justify-center gap-2 px-4 py-3 border-2 border-dashed rounded-lg transition-colors text-sm font-medium ${uploadingImages ? 'border-gray-200 text-gray-400 cursor-wait' : 'border-gray-300 hover:border-blue-400 hover:bg-blue-50 text-gray-600 hover:text-blue-700 cursor-pointer'}`}>
                    {uploadingImages ? <Loader2 className="w-4 h-4 animate-spin" /> : <ImagePlus className="w-4 h-4" />}
                    <span>{uploadingImages ? '画像を保存中...' : '画像を追加 (PNG/JPEG)'}</span>
                    <input
                      type="file"
                      accept="image/*"
                      multiple
                      disabled={uploadingImages}
                      className="hidden"
                      onChange={(e) => {
                        handlePickImages(e.target.files);
                        // 同じファイルを再選択できるようにリセット
                        e.target.value = '';
                      }}
                    />
                  </label>
                )}
                <p className="text-xs text-gray-500 mt-1">{isEditing ? '添付した画像はPDFの末尾に追加されます。撮った写真は自動的に縮小されます。' : '添付した画像はPDFの末尾に追加されます。写真は下書きとしてアカウントに保存され、他の端末からも開けます。'}</p>
              </>
            )}
          </Field>
        </form>
      </div>

      {/* フッター（キーボード表示中は非表示にして誤タップを防ぐ） */}
      <div className="bg-white border-t border-gray-200 px-4 sm:px-6 py-3 sm:py-4 flex flex-col sm:flex-row gap-2 sm:gap-3 flex-shrink-0" style={{ display: keyboardOpen ? 'none' : undefined }}>
        <div className="flex gap-2 sm:gap-3">
          <button
            type="button"
            onClick={onBack}
            disabled={submitting}
            className="flex-1 sm:flex-none sm:px-4 px-4 py-2 border-2 border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors font-medium disabled:opacity-50 text-sm"
          >
            キャンセル
          </button>
          {/* 下書き保存ボタン (新規作成モードのみ) */}
          {!isEditing && (
            <button
              type="button"
              onClick={handleSaveDraft}
              disabled={submitting || savingDraft || isDraftEmpty()}
              className={`flex-1 sm:flex-none sm:px-4 px-4 py-2 rounded-lg transition-all font-medium border-2 flex items-center justify-center gap-1.5 text-sm ${
                submitting || savingDraft || isDraftEmpty()
                  ? 'bg-gray-100 text-gray-400 border-gray-200 cursor-not-allowed'
                  : 'bg-amber-50 text-amber-700 border-amber-300 hover:bg-amber-100'
              }`}
              title="入力中の内容をこの端末に保存します（後で続きを書けます）"
            >
              {savingDraft && <Loader2 className="w-4 h-4 animate-spin" />}
              下書き保存
            </button>
          )}
          {/* 下書き破棄 (下書きが存在するときのみ) */}
          {!isEditing && lastSavedAt && (
            <button
              type="button"
              onClick={handleDiscardDraft}
              disabled={submitting}
              className="px-3 py-2 rounded-lg border-2 border-gray-200 text-gray-500 hover:bg-gray-50 disabled:opacity-50 text-sm"
              title="下書きを破棄してフォームをリセット"
            >
              <Trash2 className="w-4 h-4" />
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={handleSubmit as any}
          disabled={!isValid || submitting || loadingExistingImages || loadingDraft}
          className={`flex-1 px-4 py-2 rounded-lg transition-all font-bold flex items-center justify-center gap-2 border-2 ${
            !isValid || submitting || loadingExistingImages || loadingDraft
              ? 'bg-gray-100 text-gray-400 border-gray-200 cursor-not-allowed'
              : 'bg-blue-50 text-blue-700 border-blue-300 hover:bg-blue-100'
          }`}
        >
          {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
          {submitting ? 'PDF生成中...' : (isEditing ? '更新' : '登録')}
        </button>
      </div>

      {/* 下書き保存完了トースト (画面下部、3秒で自動非表示) */}
      {draftSavedToast && (
        <div
          className="fixed left-1/2 z-50 px-4 py-2 bg-amber-500 text-white rounded-full shadow-lg text-sm font-medium animate-modal-fade-in flex items-center gap-2"
          style={{
            transform: 'translateX(-50%)',
            bottom: 'calc(80px + env(safe-area-inset-bottom, 0px))',
            pointerEvents: 'none',
          }}
        >
          <FileText className="w-4 h-4" />
          下書きを保存しました
        </div>
      )}

      {/* PDF生成中のローディングオーバーレイ（テンプレートを隠す） */}
      {generatingPdf && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 99999,
            background: 'rgba(255,255,255,0.96)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexDirection: 'column',
            gap: 12,
          }}
        >
          <Loader2 className="w-8 h-8 animate-spin text-blue-500" />
          <p className="text-gray-700 font-medium text-sm">PDF生成中...</p>
        </div>
      )}

      {/* PDF テンプレート - 生成中は画面内に opacity:1 で表示
          （オーバーレイで隠れるのでユーザーには見えない）
          通常時はオフスクリーンに配置 */}
      <div
        ref={previewRef}
        aria-hidden="true"
        style={{
          position: 'fixed',
          left: generatingPdf ? '0px' : '-99999px',
          top: 0,
          width: '794px',  // A4幅 (96dpi)
          padding: '40px 48px',
          background: '#ffffff',
          color: '#1f2937',
          fontFamily: '"Hiragino Sans", "Yu Gothic", "Meiryo", system-ui, sans-serif',
          fontSize: '13px',
          lineHeight: 1.6,
          boxSizing: 'border-box',
          zIndex: generatingPdf ? 50000 : -1,
          opacity: 1,
          pointerEvents: 'none',
        }}
      >
        {/* タイトル */}
        <div style={{
          borderBottom: '3px solid #4f46e5',
          paddingBottom: '12px',
          marginBottom: '16px',
        }}>
          <div style={{ fontSize: '11px', color: '#4338ca', fontWeight: 600, marginBottom: '4px', letterSpacing: '0.5px' }}>
            議事録 / {tabLabel}: {department}
          </div>
          <div style={{ fontSize: '24px', color: '#111827', fontWeight: 700 }}>
            {title || '(無題)'}
          </div>
        </div>

        {/* メタ情報 */}
        <table style={{ width: '100%', borderCollapse: 'collapse', marginBottom: '20px', fontSize: '12px' }}>
          <tbody>
            <tr>
              <td style={{ padding: '6px 8px', background: '#dbeafe', color: '#1e3a8a', fontWeight: 600, width: '90px', borderBottom: '1px solid #bfdbfe' }}>日時</td>
              <td style={{ padding: '6px 8px', borderBottom: '1px solid #bfdbfe' }}>{formatDateForPdf(meetingDate)}</td>
            </tr>
            <tr>
              <td style={{ padding: '6px 8px', background: '#dbeafe', color: '#1e3a8a', fontWeight: 600, borderBottom: '1px solid #bfdbfe' }}>場所</td>
              <td style={{ padding: '6px 8px', borderBottom: '1px solid #bfdbfe' }}>{location}</td>
            </tr>
            <tr>
              <td style={{ padding: '6px 8px', background: '#dbeafe', color: '#1e3a8a', fontWeight: 600, borderBottom: '1px solid #bfdbfe' }}>{tabLabel}</td>
              <td style={{ padding: '6px 8px', borderBottom: '1px solid #bfdbfe' }}>{department}</td>
            </tr>
            <tr>
              <td style={{ padding: '6px 8px', background: '#dbeafe', color: '#1e3a8a', fontWeight: 600 }}>団体</td>
              <td style={{ padding: '6px 8px' }}>{organizationName}</td>
            </tr>
          </tbody>
        </table>

        {/* セクション */}
        <PdfSection title="今日の内容" content={todayContent} />
        {completedWork.trim() && <PdfSection title="完了した仕事" content={completedWork} />}
        {inProgressWork.trim() && <PdfSection title="進行中の仕事" content={inProgressWork} />}
        {nextActions.trim() && <PdfSection title="次回やること" content={nextActions} />}
        {announcements.trim() && <PdfSection title="周知事項" content={announcements} />}
        {questionsIdeas.trim() && <PdfSection title="質問・アイデア・やりたいこと" content={questionsIdeas} />}
        {freeText.trim() && <PdfSection title="自由記述" content={freeText} />}

        {/* 添付画像
            - 各画像は元の縦横比を維持したまま、十分に小さく縮小して PDF に配置
            - 長辺基準で最大 320px に収まるように等比率で縮小（"縮小しながら縦横比を保つ"）
            - flex-wrap で横並び、画像サイズが小さければ複数枚が同じ行に並ぶ */}
        {images.length > 0 && (
          <div style={{ marginBottom: '16px' }}>
            <div style={{
              fontSize: '14px',
              fontWeight: 700,
              color: '#1e40af',
              borderLeft: '4px solid #4f46e5',
              paddingLeft: '10px',
              marginBottom: '8px',
            }}>
              添付画像（{images.length}枚）
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'flex-start' }}>
              {images.map(im => {
                // 長辺を 320px に揃える等比縮小（縦横比は厳密に保持）
                const maxSide = 320;
                const natW = im.width || maxSide;
                const natH = im.height || maxSide;
                const ratio = Math.min(maxSide / natW, maxSide / natH, 1);
                const w = Math.round(natW * ratio);
                const h = Math.round(natH * ratio);
                return (
                  <div key={im.id} data-pdf-atomic="1" style={{
                    border: '1px solid #bfdbfe',
                    borderRadius: '4px',
                    overflow: 'hidden',
                    background: '#ffffff',
                    padding: '4px',
                    boxSizing: 'content-box',
                    pageBreakInside: 'avoid' as any,
                    breakInside: 'avoid',
                    flex: '0 0 auto',
                  }}>
                    <img
                      src={im.dataUrl}
                      alt={im.name}
                      width={w}
                      height={h}
                      style={{
                        width: `${w}px`,
                        height: `${h}px`,
                        display: 'block',
                      }}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function Field({ label, required, children }: { label: string; required?: boolean; children: React.ReactNode }) {
  return (
    <div>
      <label className="block text-gray-700 font-medium text-sm mb-1.5">
        {label}
        {required && <span className="ml-1 text-red-500">*</span>}
      </label>
      {children}
    </div>
  );
}

function PdfSection({ title, content }: { title: string; content: string }) {
  return (
    <div style={{ marginBottom: '16px' }}>
      <div style={{
        fontSize: '14px',
        fontWeight: 700,
        color: '#1e40af',
        borderLeft: '4px solid #4f46e5',
        paddingLeft: '10px',
        marginBottom: '8px',
      }}>
        {title}
      </div>
      <div
        data-pdf-text="1"
        style={{
        whiteSpace: 'pre-wrap',
        padding: '8px 12px',
        background: '#eff6ff',
        border: '1px solid #bfdbfe',
        borderRadius: '4px',
        color: '#1f2937',
        fontSize: '12px',
      }}>
        {content}
      </div>
    </div>
  );
}
