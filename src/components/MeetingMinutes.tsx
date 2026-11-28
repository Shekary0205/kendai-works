/**
 * 議事録機能（全団体共通）
 * - すべての団体が自分で登録するカテゴリで分類
 * - 議事録一覧 (タブ切替)
 * - 議事録登録 (PDF自動生成 + アップロード)
 * - PDFを開く / 削除
 */
import { usePcLayout } from '../hooks/usePcLayout';
import { fitWithin, MAX_IMAGE_EDGE } from '../utils/imageCompress';
import { getSignedUrls, forgetSignedUrl } from '../utils/signedUrlCache';
import { PcPageHead, pcWide } from './PcPageHead';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, Plus, FileText, Loader2, Trash2, Settings, X, Pencil, ImagePlus, ExternalLink, Link2, MoreHorizontal, MessageCircle, Download, FileQuestion } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { ConfirmDialog } from './ConfirmDialog';
import { useBackButtonClose } from '../hooks/useBackButtonClose';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { PastYearNote, type FiscalYearState } from './FiscalYear';
import { LineMinuteSendSheet } from './LineMinuteSendSheet';
import { PdfView } from './PdfViewer';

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
  /** 年度（過去の年度を見ているときは見るだけにする） */
  fiscal?: FiscalYearState | null;
  onOpenFiscalYear?: () => void;
}

