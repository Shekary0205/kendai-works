/**
 * 議事録機能（藤龍祭実行委員会専用）
 * - 議事録一覧 (部門別タブ切替)
 * - 議事録登録 (PDF自動生成 + アップロード)
 * - PDFを開く / 削除
 */
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { ArrowLeft, Plus, FileText, Loader2, Calendar, MapPin, Trash2, Download, X } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { ConfirmDialog } from './ConfirmDialog';
import { useBackButtonClose } from '../hooks/useBackButtonClose';

const DEPARTMENTS = ['全体', '幹部', '内部', '外部', '広報', '企画', '門', '花火', '会計', '書記'] as const;
type Department = typeof DEPARTMENTS[number];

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
  created_by: string;
  created_by_name?: string;
  created_at: string;
}

interface MeetingMinutesProps {
  organizationId: string;
  organizationName: string;
  currentUserId: string;
  currentUserRole: 'admin' | 'member' | 'accountant';
  onBack: () => void;
  onModalOpenChange?: (open: boolean) => void;
}

export function MeetingMinutes({ organizationId, organizationName, currentUserId, currentUserRole, onBack, onModalOpenChange }: MeetingMinutesProps) {
  const [minutes, setMinutes] = useState<Minute[]>([]);
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState<'list' | 'create'>('list');
  const [activeDept, setActiveDept] = useState<Department>('全体');
  const [deleteTarget, setDeleteTarget] = useState<Minute | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [previewPdf, setPreviewPdf] = useState<{ url: string; title: string } | null>(null);

  const supabase = createClient();
  const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/meeting-minutes/${organizationId}`;

  // モーダル開閉時にタブバー非表示
  useEffect(() => {
    onModalOpenChange?.(view !== 'list' || !!previewPdf);
  }, [view, previewPdf, onModalOpenChange]);
  useEffect(() => {
    return () => onModalOpenChange?.(false);
  }, [onModalOpenChange]);

  // 戻るボタン
  useBackButtonClose(view === 'create', () => setView('list'));
  useBackButtonClose(!!previewPdf, () => setPreviewPdf(null));

  const fetchMinutes = useCallback(async () => {
    try {
      setLoading(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(apiBase, {
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });
      const r = await res.json();
      if (res.ok && r.success) {
        setMinutes(r.minutes || []);
      }
    } catch (e) {
      console.error('[Minutes] fetch error:', e);
    } finally {
      setLoading(false);
    }
  }, [organizationId]);

  useEffect(() => { fetchMinutes(); }, [fetchMinutes]);

  // フィルタ済み議事録（タブの部門でフィルタ）
  const filteredMinutes = useMemo(() =>
    minutes.filter(m => m.department === activeDept)
  , [minutes, activeDept]);

  // 部門別の件数
  const deptCount = useMemo(() => {
    const counts = new Map<string, number>();
    for (const m of minutes) counts.set(m.department, (counts.get(m.department) || 0) + 1);
    return counts;
  }, [minutes]);

  const formatDate = (iso: string) => {
    const d = new Date(iso);
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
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
      <div className="max-w-4xl mx-auto space-y-4">
        {/* ヘッダー */}
        <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
          <button
            onClick={onBack}
            className="flex items-center gap-2 text-gray-600 hover:text-gray-900 mb-4 transition-colors"
          >
            <ArrowLeft className="w-5 h-5" />
            ホームに戻る
          </button>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 bg-amber-100 rounded-lg flex items-center justify-center">
                <FileText className="w-5 h-5 text-amber-700" />
              </div>
              <div>
                <h2 className="text-gray-900 font-bold">議事録</h2>
                <p className="text-gray-500 text-sm">{organizationName}</p>
              </div>
            </div>
            <button
              onClick={() => setView('create')}
              className="flex items-center justify-center gap-2 px-4 py-2 bg-amber-100 hover:bg-amber-200 text-amber-800 border-2 border-amber-300 rounded-lg transition-colors font-bold text-sm"
            >
              <Plus className="w-4 h-4" />
              議事録を登録
            </button>
          </div>
        </div>

        {/* 部門タブ */}
        <div className="bg-white rounded-2xl shadow-lg p-2 sm:p-3 overflow-x-auto">
          <div className="flex gap-1 min-w-max">
            {DEPARTMENTS.map(d => {
              const count = deptCount.get(d) || 0;
              const isActive = activeDept === d;
              return (
                <button
                  key={d}
                  onClick={() => setActiveDept(d)}
                  className={`px-3 py-2 rounded-lg text-sm font-medium transition-colors flex-shrink-0 ${
                    isActive
                      ? 'bg-amber-100 text-amber-800 border-2 border-amber-400'
                      : 'bg-gray-50 text-gray-700 border-2 border-transparent hover:bg-gray-100'
                  }`}
                >
                  {d}
                  {count > 0 && (
                    <span className={`ml-1.5 px-1.5 py-0.5 text-[10px] rounded-full ${isActive ? 'bg-amber-200 text-amber-900' : 'bg-gray-200 text-gray-600'}`}>
                      {count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* 議事録リスト */}
        <div className="bg-white rounded-2xl shadow-lg overflow-hidden">
          {loading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="w-6 h-6 animate-spin text-amber-600" />
            </div>
          ) : filteredMinutes.length === 0 ? (
            <div className="text-center py-12 px-4">
              <FileText className="w-12 h-12 text-gray-300 mx-auto mb-3" />
              <p className="text-gray-500 text-sm">{activeDept} の議事録はまだありません</p>
            </div>
          ) : (
            <div className="divide-y divide-gray-100">
              {filteredMinutes.map(m => (
                <div key={m.id} className="p-4 hover:bg-gray-50 transition-colors">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap mb-1">
                        <h3 className="text-gray-900 font-bold text-sm sm:text-base truncate">{m.title}</h3>
                        <span className="px-2 py-0.5 text-[10px] bg-amber-100 text-amber-800 rounded-full font-medium">
                          {m.department}
                        </span>
                      </div>
                      <div className="flex items-center gap-3 text-xs text-gray-500 flex-wrap">
                        <span className="flex items-center gap-1">
                          <Calendar className="w-3 h-3" />
                          {formatDate(m.meeting_date)}
                        </span>
                        <span className="flex items-center gap-1">
                          <MapPin className="w-3 h-3" />
                          {m.location}
                        </span>
                      </div>
                      {m.created_by_name && (
                        <p className="text-xs text-gray-400 mt-1">作成者: {m.created_by_name}</p>
                      )}
                    </div>
                    <div className="flex items-center gap-1 flex-shrink-0">
                      {m.pdf_url && (
                        <button
                          onClick={() => setPreviewPdf({ url: m.pdf_url!, title: m.title })}
                          className="p-2 text-amber-700 hover:bg-amber-100 rounded-lg transition-colors"
                          title="PDFを開く"
                        >
                          <FileText className="w-4 h-4" />
                        </button>
                      )}
                      {(m.created_by === currentUserId || currentUserRole === 'admin') && (
                        <button
                          onClick={() => setDeleteTarget(m)}
                          className="p-2 text-red-600 hover:bg-red-50 rounded-lg transition-colors"
                          title="削除"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ))}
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

        {/* PDFプレビューモーダル */}
        {previewPdf && (
          <div className="fixed inset-0 z-[100] bg-black/80 flex flex-col" onClick={() => setPreviewPdf(null)}>
            <div className="flex items-center justify-between p-3 sm:p-4 bg-white border-b">
              <h3 className="text-gray-900 font-bold text-sm truncate flex-1 min-w-0">{previewPdf.title}</h3>
              <div className="flex items-center gap-2 flex-shrink-0 ml-2">
                <a
                  href={previewPdf.url}
                  download={`${previewPdf.title}.pdf`}
                  onClick={(e) => e.stopPropagation()}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-amber-100 hover:bg-amber-200 text-amber-800 border border-amber-300 text-xs font-bold rounded-lg transition-colors"
                >
                  <Download className="w-3.5 h-3.5" />
                  ダウンロード
                </a>
                <button
                  onClick={(e) => { e.stopPropagation(); setPreviewPdf(null); }}
                  className="p-2 hover:bg-gray-100 rounded-lg"
                >
                  <X className="w-5 h-5 text-gray-700" />
                </button>
              </div>
            </div>
            <iframe
              src={previewPdf.url}
              title={previewPdf.title}
              className="flex-1 w-full bg-white"
              onClick={(e) => e.stopPropagation()}
            />
          </div>
        )}
      </div>
    );
  }

  // ===== 登録画面 =====
  return (
    <CreateMinuteForm
      organizationName={organizationName}
      organizationId={organizationId}
      apiBase={apiBase}
      onBack={() => setView('list')}
      onCreated={() => { setView('list'); fetchMinutes(); }}
    />
  );
}

// =====================
// 議事録登録フォーム
// =====================
function CreateMinuteForm({ organizationName, organizationId, apiBase, onBack, onCreated }: {
  organizationName: string;
  organizationId: string;
  apiBase: string;
  onBack: () => void;
  onCreated: () => void;
}) {
  const supabase = createClient();
  const now = new Date();
  const isoLocal = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}T${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

  const [meetingDate, setMeetingDate] = useState(isoLocal);
  const [location, setLocation] = useState('');
  const [department, setDepartment] = useState<Department>('全体');
  const [title, setTitle] = useState('');
  const [todayContent, setTodayContent] = useState('');
  const [completedWork, setCompletedWork] = useState('');
  const [inProgressWork, setInProgressWork] = useState('');
  const [nextActions, setNextActions] = useState('');
  const [announcements, setAnnouncements] = useState('');
  const [questionsIdeas, setQuestionsIdeas] = useState('');
  const [freeText, setFreeText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const previewRef = useRef<HTMLDivElement>(null);

  const isValid = meetingDate && location.trim() && department && title.trim() && todayContent.trim();

  const formatDateForPdf = (iso: string) => {
    const d = new Date(iso);
    const wd = ['日', '月', '火', '水', '木', '金', '土'][d.getDay()];
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日（${wd}） ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isValid || submitting) return;
    setSubmitting(true);
    try {
      // 1) PDF を html2canvas + jsPDF で生成
      const [{ default: html2canvas }, { default: jsPDF }] = await Promise.all([
        import('html2canvas'),
        import('jspdf'),
      ]);

      if (!previewRef.current) {
        alert('PDFテンプレートが見つかりません');
        return;
      }

      // テンプレートを表示状態にする (オフスクリーン)
      const originalDisplay = previewRef.current.style.display;
      previewRef.current.style.display = 'block';
      const canvas = await html2canvas(previewRef.current, {
        scale: 2,
        backgroundColor: '#ffffff',
        useCORS: true,
        logging: false,
      });
      previewRef.current.style.display = originalDisplay;

      // A4 サイズ (210mm x 297mm) で PDF 生成
      const pdf = new jsPDF({ unit: 'mm', format: 'a4' });
      const pdfW = pdf.internal.pageSize.getWidth();
      const pdfH = pdf.internal.pageSize.getHeight();
      const imgW = pdfW;
      const imgH = (canvas.height * imgW) / canvas.width;

      let position = 0;
      let remaining = imgH;
      pdf.addImage(canvas.toDataURL('image/jpeg', 0.92), 'JPEG', 0, position, imgW, imgH);
      remaining -= pdfH;

      // 複数ページ対応
      while (remaining > 0) {
        position -= pdfH;
        pdf.addPage();
        pdf.addImage(canvas.toDataURL('image/jpeg', 0.92), 'JPEG', 0, position, imgW, imgH);
        remaining -= pdfH;
      }

      const pdfBlob = pdf.output('blob');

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
      fd.append('pdf', pdfBlob, `${title.trim() || 'minute'}.pdf`);

      const { data: { session } } = await supabase.auth.getSession();
      if (!session) throw new Error('未ログイン');
      const res = await fetch(apiBase, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${session.access_token}` },
        body: fd,
      });
      const r = await res.json();
      if (res.ok && r.success) {
        onCreated();
      } else {
        alert(r.error || '登録に失敗しました');
      }
    } catch (e: any) {
      console.error('[Minutes] create error:', e);
      alert(`登録に失敗しました: ${e?.message || ''}`);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-white flex flex-col" style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}>
      {/* ヘッダー */}
      <div className="flex items-center justify-between px-4 sm:px-6 py-3 sm:py-4 border-b border-gray-200 flex-shrink-0">
        <button
          onClick={onBack}
          className="flex items-center gap-2 text-gray-600 hover:text-gray-900 transition-colors"
        >
          <ArrowLeft className="w-5 h-5" />
          <span className="text-sm">戻る</span>
        </button>
        <h3 className="text-gray-900 font-bold">議事録登録</h3>
        <div className="w-16" />
      </div>

      <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-4 sm:py-6">
        <form onSubmit={handleSubmit} className="space-y-4 max-w-2xl mx-auto">
          {/* 日時 */}
          <Field label="日時" required>
            <input
              type="datetime-local"
              value={meetingDate}
              onChange={(e) => setMeetingDate(e.target.value)}
              className="w-full px-4 py-2 border-2 border-gray-300 rounded-lg focus:border-amber-500 focus:outline-none text-gray-900"
              required
            />
          </Field>

          {/* 場所 */}
          <Field label="場所" required>
            <input
              type="text"
              value={location}
              onChange={(e) => setLocation(e.target.value)}
              className="w-full px-4 py-2 border-2 border-gray-300 rounded-lg focus:border-amber-500 focus:outline-none text-gray-900"
              placeholder="例: 会議室A"
              required
            />
          </Field>

          {/* 部門 */}
          <Field label="部門" required>
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              {DEPARTMENTS.map(d => (
                <button
                  key={d}
                  type="button"
                  onClick={() => setDepartment(d)}
                  className={`px-2 py-2 text-sm font-medium rounded-lg border-2 transition-colors ${
                    department === d
                      ? 'bg-amber-100 text-amber-800 border-amber-500'
                      : 'bg-white text-gray-700 border-gray-300 hover:bg-amber-50 hover:border-amber-300'
                  }`}
                >
                  {d}
                </button>
              ))}
            </div>
          </Field>

          {/* タイトル */}
          <Field label="タイトル" required>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="w-full px-4 py-2 border-2 border-gray-300 rounded-lg focus:border-amber-500 focus:outline-none text-gray-900"
              placeholder="例: 5月度定例会議"
              required
            />
          </Field>

          {/* 今日の内容 */}
          <Field label="今日の内容" required>
            <textarea
              value={todayContent}
              onChange={(e) => setTodayContent(e.target.value)}
              rows={4}
              className="w-full px-4 py-2 border-2 border-gray-300 rounded-lg focus:border-amber-500 focus:outline-none text-gray-900 resize-none"
              placeholder="本日の会議の内容をまとめて記入してください"
              required
            />
          </Field>

          {/* 任意項目 */}
          <Field label="完了した仕事">
            <textarea value={completedWork} onChange={(e) => setCompletedWork(e.target.value)} rows={3}
              className="w-full px-4 py-2 border-2 border-gray-300 rounded-lg focus:border-amber-500 focus:outline-none text-gray-900 resize-none" />
          </Field>
          <Field label="進行中の仕事">
            <textarea value={inProgressWork} onChange={(e) => setInProgressWork(e.target.value)} rows={3}
              className="w-full px-4 py-2 border-2 border-gray-300 rounded-lg focus:border-amber-500 focus:outline-none text-gray-900 resize-none" />
          </Field>
          <Field label="次回やること">
            <textarea value={nextActions} onChange={(e) => setNextActions(e.target.value)} rows={3}
              className="w-full px-4 py-2 border-2 border-gray-300 rounded-lg focus:border-amber-500 focus:outline-none text-gray-900 resize-none" />
          </Field>
          <Field label="周知事項">
            <textarea value={announcements} onChange={(e) => setAnnouncements(e.target.value)} rows={3}
              className="w-full px-4 py-2 border-2 border-gray-300 rounded-lg focus:border-amber-500 focus:outline-none text-gray-900 resize-none" />
          </Field>
          <Field label="質問・アイデア・やりたいこと">
            <textarea value={questionsIdeas} onChange={(e) => setQuestionsIdeas(e.target.value)} rows={3}
              className="w-full px-4 py-2 border-2 border-gray-300 rounded-lg focus:border-amber-500 focus:outline-none text-gray-900 resize-none" />
          </Field>
          <Field label="自由記述">
            <textarea value={freeText} onChange={(e) => setFreeText(e.target.value)} rows={3}
              className="w-full px-4 py-2 border-2 border-gray-300 rounded-lg focus:border-amber-500 focus:outline-none text-gray-900 resize-none" />
          </Field>
        </form>
      </div>

      {/* フッター */}
      <div className="bg-white border-t border-gray-200 px-4 sm:px-6 py-3 sm:py-4 flex gap-3 flex-shrink-0">
        <button
          type="button"
          onClick={onBack}
          disabled={submitting}
          className="flex-1 px-4 py-2 border-2 border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors font-medium disabled:opacity-50"
        >
          キャンセル
        </button>
        <button
          type="button"
          onClick={handleSubmit as any}
          disabled={!isValid || submitting}
          className={`flex-1 px-4 py-2 rounded-lg transition-all font-bold flex items-center justify-center gap-2 ${
            !isValid || submitting
              ? 'bg-gray-200 text-gray-400 cursor-not-allowed'
              : 'bg-amber-500 text-amber-50 hover:bg-amber-600 shadow-md'
          }`}
        >
          {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
          {submitting ? 'PDF生成中...' : '登録'}
        </button>
      </div>

      {/* PDF テンプレート (オフスクリーン) */}
      <div
        ref={previewRef}
        style={{
          position: 'fixed',
          left: '-99999px',
          top: 0,
          width: '794px',  // A4幅 (96dpi)
          padding: '40px 48px',
          background: '#ffffff',
          color: '#1f2937',
          fontFamily: '"Hiragino Sans", "Yu Gothic", "Meiryo", system-ui, sans-serif',
          fontSize: '13px',
          lineHeight: 1.6,
          boxSizing: 'border-box',
          display: 'none',
        }}
      >
        {/* タイトル */}
        <div style={{
          borderBottom: '3px solid #d97706',
          paddingBottom: '12px',
          marginBottom: '16px',
        }}>
          <div style={{ fontSize: '11px', color: '#92400e', fontWeight: 600, marginBottom: '4px', letterSpacing: '0.5px' }}>
            議事録 / {department}
          </div>
          <div style={{ fontSize: '24px', color: '#111827', fontWeight: 700 }}>
            {title || '(無題)'}
          </div>
        </div>

        {/* メタ情報 */}
        <table style={{ width: '100%', borderCollapse: 'collapse', marginBottom: '20px', fontSize: '12px' }}>
          <tbody>
            <tr>
              <td style={{ padding: '6px 8px', background: '#fef3c7', color: '#78350f', fontWeight: 600, width: '90px', borderBottom: '1px solid #fde68a' }}>日時</td>
              <td style={{ padding: '6px 8px', borderBottom: '1px solid #fde68a' }}>{formatDateForPdf(meetingDate)}</td>
            </tr>
            <tr>
              <td style={{ padding: '6px 8px', background: '#fef3c7', color: '#78350f', fontWeight: 600, borderBottom: '1px solid #fde68a' }}>場所</td>
              <td style={{ padding: '6px 8px', borderBottom: '1px solid #fde68a' }}>{location}</td>
            </tr>
            <tr>
              <td style={{ padding: '6px 8px', background: '#fef3c7', color: '#78350f', fontWeight: 600, borderBottom: '1px solid #fde68a' }}>部門</td>
              <td style={{ padding: '6px 8px', borderBottom: '1px solid #fde68a' }}>{department}</td>
            </tr>
            <tr>
              <td style={{ padding: '6px 8px', background: '#fef3c7', color: '#78350f', fontWeight: 600 }}>団体</td>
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
        color: '#92400e',
        borderLeft: '4px solid #d97706',
        paddingLeft: '10px',
        marginBottom: '8px',
      }}>
        {title}
      </div>
      <div style={{
        whiteSpace: 'pre-wrap',
        padding: '8px 12px',
        background: '#fffbeb',
        border: '1px solid #fde68a',
        borderRadius: '4px',
        color: '#1f2937',
        fontSize: '12px',
      }}>
        {content}
      </div>
    </div>
  );
}