export function MeetingMinutes({ organizationId, organizationName, currentUserId, currentUserRole, onBack, onModalOpenChange, fiscal, onOpenFiscalYear }: MeetingMinutesProps) {
  const isPc = usePcLayout();
  // 過去の年度を見ているか（登録・編集・削除の入口を出さない）
  const readOnlyYear = !!fiscal?.isPast;
  // 年度の情報が取れているときだけ、見ている年度で絞り込む
  const listFiscalYear = fiscal?.available ? fiscal.viewYear : null;
  // 権限ヘルパー
  // - 書記(secretary): 議事録の編集 + カテゴリの追加が可能（管理者は書記の機能を内包）
  // - カテゴリの削除は管理者のみ
  const canManageCategories = (currentUserRole === 'admin' || currentUserRole === 'secretary') && !readOnlyYear;
  const canEditAnyMinute = (currentUserRole === 'admin' || currentUserRole === 'secretary') && !readOnlyYear;
  const isAdmin = currentUserRole === 'admin';
  // LINE で知らせられるのは作成者・管理者・書記 (サーバーも同じ判定)
  const canLineSend = (m: { created_by: string }) => m.created_by === currentUserId || currentUserRole === 'admin' || currentUserRole === 'secretary';
  const [lineMinute, setLineMinute] = useState<{ id: string; title: string } | null>(null);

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
  // 行の「…」操作シート (閉じアニメ中に対象が消えないよう、対象は閉じても保持する)
  const [actionMinute, setActionMinute] = useState<Minute | null>(null);
  const [showActions, setShowActions] = useState(false);
  const [openingPdfId, setOpeningPdfId] = useState<string | null>(null);
  // PC 版: 右に本文を出す議事録
  const [pcSelectedId, setPcSelectedId] = useState<string | null>(null);
  // PDF のアプリ内表示 (スマホは全画面の窓、PC は右側の本文と入れ替え)。
  // 以前は別のタブ・外部のビューアで開いていたため、アプリに戻ったときに画面が
  // 読み込み直されるとホームに戻ってしまっていた。
  const [showPdf, setShowPdf] = useState(false);
  const [pdfMinute, setPdfMinute] = useState<Minute | null>(null);
  const [savingPdf, setSavingPdf] = useState(false);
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
    onModalOpenChange?.(view !== 'list' || showCategoryManager || showExternalFileModal || !!editExtTarget || (showPdf && !isPc));
  }, [view, showCategoryManager, showExternalFileModal, editExtTarget, showPdf, isPc, onModalOpenChange]);
  useEffect(() => {
    return () => onModalOpenChange?.(false);
  }, [onModalOpenChange]);

  // 戻るボタン: 登録/編集画面/カテゴリ管理 → 一覧へ
  // (一覧→ホームの戻り処理は Dashboard 側の useBackButtonClose で処理)
  useBackButtonClose(view !== 'list', () => { setView('list'); setEditingMinute(null); });
  const actionsModal = useAnimatedModal(showActions, () => setShowActions(false));
  const categoryManagerModal = useAnimatedModal(showCategoryManager, () => setShowCategoryManager(false));
  const externalFileModal = useAnimatedModal(showExternalFileModal, () => setShowExternalFileModal(false));
  // PDF 表示: 戻る操作(端末の戻る・スワイプ・画面の戻る)で議事録の一覧(PC は本文)に戻す
  const pdfModal = useAnimatedModal(showPdf && !isPc, () => setShowPdf(false));
  useBackButtonClose(showPdf && isPc, () => setShowPdf(false));
  // PC で別の議事録を選んだら本文の表示に戻す
  useEffect(() => { if (isPc) setShowPdf(false); }, [pcSelectedId, isPc]);
  // 編集モーダルは editExtTarget(オブジェクト)に依存するため、閉じアニメ中に null 参照で
  // クラッシュしないよう開くアニメーションのみ（戻るボタンは従来通り）
  useBackButtonClose(!!editExtTarget, () => setEditExtTarget(null));

  const fetchMinutes = useCallback(async () => {
    try {
      setLoading(true);
      // Direct Supabase access: meeting_minutes テーブル + Storage signed URL
      let query = supabase
        .from('meeting_minutes')
        .select('*')
        .eq('organization_id', organizationId);
      if (listFiscalYear !== null) query = query.eq('fiscal_year', listFiscalYear);
      const { data, error } = await query.order('meeting_date', { ascending: false });
      if (error) throw error;

      const rows = (data || []) as Minute[];
      // PDF 署名 URL をまとめて生成
      const paths = rows
        .map(m => m.pdf_path)
        .filter((p): p is string => !!p);
      // 期限内の URL は端末に覚えたものを使い回す (同じ PDF を開き直したときにブラウザに残った分がすぐ出る)
      const urlMap: Map<string, string> = paths.length > 0
        ? await getSignedUrls('meeting-minutes', paths, (ps, exp) => supabase.storage.from('meeting-minutes').createSignedUrls(ps, exp))
        : new Map();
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
  }, [organizationId, listFiscalYear]);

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
      // activeTab が '' のときは「すべて」。選んでいたカテゴリが削除されたら「すべて」に戻す
      setActiveTab(prev => {
        if (prev && !cats.some(c => c.name === prev)) return '';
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

  // フィルタ済み議事録 (タブでフィルタ。'' は「すべて」= 選択中の年度の全カテゴリ)
  const filteredMinutes = useMemo(() =>
    activeTab ? minutes.filter(m => m.department === activeTab) : minutes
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
  // - PDF: アプリ内で表示 (MinutePdfWindow / PC は右側)
  // - それ以外 (Word など・外部リンク):
  //   - ネイティブアプリ: Browser プラグイン (なければ window.open) で外部ブラウザを起動
  //   - Webブラウザ: 新規タブで開く
  const handleOpenPdf = async (minute: Minute) => {
    const url = minute.external_url || minute.pdf_url;
    if (!url || openingPdfId) return;
    // PDF はアプリの中で表示する (Word などほかのファイルと外部リンクは従来どおり外で開く)
    if (isInAppPdf(minute)) {
      setPdfMinute(minute);
      setShowPdf(true);
      return;
    }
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

  const closePdf = () => {
    if (isPc) { setShowPdf(false); return; }
    pdfModal.requestClose();
  };
  // 表示中の PDF を端末に保存する
  const handleSavePdf = async (minute: Minute) => {
    if (savingPdf) return;
    setSavingPdf(true);
    try {
      const data = await loadMinutePdf(minute, supabase);
      const url = window.URL.createObjectURL(new Blob([data], { type: 'application/pdf' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `${(minute.title || '議事録').replace(/[\\/:*?"<>|]/g, '_')}.pdf`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => window.URL.revokeObjectURL(url), 1000);
    } catch (e: any) {
      console.error('[Minutes] save pdf error:', e);
      alert('保存できませんでした。通信を確かめて、もう一度お試しください');
    } finally {
      setSavingPdf(false);
    }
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

  // 編集を開く (外部ファイルはシート、通常の議事録は編集画面)
  const startEdit = (m: Minute) => {
    if (m.is_external) {
      openEditExternal(m);
    } else {
      setEditingMinute(m);
      setView('edit');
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
    const root: React.CSSProperties = { overflow: 'visible', minHeight: '100%', maxWidth: 672, margin: '0 auto', background: 'transparent' };
    const startCreate = () => {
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
    };
    // PC 版: 右側に本文を出す（外部ファイルの議事録は開くボタンだけ）
    const renderPcPane = () => {
      const m = filteredMinutes.find(x => x.id === pcSelectedId) || null;
      if (!m) {
        return createPortal(<div className="kw pc-pane is-empty">議事録を選ぶと、ここに本文が出ます</div>, document.body);
      }
      const isOpenable = !!m.pdf_url || !!m.external_url;
      // 「PDFを開く」を押したら、本文の代わりに PDF を出す
      if (showPdf && pdfMinute?.id === m.id) {
        return (
          <MinutePdfWindow
            minute={m}
            isPc
            saving={savingPdf}
            supabase={supabase}
            formatDate={formatDate}
            onClose={closePdf}
            onSave={() => handleSavePdf(m)}
          />
        );
      }
      const canEdit = !readOnlyYear && (m.created_by === currentUserId || canEditAnyMinute);
      const canDelete = !readOnlyYear && (m.created_by === currentUserId || currentUserRole === 'admin');
      const sections: [string, string | undefined][] = m.is_external ? [] : [
        ['今日の内容', m.today_content],
        ['完了した仕事', m.completed_work],
        ['進行中の仕事', m.in_progress_work],
        ['次回やること', m.next_actions],
        ['周知事項', m.announcements],
        ['質問・アイデア・やりたいこと', m.questions_ideas],
        ['自由記述', m.free_text],
      ];
      const shown = sections.filter(([, v]) => !!v && !!v.trim());
      return createPortal((
        <div className="kw pc-pane" key={m.id}>
          <div className="pc-pane-head">
            <button type="button" className="pc-acc-back" style={{ margin: 0 }} onClick={() => setPcSelectedId(null)}><X />閉じる</button>
            <span style={{ flex: 1 }} />
            {canDelete && (
              <button type="button" className="kw-btn is-text is-sm" style={{ color: 'var(--kw-ng)' }} onClick={() => setDeleteTarget(m)}><Trash2 />削除</button>
            )}
            {canLineSend(m) && (
              <button type="button" className="kw-btn is-secondary is-sm" style={{ background: 'var(--kw-surface)' }} onClick={() => setLineMinute({ id: m.id, title: m.title })}><MessageCircle />LINEで知らせる</button>
            )}
            {canEdit && (
              <button type="button" className="kw-btn is-secondary is-sm" style={{ background: 'var(--kw-surface)' }} onClick={() => startEdit(m)}><Pencil />編集</button>
            )}
            {isOpenable && (
              <button type="button" className="kw-btn is-primary is-sm" disabled={openingPdfId === m.id} onClick={() => handleOpenPdf(m)}>
                {isInAppPdf(m) ? <FileText /> : <ExternalLink />}{m.is_external ? 'ファイルを開く' : 'PDFを開く'}
              </button>
            )}
          </div>
          <main className="kw-body" style={{ gap: 16, overflowY: 'auto', overscrollBehavior: 'contain', minHeight: 0 }}>
            <div className="kw-card" style={{ gap: 20, maxWidth: 720, width: '100%', margin: '0 auto' }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <h2 style={{ fontSize: 22, fontWeight: 700, lineHeight: 1.4, overflowWrap: 'anywhere' }}>{m.title}</h2>
                <span className="kw-sub kw-num">
                  {formatDate(m.meeting_date)}{m.location ? ` ・ ${m.location}` : ''}{m.created_by_name ? ` ・ 作成者: ${m.created_by_name}` : ''}
                </span>
              </div>
              {shown.map(([label, value]) => (
                <section key={label} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <h3 style={{ fontSize: 14, fontWeight: 700, color: 'var(--kw-sub)' }}>{label}</h3>
                  <p style={{ fontSize: 16, lineHeight: 1.8, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{value}</p>
                </section>
              ))}
              {m.is_external && <span className="kw-sub">外部ファイルとして登録された議事録です</span>}
              {!m.is_external && !!m.image_paths?.length && <span className="kw-sub">写真 {m.image_paths.length}枚はPDFで見られます</span>}
            </div>
          </main>
        </div>
      ), document.body);
    };
    return (
      <div key="minutes-list" className={`kw kw-enter${isPc ? ' pc-split' : ''}`} style={isPc ? { ...pcWide(root), margin: 0 } : root}>
        {isPc && renderPcPane()}
        {/* スマホ: PDF を全画面の窓で出す (戻ると一覧に戻る) */}
        {!isPc && pdfModal.render && pdfMinute && (
          <MinutePdfWindow
            minute={pdfMinute}
            isPc={false}
            closing={pdfModal.closing}
            saving={savingPdf}
            supabase={supabase}
            formatDate={formatDate}
            onClose={closePdf}
            onSave={() => handleSavePdf(pdfMinute)}
          />
        )}
        {isPc ? (
          <PcPageHead title="議事録">
            {canManageCategories && (
              <button type="button" className="kw-btn is-secondary" style={{ background: 'var(--kw-surface)' }} onClick={() => setShowCategoryManager(true)}><Settings />カテゴリ管理</button>
            )}
          </PcPageHead>
        ) : (
        <header className="kw-top is-sub">
          <button className="kw-icon-btn" aria-label="戻る" onClick={onBack}><ChevronLeft /></button>
          <h1>議事録</h1>
          {/* カテゴリ管理 (管理者・書記) */}
          {canManageCategories ? (
            <button className="kw-icon-btn" aria-label="カテゴリ管理" onClick={() => setShowCategoryManager(true)}><Settings /></button>
          ) : (
            <span className="kw-top-space" />
          )}
        </header>
        )}

        <main className="kw-body" style={{ gap: 16 }}>
          {!isPc && <p className="kw-sub kw-ellip" style={{ padding: '0 4px' }}>{organizationName}</p>}
          <PastYearNote fiscal={fiscal} onOpen={onOpenFiscalYear} />

          {/* 途中から再開 (下書きがあるときだけ) */}
          {hasDraft && !readOnlyYear && (
            <button
              className="kw-btn is-tonal is-block"
              onClick={() => {
                if (categories.length === 0) {
                  alert('議事録を登録するには、先にカテゴリを追加してください');
                  if (canManageCategories) setShowCategoryManager(true);
                  return;
                }
                setResumeFromDraft(true);
                setView('create');
              }}
            >
              <FileText />
              途中から再開
            </button>
          )}

          {/* カテゴリ */}
          {tabNames.length > 0 ? (
            <div className="kw-chips is-white is-scroll">
              <button className={`kw-chip${activeTab === '' ? ' is-on' : ''}`} aria-pressed={activeTab === ''} onClick={() => setActiveTab('')}>
                すべて
                {minutes.length > 0 && <span className="kw-num" style={{ fontSize: 12, opacity: 0.7 }}>{minutes.length}</span>}
              </button>
              {tabNames.map(d => {
                const count = deptCount.get(d) || 0;
                return (
                  <button key={d} className={`kw-chip${activeTab === d ? ' is-on' : ''}`} aria-pressed={activeTab === d} onClick={() => setActiveTab(d)}>
                    {d}
                    {count > 0 && <span className="kw-num" style={{ fontSize: 12, opacity: 0.7 }}>{count}</span>}
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center' }}>
              <span className="kw-ic"><Settings /></span>
              <b>カテゴリがまだありません</b>
              {canManageCategories ? (
                <button className="kw-btn is-tonal is-sm" onClick={() => setShowCategoryManager(true)}>
                  <Plus />
                  カテゴリを追加
                </button>
              ) : (
                <span className="kw-sub">管理者・書記にカテゴリの追加を依頼してください</span>
              )}
            </div>
          )}

          {/* 議事録リスト */}
          {loading ? (
            <div style={{ display: 'flex', justifyContent: 'center', padding: '48px 0' }}>
              <Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} />
            </div>
          ) : filteredMinutes.length === 0 ? (
            <div className="kw-card kw-swap" style={{ alignItems: 'center', textAlign: 'center', padding: '40px 20px' }}>
              <span className="kw-ic"><FileText /></span>
              <b>{activeTab ? `${activeTab} の議事録はまだありません` : '議事録はまだありません'}</b>
            </div>
          ) : (
            <div className="kw-group kw-swap" key={activeTab}>
              {filteredMinutes.map(m => {
                const hasExternal = !!m.is_external;
                const hasPdf = !!m.pdf_url && !m.is_external;
                const isOpenable = !!m.pdf_url || !!m.external_url;
                const isOpening = openingPdfId === m.id;
                const canEdit = !readOnlyYear && (m.created_by === currentUserId || canEditAnyMinute);
                const canDelete = !readOnlyYear && (m.created_by === currentUserId || currentUserRole === 'admin');
                return (
                  <div
                    key={m.id}
                    role="button"
                    tabIndex={0}
                    className="kw-row"
                    style={isPc
                      ? { cursor: 'pointer', background: pcSelectedId === m.id ? 'var(--kw-p-soft)' : undefined }
                      : { cursor: isOpenable ? 'pointer' : 'default', opacity: isOpenable ? 1 : 0.7 }}
                    aria-current={isPc && pcSelectedId === m.id ? 'true' : undefined}
                    onClick={() => {
                      if (isPc) { setPcSelectedId(m.id); return; }
                      if (isOpenable && !isOpening) handleOpenPdf(m);
                    }}
                    onKeyDown={(e) => {
                      if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) {
                        e.preventDefault();
                        if (isPc) { setPcSelectedId(m.id); return; }
                        if (isOpenable && !isOpening) handleOpenPdf(m);
                      }
                    }}
                  >
                    <span className={`kw-ic${hasExternal ? ' is-ok' : ' is-p'}`}>
                      {isOpening ? <Loader2 className="animate-spin" /> : hasExternal ? <ExternalLink /> : <FileText />}
                    </span>
                    <div className="kw-row-main">
                      <b className="kw-ellip">{m.title}</b>
                      <span className="kw-ellip kw-num">
                        {formatDate(m.meeting_date)}{m.location ? ` ・ ${m.location}` : ''}
                      </span>
                      {/* 「すべて」ではどのカテゴリの議事録か分かるように、カテゴリ名を色付きで添える */}
                      {((!activeTab && m.department) || m.created_by_name) && (
                        <span className="kw-ellip">
                          {!activeTab && m.department && <span style={{ color: 'var(--kw-p)', fontWeight: 700 }}>{m.department}</span>}
                          {!activeTab && m.department && m.created_by_name && ' ・ '}
                          {m.created_by_name && `作成者: ${m.created_by_name}`}
                        </span>
                      )}
                    </div>
                    {!hasPdf && !hasExternal && <span className="kw-pill">PDF未生成</span>}
                    {isPc ? null : (canDelete || canLineSend(m)) ? (
                      <button
                        className="kw-icon-btn is-bare"
                        aria-label="操作"
                        onClick={(e) => {
                          e.stopPropagation();
                          setActionMinute(m);
                          setShowActions(true);
                        }}
                      >
                        <MoreHorizontal />
                      </button>
                    ) : canEdit ? (
                      <button
                        className="kw-icon-btn is-bare"
                        aria-label="編集"
                        onClick={(e) => {
                          e.stopPropagation();
                          startEdit(m);
                        }}
                      >
                        <Pencil />
                      </button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </main>

        {!readOnlyYear && <div className="kw-actionbar" style={{ position: 'sticky', bottom: 0, zIndex: 2, background: 'linear-gradient(to top, var(--kw-bg) 70%, transparent)', paddingBottom: 'calc(16px + env(safe-area-inset-bottom, 0px))' }}>
          <button className="kw-btn is-white" style={{ padding: '0 10px', fontSize: 14, minWidth: 0, flex: '1 1 0' }} onClick={handleOpenExternalFileModal}>
            <Link2 />
            外部ファイル登録
          </button>
          <button className="kw-btn is-primary" style={{ padding: '0 10px', fontSize: 14, minWidth: 0, flex: '1 1 0' }} onClick={startCreate}>
            <Plus />
            議事録を登録
          </button>
        </div>}

        {/* 行の操作シート */}
        {actionsModal.render && actionMinute && createPortal(
          <div className={`kw${actionsModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'transparent' }}>
            <button className="kw-scrim" aria-label="閉じる" onClick={actionsModal.requestClose} />
            <div className="kw-sheet" style={{ gap: 16, maxHeight: '90%', paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
              <span className="kw-grab" />
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <h2 className="kw-ellip" style={{ flex: 1, minWidth: 0 }}>{actionMinute.title}</h2>
                <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={actionsModal.requestClose}><X /></button>
              </div>
              <div className="kw-group">
                {canLineSend(actionMinute) && (
                <button
                  className="kw-row"
                  onClick={() => {
                    const target = actionMinute;
                    actionsModal.requestClose();
                    setLineMinute({ id: target.id, title: target.title });
                  }}
                >
                  <span className="kw-ic is-plain"><MessageCircle /></span>
                  <div className="kw-row-main" style={{ textAlign: 'left' }}><b>LINEで知らせる</b></div>
                </button>
                )}
                {!readOnlyYear && (actionMinute.created_by === currentUserId || canEditAnyMinute) && (
                <button
                  className="kw-row"
                  onClick={() => {
                    const target = actionMinute;
                    actionsModal.requestClose();
                    startEdit(target);
                  }}
                >
                  <span className="kw-ic is-plain"><Pencil /></span>
                  <div className="kw-row-main" style={{ textAlign: 'left' }}><b>編集</b></div>
                </button>
                )}
                {!readOnlyYear && (actionMinute.created_by === currentUserId || currentUserRole === 'admin') && (
                <button
                  className="kw-row"
                  style={{ color: 'var(--kw-ng)' }}
                  onClick={() => {
                    const target = actionMinute;
                    actionsModal.requestClose();
                    setDeleteTarget(target);
                  }}
                >
                  <span className="kw-ic is-ng"><Trash2 /></span>
                  <div className="kw-row-main" style={{ textAlign: 'left' }}><b>削除</b></div>
                </button>
                )}
              </div>
            </div>
          </div>, document.body)}

        {/* LINE で知らせる */}
        <LineMinuteSendSheet organizationId={organizationId} minute={lineMinute} onClose={() => setLineMinute(null)} />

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

        {/* カテゴリ管理シート
            カテゴリ削除の ConfirmDialog は別の最前面(z-index 1100)に出る。 */}
        {categoryManagerModal.render && (
          <SheetShell closing={categoryManagerModal.closing} onClose={categoryManagerModal.requestClose} title="カテゴリ管理">
            {/* 追加フォーム
                captureInput=false で IME が正常動作するため、標準的な
                controlled input でOK。Enter キーは確定 Enter (IME) を
                nativeEvent.isComposing で除外しつつ submit する。 */}
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                type="text"
                className="kw-input"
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
                style={{ flex: 1, minWidth: 0 }}
              />
              <button
                type="button"
                className="kw-btn is-tonal"
                style={{ height: 56 }}
                onClick={() => handleAddCategory()}
                disabled={!newCategoryName.trim() || addingCategory}
              >
                {addingCategory ? <Loader2 className="animate-spin" /> : <Plus />}
                追加
              </button>
            </div>

            {/* 一覧 */}
            {categories.length === 0 ? (
              <p className="kw-sub" style={{ textAlign: 'center', padding: '16px 0' }}>カテゴリがまだありません</p>
            ) : (
              <div className="kw-group">
                {categories.map(cat => (
                  <div key={cat.id} className="kw-row">
                    <div className="kw-row-main"><b className="kw-ellip">{cat.name}</b></div>
                    {isAdmin && (
                      <button
                        className="kw-icon-btn is-bare"
                        style={{ color: 'var(--kw-ng)' }}
                        aria-label="削除"
                        onClick={() => setDeleteCategoryTarget(cat)}
                      >
                        <Trash2 />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </SheetShell>
        )}

        {/* カテゴリ削除確認 */}
        <ConfirmDialog
          isOpen={!!deleteCategoryTarget}
          title="カテゴリを削除"
          message={`カテゴリ「${deleteCategoryTarget?.name}」を削除します。よろしいですか？\n（このカテゴリを使用している議事録がある場合は削除できません。先に議事録を削除するか、別のカテゴリに移してください）`}
          confirmText={deletingCategory ? '削除中...' : '削除'}
          cancelText="キャンセル"
          onConfirm={handleDeleteCategory}
          onCancel={() => setDeleteCategoryTarget(null)}
        />

        {/* 外部ファイル登録シート */}
        {externalFileModal.render && (
          <SheetShell
            closing={externalFileModal.closing}
            onClose={() => { if (!extFileSubmitting) externalFileModal.requestClose(); }}
            title="外部ファイル登録"
            footer={
              <button
                type="button"
                className="kw-btn is-primary is-block"
                onClick={() => handleSubmitExternalFile()}
                disabled={extFileSubmitting || !extFileDept || !extFileDate || !extFileTitle.trim() || !extFile}
              >
                {extFileSubmitting && <Loader2 className="animate-spin" />}
                {extFileSubmitting ? 'アップロード中...' : '登録'}
              </button>
            }
          >
            <form onSubmit={handleSubmitExternalFile} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              <div className="kw-field">
                <div className="kw-label">日付・時刻<span className="kw-req">必須</span></div>
                <input
                  type="datetime-local"
                  className="kw-input"
                  value={extFileDate}
                  onChange={e => setExtFileDate(e.target.value)}
                  required
                  style={{ WebkitAppearance: 'none', appearance: 'none', minWidth: 0 }}
                />
              </div>
              <div className="kw-field">
                <div className="kw-label">タイトル<span className="kw-req">必須</span></div>
                <input
                  type="text"
                  className="kw-input"
                  value={extFileTitle}
                  onChange={e => setExtFileTitle(e.target.value)}
                  placeholder="例: 5月度全体会議 議事録"
                  required
                  maxLength={100}
                />
              </div>
              <div className="kw-field">
                <div className="kw-label">カテゴリ<span className="kw-req">必須</span></div>
                <div className="kw-chips">
                  {tabNames.map(d => (
                    <button key={d} type="button" className={`kw-chip${extFileDept === d ? ' is-on' : ''}`} onClick={() => setExtFileDept(d)}>{d}</button>
                  ))}
                </div>
              </div>
              <div className="kw-field">
                <div className="kw-label">ファイル<span className="kw-req">必須</span></div>
                <FilePick file={extFile} hint="PDF / Word / Excel / PowerPoint など" onPick={setExtFile} />
              </div>
            </form>
          </SheetShell>
        )}

        {/* 外部ファイル編集シート */}
        {editExtTarget && (
          <SheetShell
            closing={false}
            onClose={() => { if (!editExtSubmitting) setEditExtTarget(null); }}
            title="外部ファイルを編集"
            footer={
              <button
                type="button"
                className="kw-btn is-primary is-block"
                onClick={() => handleSubmitEditExternal()}
                disabled={editExtSubmitting || !editExtDept || !editExtDate || !editExtTitle.trim()}
              >
                {editExtSubmitting && <Loader2 className="animate-spin" />}
                {editExtSubmitting ? '更新中...' : '更新'}
              </button>
            }
          >
            <form onSubmit={handleSubmitEditExternal} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              <div className="kw-field">
                <div className="kw-label">日付・時刻<span className="kw-req">必須</span></div>
                <input
                  type="datetime-local"
                  className="kw-input"
                  value={editExtDate}
                  onChange={e => setEditExtDate(e.target.value)}
                  required
                  style={{ WebkitAppearance: 'none', appearance: 'none', minWidth: 0 }}
                />
              </div>
              <div className="kw-field">
                <div className="kw-label">タイトル<span className="kw-req">必須</span></div>
                <input
                  type="text"
                  className="kw-input"
                  value={editExtTitle}
                  onChange={e => setEditExtTitle(e.target.value)}
                  placeholder="例: 5月度全体会議 議事録"
                  required
                  maxLength={100}
                />
              </div>
              <div className="kw-field">
                <div className="kw-label">カテゴリ<span className="kw-req">必須</span></div>
                <div className="kw-chips">
                  {tabNames.map(d => (
                    <button key={d} type="button" className={`kw-chip${editExtDept === d ? ' is-on' : ''}`} onClick={() => setEditExtDept(d)}>{d}</button>
                  ))}
                </div>
              </div>
              <div className="kw-field">
                <div className="kw-label">ファイルを差し替える<span className="kw-sub" style={{ marginLeft: 6, fontWeight: 400 }}>(任意)</span></div>
                <FilePick file={editExtFile} hint="選択しない場合は現在のファイルを保持します" onPick={setEditExtFile} />
              </div>
            </form>
          </SheetShell>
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
      onCreated={(lineTarget) => {
        setView('list');
        setEditingMinute(null);
        setResumeFromDraft(false);
        fetchMinutes();
        if (lineTarget) setLineMinute(lineTarget);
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
  onCreated: (lineTarget?: { id: string; title: string }) => void;
}) {
  const supabase = createClient();
  const isEditing = !!editingMinute;
  // 登録したあと、続けて「LINEで知らせる」を開くか
  const [notifyLine, setNotifyLine] = useState(false);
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
  // 登録ボタンの表示: PDF を作っている間と、写真・PDF を送っている間を分けて出す
  const [sendingMinute, setSendingMinute] = useState(false);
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
        // 期限内の URL は端末に覚えたものを使い回し (ブラウザに残った画像がそのまま使える)、
        // 何枚あっても 1 枚ずつ待たずにまとめて読み込む
        const paths = editingMinute.image_paths!.filter(Boolean);
        const urlMap = await getSignedUrls('meeting-minutes', paths, (ps, exp) => supabase.storage.from('meeting-minutes').createSignedUrls(ps, exp));
        if (cancelled) return;
        const results = await Promise.all(paths.map(async (path): Promise<AttachedImage | null> => {
          const signedUrl = urlMap.get(path);
          if (!signedUrl) return null;
          const s = { path, signedUrl };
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
            return {
              id: s.path,
              dataUrl,
              name: s.path.split('/').pop() || 'image',
              width: dims.w,
              height: dims.h,
              existingPath: s.path,
            };
          } catch (e) {
            console.warn('[Minutes] failed to load existing image', s.path, e);
            forgetSignedUrl('meeting-minutes', s.path);
            return null;
          }
        }));
        results.forEach(r => { if (r) loaded.push(r); });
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
          // 縦長の写真も長い辺で 1600px に収める (以前は幅だけ見ていたので縦長だと 2000px を超えていた)
          const { width: w, height: h } = fitWithin(img.width, img.height, MAX_IMAGE_EDGE);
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
        // html2canvas は既定でページ全体を複製し、全要素の見た目を書き写したうえで、
        // 複製したページの画像(裏に残っているボードの写真・アイコンなど)を全部読み直す。
        // テンプレートは body 直下にあるので、body 直下のほかの要素は複製しない
        // (アプリの画面が大きいほど、画像が多いほど生成が遅くなっていた)。
        ignoreElements: (node: Element) => node.parentElement === document.body && node !== el,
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
      setSendingMinute(true);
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
        onCreated(!isEditing && notifyLine && r.minute?.id ? { id: r.minute.id, title: r.minute.title || title.trim() } : undefined);
      } else {
        alert(r.error || (isEditing ? '更新に失敗しました' : '登録に失敗しました'));
      }
    } catch (e: any) {
      console.error('[Minutes] save error:', e);
      alert(`${isEditing ? '更新' : '登録'}に失敗しました: ${e?.message || ''}`);
    } finally {
      setSubmitting(false);
      setSendingMinute(false);
    }
  };

  const inputAreaStyle = (rows: number): React.CSSProperties => ({ height: 'auto', minHeight: rows * 26 + 32, display: 'block' });
  const screen = (
    <div
      key={isEditing ? 'minutes-edit' : 'minutes-create'}
      className="kw kw-full is-wide kw-enter"
      style={{ position: 'fixed', inset: 0, zIndex: 50, height: lockedHeight ? `${lockedHeight}px` : '100dvh', paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}
    >
      <header className="kw-top is-sub" style={{ flex: 'none', maxWidth: 672, width: '100%', margin: '0 auto' }}>
        <button type="button" className="kw-icon-btn" aria-label="戻る" onClick={onBack}><ChevronLeft /></button>
        <h1>{isEditing ? '議事録編集' : '議事録登録'}</h1>
        <span className="kw-top-space" />
      </header>

      {/* overscrollBehavior: 'contain' で最上部からのオーバースクロールが
          ルート(body)へ連鎖して pull-to-refresh(再読込)を誘発するのを防ぐ。 */}
      <form
        onSubmit={handleSubmit}
        className="kw-body"
        style={{ gap: 16, overflowY: 'auto', overflowX: 'hidden', overscrollBehavior: 'contain', minHeight: 0, maxWidth: 672, width: '100%', margin: '0 auto' }}
      >
        <div className="kw-cols is-even">
        <div>
        {/* 下書き復元バナー (新規作成モードのみ) */}
        {!isEditing && draftRestored && lastSavedAt && (
          <div className="kw-note is-info">
            <FileText />
            <span style={{ flex: 1, minWidth: 0 }}>前回の下書きを復元しました（{formatSavedAt(lastSavedAt)}保存）</span>
            <button type="button" aria-label="閉じる" onClick={() => setDraftRestored(false)} style={{ display: 'grid', placeItems: 'center', width: 32, height: 32 }}>
              <X />
            </button>
          </div>
        )}

        {/* 下書き状態インジケータ (新規作成モードのみ、保存済みのとき) */}
        {!isEditing && !draftRestored && lastSavedAt && (
          <p className="kw-sub" style={{ padding: '0 4px' }}>自動保存しました（{formatSavedAt(lastSavedAt)}）</p>
        )}

        <div className="kw-card">
          {/* 日時 */}
          <Field label="日時" required>
            <input
              type="datetime-local"
              value={meetingDate}
              onChange={(e) => setMeetingDate(e.target.value)}
              className="kw-input"
              style={{ WebkitAppearance: 'none', appearance: 'none', minWidth: 0 }}
              required
            />
          </Field>

          {/* 場所 */}
          <Field label="場所" required>
            <input
              type="text"
              value={location}
              onChange={(e) => setLocation(e.target.value)}
              className="kw-input"
              placeholder="例: 会議室A"
              required
            />
          </Field>

          {/* 部門 / カテゴリ */}
          <Field label={tabLabel} required>
            {tabOptions.length === 0 ? (
              <p className="kw-sub">登録済みのカテゴリがありません。一覧画面の「カテゴリ管理」から先に追加してください。</p>
            ) : (
              <div className="kw-chips">
                {tabOptions.map(d => (
                  <button
                    key={d}
                    type="button"
                    className={`kw-chip${department === d ? ' is-on' : ''}`}
                    onClick={() => setDepartment(d)}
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
              className="kw-input"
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
              className="kw-input is-area"
              style={inputAreaStyle(8)}
              placeholder="本日の会議の内容をまとめて記入してください"
              required
            />
          </Field>
        </div>

        </div>
        <div>
        {/* 任意項目 */}
        <div className="kw-card">
          <Field label="完了した仕事">
            <textarea value={completedWork} onChange={(e) => setCompletedWork(e.target.value)} rows={6} className="kw-input is-area" style={inputAreaStyle(6)} />
          </Field>
          <Field label="進行中の仕事">
            <textarea value={inProgressWork} onChange={(e) => setInProgressWork(e.target.value)} rows={6} className="kw-input is-area" style={inputAreaStyle(6)} />
          </Field>
          <Field label="次回やること">
            <textarea value={nextActions} onChange={(e) => setNextActions(e.target.value)} rows={6} className="kw-input is-area" style={inputAreaStyle(6)} />
          </Field>
          <Field label="周知事項">
            <textarea value={announcements} onChange={(e) => setAnnouncements(e.target.value)} rows={6} className="kw-input is-area" style={inputAreaStyle(6)} />
          </Field>
          <Field label="質問・アイデア・やりたいこと">
            <textarea value={questionsIdeas} onChange={(e) => setQuestionsIdeas(e.target.value)} rows={6} className="kw-input is-area" style={inputAreaStyle(6)} />
          </Field>
          <Field label="自由記述">
            <textarea value={freeText} onChange={(e) => setFreeText(e.target.value)} rows={3} className="kw-input is-area" style={inputAreaStyle(3)} />
          </Field>
        </div>

        {/* 添付画像 */}
        <div className="kw-card">
          <Field label={`添付画像（${images.length}枚 / 最大20枚）`}>
            {(loadingExistingImages || loadingDraft) ? (
              <div className="kw-sub" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, padding: '16px 0' }}>
                <Loader2 className="animate-spin" style={{ width: 18, height: 18 }} />
                {loadingDraft ? '下書きの画像を読み込み中...' : '既存の画像を読み込み中...'}
              </div>
            ) : (
              <>
                {failedImagePaths.length > 0 && (
                  <div className="kw-note">
                    一部の画像（{failedImagePaths.length}枚）を表示できませんが、保存しても保持されます
                  </div>
                )}
                {images.length > 0 && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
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
                          style={{ position: 'relative', flex: 'none', borderRadius: 12, overflow: 'hidden', background: 'var(--kw-soft)', width: `${w}px`, height: `${h}px` }}
                        >
                          <img
                            src={im.dataUrl}
                            alt={im.name}
                            style={{ display: 'block', width: `${w}px`, height: `${h}px` }}
                          />
                          {im.existingPath && (
                            <span className="kw-pill is-info" style={{ position: 'absolute', bottom: 6, left: 6 }}>既存</span>
                          )}
                          <button
                            type="button"
                            onClick={() => handleRemoveImage(im.id)}
                            aria-label="この画像を削除"
                            title="この画像を削除"
                            style={{
                              position: 'absolute',
                              top: 6,
                              right: 6,
                              width: 32,
                              height: 32,
                              borderRadius: '50%',
                              background: 'rgba(0,0,0,0.65)',
                              color: '#fff',
                              display: 'grid',
                              placeItems: 'center',
                              zIndex: 2,
                            }}
                          >
                            <X style={{ width: 16, height: 16, strokeWidth: 2.5 }} />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
                {images.length < 20 && (
                  <label
                    className="kw-btn is-secondary is-block"
                    style={{ cursor: uploadingImages ? 'wait' : 'pointer', opacity: uploadingImages ? 0.6 : 1, fontSize: 16, fontWeight: 700, color: 'var(--kw-text)', padding: '0 24px', justifyContent: 'center' }}
                  >
                    {uploadingImages ? <Loader2 className="animate-spin" /> : <ImagePlus />}
                    <span>{uploadingImages ? '画像を保存中...' : '画像を追加 (PNG/JPEG)'}</span>
                    <input
                      type="file"
                      accept="image/*"
                      multiple
                      disabled={uploadingImages}
                      style={{ display: 'none' }}
                      onChange={(e) => {
                        handlePickImages(e.target.files);
                        // 同じファイルを再選択できるようにリセット
                        e.target.value = '';
                      }}
                    />
                  </label>
                )}
                <span className="kw-hint">{isEditing ? '画像はPDFの末尾に追加されます' : '画像はPDFの末尾に追加され、他の端末からも開けます'}</span>
              </>
            )}
          </Field>
        </div>

        {/* 下書き (新規作成モードのみ) */}
        {!isEditing && (
          <div style={{ display: 'flex', gap: 10 }}>
            <button
              type="button"
              className="kw-btn is-white is-sm"
              style={{ flex: 1 }}
              onClick={handleSaveDraft}
              disabled={submitting || savingDraft || isDraftEmpty()}
            >
              {savingDraft && <Loader2 className="animate-spin" />}
              下書き保存
            </button>
            {/* 下書き破棄 (下書きが存在するときのみ) */}
            {lastSavedAt && (
              <button
                type="button"
                className="kw-btn is-danger is-sm"
                onClick={handleDiscardDraft}
                disabled={submitting}
              >
                <Trash2 />
                下書き破棄
              </button>
            )}
          </div>
        )}
        {!isEditing && (
          <div className="kw-group">
            <div className="kw-row">
              <span className="kw-row-main"><b>登録したらLINEで知らせる</b><span>登録のあと、送り先を選んでLINEに送れます</span></span>
              <button
                type="button"
                role="switch"
                aria-checked={notifyLine}
                aria-label="登録したらLINEで知らせる"
                className={`kw-switch${notifyLine ? ' is-on' : ''}`}
                onClick={() => setNotifyLine(!notifyLine)}
              />
            </div>
          </div>
        )}
        </div>
        </div>
      </form>

      {/* フッター（キーボード表示中は非表示にして誤タップを防ぐ） */}
      <div className="kw-actionbar" style={{ flex: 'none', marginTop: 0, maxWidth: 672, width: '100%', marginLeft: 'auto', marginRight: 'auto', paddingBottom: 16, display: keyboardOpen ? 'none' : undefined }}>
        <button
          type="button"
          className="kw-btn is-secondary"
          onClick={onBack}
          disabled={submitting}
        >
          キャンセル
        </button>
        <button
          type="button"
          className="kw-btn is-primary"
          onClick={handleSubmit as any}
          disabled={!isValid || submitting || loadingExistingImages || loadingDraft}
        >
          {submitting && <Loader2 className="animate-spin" />}
          {submitting ? (sendingMinute ? '送信中...' : 'PDF生成中...') : (isEditing ? '更新' : '登録')}
        </button>
      </div>

      {/* 下書き保存完了トースト (画面下部、3秒で自動非表示)。位置は外側、動きは内側の kw-swap に分ける */}
      {draftSavedToast && (
        <div
          style={{
            position: 'fixed',
            left: '50%',
            transform: 'translateX(-50%)',
            bottom: 'calc(96px + env(safe-area-inset-bottom, 0px))',
            zIndex: 51,
            pointerEvents: 'none',
          }}
        >
          <div
            className="kw-swap"
            style={{
              padding: '10px 18px',
              borderRadius: 999,
              background: 'var(--kw-text)',
              color: '#fff',
              fontSize: 14,
              fontWeight: 600,
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              whiteSpace: 'nowrap',
            }}
          >
            <FileText style={{ width: 18, height: 18 }} />
            下書きを保存しました
          </div>
        </div>
      )}

      {/* PDF生成中のローディングオーバーレイ（テンプレートを隠す）。
          テンプレート(body 直下, z50000)より手前に出すため、こちらも body に出す */}
      {generatingPdf && createPortal(
        <div
          className="kw"
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 99999,
            background: 'rgba(243,244,246,0.96)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexDirection: 'column',
            gap: 12,
          }}
        >
          <Loader2 className="animate-spin" style={{ width: 32, height: 32, color: 'var(--kw-p)' }} />
          <p style={{ fontWeight: 600 }}>PDF生成中...</p>
        </div>,
        document.body
      )}
    </div>
  );

  // PDF テンプレート - 生成中は画面内に opacity:1 で表示
  // （オーバーレイで隠れるのでユーザーには見えない）。通常時はオフスクリーンに配置。
  // .kw の外 (body 直下) に出し、PDF の見た目が画面側の部品スタイルに影響されないようにする。
  const pdfTemplate = (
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
  );

  return (
    <>
      {screen}
      {createPortal(pdfTemplate, document.body)}
    </>
  );
}

function Field({ label, required, children }: { label: string; required?: boolean; children: React.ReactNode }) {
  return (
    <div className="kw-field">
      <div className="kw-label">
        {label}
        {required && <span className="kw-req">必須</span>}
      </div>
      {children}
    </div>
  );
}

// ファイル選択 (外部ファイル登録・編集シート用)
function FilePick({ file, hint, onPick }: { file: File | null; hint: string; onPick: (f: File | null) => void }) {
  if (file) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, minHeight: 56, padding: '8px 8px 8px 16px', borderRadius: 16, background: 'var(--kw-p-soft)' }}>
        <FileText style={{ width: 22, height: 22, color: 'var(--kw-p)' }} />
        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
          <b className="kw-ellip" style={{ fontSize: 15 }}>{file.name}</b>
          <span className="kw-sub kw-num">
            {file.size < 1024 * 1024
              ? `${Math.round(file.size / 1024)} KB`
              : `${(file.size / (1024 * 1024)).toFixed(1)} MB`}
          </span>
        </div>
        <button type="button" className="kw-icon-btn is-bare" aria-label="選択解除" onClick={() => onPick(null)}>
          <X />
        </button>
      </div>
    );
  }
  return (
    <label
      className="kw-btn is-secondary is-block"
      style={{ flexDirection: 'column', gap: 4, height: 'auto', minHeight: 88, padding: '16px', fontSize: 16, fontWeight: 700, color: 'var(--kw-text)', justifyContent: 'center', cursor: 'pointer' }}
    >
      <ExternalLink />
      <span>ファイルを選択</span>
      <span className="kw-sub" style={{ fontWeight: 400 }}>{hint}</span>
      <input
        type="file"
        style={{ display: 'none' }}
        accept=".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.zip,.png,.jpg,.jpeg"
        onChange={e => {
          const f = e.target.files?.[0] || null;
          onPick(f);
          e.target.value = '';
        }}
      />
    </label>
  );
}

// 下から出るシートの外枠
function SheetShell({ closing, onClose, title, footer, children }: { closing: boolean; onClose: () => void; title: string; footer?: React.ReactNode; children: React.ReactNode }) {
  return createPortal(
    <div className={`kw${closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'transparent' }}>
      <button type="button" className="kw-scrim" aria-label="閉じる" onClick={onClose} />
      <div className="kw-sheet" style={{ gap: 16, maxHeight: '90%', paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
        <span className="kw-grab" />
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <h2 style={{ flex: 1, minWidth: 0 }}>{title}</h2>
          <button type="button" className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={onClose}><X /></button>
        </div>
        <div className="kw-scroll" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {children}
        </div>
        {footer}
      </div>
    </div>,
    document.body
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

// ===== PDF のアプリ内表示 =====
// アプリの中で表示する議事録: 作った議事録の PDF と、PDF の外部ファイル
// (Word などは pdf.js で描けないので従来どおり外で開く。外部リンク external_url も外)
function isInAppPdf(m: { pdf_path?: string; pdf_url?: string; external_url?: string }): boolean {
  return !m.external_url && !!m.pdf_url && !!m.pdf_path && /\.pdf$/i.test(m.pdf_path);
}

type SupabaseClient = ReturnType<typeof createClient>;

// 読んだ PDF は 3 件まで端末のメモリに残す (同じ議事録を開き直したときにすぐ出す)
const MINUTE_PDF_CACHE_MAX = 3;
const minutePdfCache = new Map<string, ArrayBuffer>();
function rememberMinutePdf(key: string, data: ArrayBuffer) {
  minutePdfCache.delete(key);
  minutePdfCache.set(key, data);
  while (minutePdfCache.size > MINUTE_PDF_CACHE_MAX) {
    const oldest = minutePdfCache.keys().next().value;
    if (oldest === undefined) break;
    minutePdfCache.delete(oldest);
  }
}

// 署名 URL から PDF を読む。URL が切れていたら発行し直す。
// キーは pdf_path (編集で PDF が作り直されるとパスが変わるので、古い PDF を出さない)
async function loadMinutePdf(m: Minute, supabase: SupabaseClient, signal?: AbortSignal): Promise<ArrayBuffer> {
  const key = m.pdf_path || m.id;
  const cached = minutePdfCache.get(key);
  if (cached) return cached;
  const read = async (url: string) => {
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.arrayBuffer();
  };
  let data: ArrayBuffer;
  try {
    if (!m.pdf_url) throw new Error('no url');
    data = await read(m.pdf_url);
  } catch (e) {
    if (signal?.aborted || !m.pdf_path) throw e;
    forgetSignedUrl('meeting-minutes', m.pdf_path);
    const { data: signed, error } = await supabase.storage.from('meeting-minutes').createSignedUrl(m.pdf_path, 60 * 60);
    if (error || !signed?.signedUrl) throw error || new Error('no url');
    data = await read(signed.signedUrl);
  }
  rememberMinutePdf(key, data);
  return data;
}

function MinutePdfBody({ minute, supabase }: { minute: Minute; supabase: SupabaseClient }) {
  const key = minute.pdf_path || minute.id;
  const [state, setState] = useState<{ kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'pdf'; data: ArrayBuffer }>(() => {
    const cached = minutePdfCache.get(key);
    return cached ? { kind: 'pdf', data: cached } : { kind: 'loading' };
  });
  useEffect(() => {
    const cached = minutePdfCache.get(key);
    if (cached) { setState({ kind: 'pdf', data: cached }); return; }
    const ctrl = new AbortController();
    setState({ kind: 'loading' });
    loadMinutePdf(minute, supabase, ctrl.signal)
      .then((data) => { if (!ctrl.signal.aborted) setState({ kind: 'pdf', data }); })
      .catch((e) => {
        if (ctrl.signal.aborted) return;
        console.error('[Minutes] pdf fetch error:', e);
        setState({ kind: 'error', message: 'PDF を読み込めませんでした。通信を確かめて、もう一度開いてください' });
      });
    return () => ctrl.abort();
    // pdf_url は一覧の取り直しで変わることがあるので、同じ PDF なら読み直さない
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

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
  return <PdfView data={state.data} errorText="PDF を表示できませんでした。「保存」から端末で開いてください" />;
}

interface MinutePdfWindowProps {
  minute: Minute;
  isPc: boolean;
  closing?: boolean;
  saving: boolean;
  supabase: SupabaseClient;
  formatDate: (iso: string) => string;
  onClose: () => void;
  onSave: () => void;
}

// スマホ: 全画面の窓 / PC: 右側 (マニュアルの PDF 表示と同じ形)
function MinutePdfWindow({ minute, isPc, closing, saving, supabase, formatDate, onClose, onSave }: MinutePdfWindowProps) {
  const info = [minute.department, formatDate(minute.meeting_date), minute.created_by_name ? `作成者: ${minute.created_by_name}` : ''].filter(Boolean).join(' ・ ');
  const saveBtn = (
    <button type="button" className="kw-btn is-primary is-sm" disabled={saving} onClick={onSave}>
      {saving ? <Loader2 className="animate-spin" /> : <Download />}保存
    </button>
  );
  const body = (
    <main className="kw-body" style={{ gap: 16, ...(isPc ? { overflowY: 'auto', overscrollBehavior: 'contain', minHeight: 0 } : {}) }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <h2 style={{ fontSize: isPc ? 22 : 19, fontWeight: 700, lineHeight: 1.4, overflowWrap: 'anywhere' }}>{minute.title}</h2>
        <span className="kw-sub kw-num">{info}</span>
      </div>
      {!isPc && <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>{saveBtn}</div>}
      <div className="kw-card kw-drive-view">
        <MinutePdfBody minute={minute} supabase={supabase} />
      </div>
    </main>
  );

  if (isPc) {
    return createPortal(
      <div className="kw pc-pane" key={`pdf-${minute.id}`}>
        <div className="pc-pane-head">
          <button type="button" className="pc-acc-back" style={{ margin: 0 }} onClick={onClose}><ChevronLeft />本文に戻る</button>
          <span style={{ flex: 1 }} />
          {saveBtn}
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
