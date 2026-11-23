/**
 * Google Drive 連携 (その他機能)
 * - 管理者: 共有ドライブの「ルートフォルダ ID」を入力して連携設定
 * - 全メンバー: 連携状態の確認 + Drive 内のファイル / フォルダをアプリ内で閲覧
 *
 * 仕組み:
 * - Edge Function (GOOGLE_SERVICE_ACCOUNT_JSON 環境変数) で Drive API を呼ぶ
 * - サービスアカウントの client_email を共有ドライブに「コンテンツ管理者」で
 *   共有しておく必要がある
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  HardDrive,
  ExternalLink,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  Folder,
  FolderOpen,
  Trash2,
  Settings as SettingsIcon,
  Info,
  Copy,
  Check,
  ChevronRight,
  Home,
  RefreshCw,
  Search,
  FileText,
  FileSpreadsheet,
  Image as ImageIcon,
  Film,
  Music,
  FileArchive,
  File as FileIcon,
  Pin,
  PinOff,
  Upload,
  Clock,
  CalendarRange,
  History,
  User as UserIcon,
} from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';

// ピンのリンクは DB に保存された値なので、Google ドキュメント / Drive の URL のときだけ開く
// (以前はクライアントが送った任意の URL を保存できたため)
const isGoogleDriveWebLink = (url?: string | null): url is string =>
  typeof url === 'string' && (url.startsWith('https://docs.google.com/') || url.startsWith('https://drive.google.com/'));

interface GoogleDriveSettingsProps {
  organizationId: string;
  organizationName: string;
  currentUserRole: 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager';
  onBack: () => void;
  // 外部 (例: ホーム画面のピン留め) から特定フォルダを開いた状態でこの画面に
  // 入る場合に指定する。指定されている場合、ロード後にパンくずを
  // ルート → そのフォルダ までセットして表示する。
  initialFolder?: { id: string; name: string } | null;
}

interface DriveSettings {
  organization_id: string;
  root_folder_id: string;
  root_folder_name?: string;
  root_folder_url?: string;
}

interface DriveItem {
  id: string;
  name: string;
  mimeType: string;
  webViewLink?: string;
  iconLink?: string;
  thumbnailLink?: string;
  modifiedTime?: string;
  size?: string;
}

interface BreadcrumbEntry {
  id: string;
  name: string;
}

const FOLDER_MIME = 'application/vnd.google-apps.folder';

// MIME → アイコン
function FileTypeIcon({ mimeType, className = 'w-5 h-5' }: { mimeType: string; className?: string }) {
  if (mimeType === FOLDER_MIME) return <Folder className={`${className} text-blue-500`} />;
  if (mimeType.includes('spreadsheet')) return <FileSpreadsheet className={`${className} text-emerald-600`} />;
  if (mimeType.includes('document') || mimeType === 'application/pdf') return <FileText className={`${className} text-red-500`} />;
  if (mimeType.startsWith('image/')) return <ImageIcon className={`${className} text-purple-500`} />;
  if (mimeType.startsWith('video/')) return <Film className={`${className} text-pink-500`} />;
  if (mimeType.startsWith('audio/')) return <Music className={`${className} text-orange-500`} />;
  if (mimeType.includes('zip') || mimeType.includes('rar') || mimeType.includes('7z') || mimeType.includes('tar')) {
    return <FileArchive className={`${className} text-amber-600`} />;
  }
  return <FileIcon className={`${className} text-gray-500`} />;
}

// バイト数を表示用にフォーマット
function formatSize(size?: string): string {
  if (!size) return '';
  const n = Number(size);
  if (!Number.isFinite(n) || n <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

// 更新日時表示
function formatDate(iso?: string): string {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    const now = new Date();
    const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    if (sameDay) return `今日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
  } catch {
    return '';
  }
}

export function GoogleDriveSettings({
  organizationId,
  organizationName,
  currentUserRole,
  onBack,
  initialFolder,
}: GoogleDriveSettingsProps) {
  const supabase = createClient();
  const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;

  const [loading, setLoading] = useState(true);
  const [settings, setSettings] = useState<DriveSettings | null>(null);
  const [serviceAccountEmail, setServiceAccountEmail] = useState<string | null>(null);
  const [serviceAccountConfigured, setServiceAccountConfigured] = useState(false);
  const [showSettings, setShowSettings] = useState(false);

  // ブラウザ状態
  const [breadcrumb, setBreadcrumb] = useState<BreadcrumbEntry[]>([]);
  const [items, setItems] = useState<DriveItem[]>([]);
  const [browserLoading, setBrowserLoading] = useState(false);
  const [browserError, setBrowserError] = useState<string | null>(null);
  const [searchInput, setSearchInput] = useState('');
  const [searchTerm, setSearchTerm] = useState('');

  // 設定編集
  const [folderInput, setFolderInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // ピン留め
  const [pins, setPins] = useState<DriveItem[]>([]);
  const [pinnedIds, setPinnedIds] = useState<Set<string>>(new Set());

  // 階層移動アニメーション方向: 'forward' (深く入る) / 'back' (戻る) / null (初期表示)
  const [navDirection, setNavDirection] = useState<'forward' | 'back' | null>(null);
  const prevDepthRef = useRef(0);

  // ピンボタンのパルスアニメーション (toggle 後 0.4 秒だけ点灯)
  const [pulsedPinId, setPulsedPinId] = useState<string | null>(null);

  // フォルダごとのアイテムキャッシュ。
  // 内部メモリ (Map) と localStorage の二段構成:
  //   - 同セッション内ナビゲーションは Map で即時応答
  //   - アプリ起動直後でも localStorage から「前回開いたときの中身」を初期表示し、
  //     裏で fresh データを取りに行く (初回ロード体感ゼロ化)
  // 検索結果はキャッシュ対象外。
  const folderCacheRef = useRef<Map<string, DriveItem[]>>(new Map());
  const folderLsKey = (folderId: string) => `kw-drive-cache:${organizationId}:${folderId}`;
  const readLsCache = (folderId: string): DriveItem[] | null => {
    try {
      const raw = localStorage.getItem(folderLsKey(folderId));
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed as DriveItem[];
    } catch { /* ignore */ }
    return null;
  };
  const writeLsCache = (folderId: string, items: DriveItem[]) => {
    try {
      localStorage.setItem(folderLsKey(folderId), JSON.stringify(items));
    } catch { /* ignore (容量超過など) */ }
  };
  const clearLsCache = () => {
    try {
      const prefix = `kw-drive-cache:${organizationId}:`;
      const keys = Object.keys(localStorage).filter(k => k.startsWith(prefix));
      keys.forEach(k => localStorage.removeItem(k));
    } catch { /* ignore */ }
  };

  // 古い stale な fetch がアクティブな表示を上書きしないようにするための
  // ナビゲーショントークン。enterFolder 等で +1 され、loadItems は自分の
  // 開始時のトークンと現在のトークンが一致するときだけ setItems する。
  const navTokenRef = useRef(0);

  // アップロード state
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{ current: number; total: number; name: string } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // 表示モード: 'browse' (通常のフォルダブラウザ) / 'today' / 'recent7' / 'log' (admin)
  type ViewMode = 'browse' | 'today' | 'recent7' | 'log';
  const [viewMode, setViewMode] = useState<ViewMode>('browse');
  const [recentItems, setRecentItems] = useState<DriveItem[]>([]);
  const [recentLoading, setRecentLoading] = useState(false);
  const [recentError, setRecentError] = useState<string | null>(null);

  // アクセスログ (管理者のみ)
  type AccessLogEntry = {
    id: string;
    user_id: string;
    user_name: string;
    drive_file_id: string;
    file_name: string | null;
    mime_type: string | null;
    via: string | null;
    accessed_at: string;
  };
  const [accessLogs, setAccessLogs] = useState<AccessLogEntry[]>([]);
  const [accessLogLoading, setAccessLogLoading] = useState(false);
  const [accessLogError, setAccessLogError] = useState<string | null>(null);

  const loadAccessLogs = async () => {
    if (!isAdmin) return;
    setAccessLogLoading(true);
    setAccessLogError(null);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(
        `${apiBase}/organizations/${organizationId}/drive-access-log?limit=200`,
        { headers: { Authorization: `Bearer ${session.access_token}` } },
      );
      const json = await res.json();
      if (!res.ok) {
        setAccessLogError(json.error || 'アクセスログ取得に失敗しました');
        setAccessLogs([]);
      } else {
        setAccessLogs(json.logs || []);
      }
    } catch (e: any) {
      setAccessLogError(e?.message || 'エラーが発生しました');
      setAccessLogs([]);
    } finally {
      setAccessLogLoading(false);
    }
  };

  useEffect(() => {
    if (viewMode === 'log') loadAccessLogs();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewMode]);

  // ファイル開封ログ記録 (best-effort、失敗しても無視)
  const recordAccess = (item: { id: string; name?: string; mimeType?: string }, via: string) => {
    (async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) return;
        await fetch(
          `${apiBase}/organizations/${organizationId}/drive-access-log`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${session.access_token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              fileId: item.id,
              fileName: item.name || null,
              mimeType: item.mimeType || null,
              via,
            }),
          },
        );
      } catch { /* ignore */ }
    })();
  };

  // ファイル（Googleフォーム含む）を既定のブラウザで開く。
  // - ネイティブアプリ: @capacitor/browser（なければ window.open）で外部ブラウザを起動
  //   （target="_blank" だとアプリ内WebViewで開きフォームが表示できないことがあるため）
  // - Webブラウザ: 新規タブ
  const openInBrowser = async (
    item: { id: string; name?: string; mimeType?: string; webViewLink?: string },
    via: string,
  ) => {
    if (!item.webViewLink) return;
    recordAccess({ id: item.id, name: item.name, mimeType: item.mimeType }, via);
    // Google フォームの編集URL(/edit)は iOS Safari で「フォーム⇄ブラウザ」が
    // ループして開けない不具合があるため、回答ビュー(/viewform)に変換して開く。
    // (ドキュメント/スプレッドシートの /edit は問題ないが、フォームの編集画面のみ
    //  モバイルで特殊な遷移をする。ドライブから共有フォームを開く目的は通常
    //  「回答/閲覧」なので /viewform の方が素直に開ける)
    let url = item.webViewLink;
    if (item.mimeType === 'application/vnd.google-apps.form') {
      url = url.replace(/\/edit(?=$|[?#])/, '/viewform');
    }
    const w = window as any;
    const isNative = !!(w.Capacitor && (
      (typeof w.Capacitor.isNativePlatform === 'function' && w.Capacitor.isNativePlatform()) ||
      w.Capacitor.platform === 'android' || w.Capacitor.platform === 'ios'
    ));
    if (isNative) {
      try {
        const mod = await import('@capacitor/browser').catch(() => null as any);
        if (mod?.Browser?.open) { await mod.Browser.open({ url }); return; }
      } catch { /* フォールバックへ */ }
      window.open(url, '_blank');
      return;
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  // モード切替時に該当モードのデータをロード
  const loadRecent = async (mode: 'today' | 'recent7') => {
    setRecentLoading(true);
    setRecentError(null);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const params = new URLSearchParams();
      if (mode === 'today') {
        params.set('mode', 'today');
      } else {
        params.set('days', '7');
      }
      const res = await fetch(
        `${apiBase}/organizations/${organizationId}/drive-recent?${params.toString()}`,
        { headers: { Authorization: `Bearer ${session.access_token}` } },
      );
      const json = await res.json();
      if (!res.ok) {
        setRecentError(json.error || '取得に失敗しました');
        setRecentItems([]);
      } else {
        setRecentItems(json.files || []);
      }
    } catch (e: any) {
      setRecentError(e?.message || 'エラーが発生しました');
      setRecentItems([]);
    } finally {
      setRecentLoading(false);
    }
  };

  // モードが today/recent7 になったら fetch
  useEffect(() => {
    if (viewMode === 'today' || viewMode === 'recent7') {
      loadRecent(viewMode);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewMode]);

  const isAdmin = currentUserRole === 'admin';
  const currentFolderId = breadcrumb.length > 0 ? breadcrumb[breadcrumb.length - 1].id : null;

  // breadcrumb の変化方向を追跡してアニメーションクラスを切替
  useEffect(() => {
    const curr = breadcrumb.length;
    const prev = prevDepthRef.current;
    if (curr === 0) {
      setNavDirection(null);
    } else if (curr > prev) {
      setNavDirection(prev === 0 ? null : 'forward'); // 初期表示時は無し
    } else if (curr < prev) {
      setNavDirection('back');
    }
    prevDepthRef.current = curr;
  }, [breadcrumb.length]);
  // 戻るボタンの動作:
  //   - 設定パネル展開中 → パネルを閉じる
  //   - サブフォルダ表示中 → 1 階層上のフォルダへ
  //   - ルート表示中 (breadcrumb.length <= 1) → 親 (その他メニュー) に戻る
  const isAtRoot = breadcrumb.length <= 1;
  const handleBack = () => {
    if (showSettings) {
      setShowSettings(false);
      return;
    }
    if (!isAtRoot) {
      const next = breadcrumb.slice(0, -1);
      const targetId = next.length > 0 ? next[next.length - 1].id : null;
      if (targetId) applyFolderSync(targetId);
      setBreadcrumb(next);
      setSearchInput('');
      setSearchTerm('');
    } else {
      onBack();
    }
  };

  // ハードウェアバックボタン (Android / ブラウザ戻る) で 1 階層ずつ戻る。
  //   useBackButtonClose は isOpen のフリップでしか再走しないので、
  //   フォルダ階層が変化するたびマーカーを再プッシュできない。
  //   そのため breadcrumb.length が変わるたびに自前で history.pushState する。
  useEffect(() => {
    if (isAtRoot) return; // ルート時は親(Dashboard)の戻る制御に任せる
    try {
      window.history.pushState(
        { ...(window.history.state || {}), driveDepth: breadcrumb.length },
        '',
        window.location.href,
      );
    } catch { /* ignore */ }
    const handler = () => {
      // 戻る押下 → 1 階層上へ
      // applyFolderSync を同じハンドラ内で呼んで items を即座に切り替え、
      // 「戻った後に前の階層の中身が一瞬残る」現象を防ぐ。
      const next = breadcrumb.length > 1 ? breadcrumb.slice(0, -1) : breadcrumb;
      const targetId = next.length > 0 ? next[next.length - 1].id : null;
      if (targetId) applyFolderSync(targetId);
      setBreadcrumb(next);
      setSearchInput('');
      setSearchTerm('');
    };
    window.addEventListener('popstate', handler);
    return () => window.removeEventListener('popstate', handler);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [breadcrumb.length, isAtRoot]);

  // 設定読み込み
  const loadSettings = async () => {
    setLoading(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const headers = { Authorization: `Bearer ${session.access_token}` };
      const res = await fetch(`${apiBase}/organizations/${organizationId}/drive-settings`, { headers });
      const json = await res.json();
      if (res.ok) {
        setSettings(json.settings || null);
        setServiceAccountEmail(json.serviceAccountEmail || null);
        setServiceAccountConfigured(!!json.serviceAccountConfigured);
        if (json.settings?.root_folder_id) {
          setFolderInput(json.settings.root_folder_id);
          const rootCrumb = {
            id: json.settings.root_folder_id,
            name: json.settings.root_folder_name || 'ルート',
          };
          const targetId = initialFolder && initialFolder.id !== rootCrumb.id
            ? initialFolder.id
            : rootCrumb.id;
          // 起動直後でも localStorage キャッシュがあれば即時表示
          // (applyFolderSync が memory + LS の順でルックアップ)
          applyFolderSync(targetId);
          if (initialFolder && initialFolder.id !== rootCrumb.id) {
            setBreadcrumb([rootCrumb, { id: initialFolder.id, name: initialFolder.name }]);
          } else {
            setBreadcrumb([rootCrumb]);
          }
        }
      }
    } catch (e) {
      console.error('[Drive] load settings error:', e);
    } finally {
      setLoading(false);
    }
  };

  // ブラウザ: フォルダ内のアイテム一覧 (キャッシュ優先 + 裏側で fresh 更新)
  // navTokenRef で stale 判定: フェッチ開始時のトークンと現在のトークンが
  // 一致しない場合は別フォルダにナビゲーション済みなので setState 全て破棄。
  const loadItems = async (folderId: string, search: string = '') => {
    const myToken = navTokenRef.current;
    const stillMine = () => myToken === navTokenRef.current;

    const useCache = !search;
    const memCached = useCache ? folderCacheRef.current.get(folderId) : null;
    const lsCached = useCache && !memCached ? readLsCache(folderId) : null;

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const params = new URLSearchParams({ folderId });
      if (search) params.set('search', search);
      const res = await fetch(
        `${apiBase}/organizations/${organizationId}/drive-list?${params.toString()}`,
        { headers: { Authorization: `Bearer ${session.access_token}` } },
      );
      // ★stale 防御: 自分のフェッチ中にユーザーが別フォルダに飛んでいたら破棄
      if (!stillMine()) return;
      const json = await res.json();
      if (!stillMine()) return;
      if (!res.ok) {
        if (!memCached && !lsCached) {
          setBrowserError(json.error || 'ファイル一覧の取得に失敗しました');
          setItems([]);
        }
      } else {
        const files = (json.files || []) as DriveItem[];
        setItems(files);
        if (useCache) {
          folderCacheRef.current.set(folderId, files);
          writeLsCache(folderId, files);
        }
      }
    } catch (e: any) {
      if (!stillMine()) return;
      if (!memCached && !lsCached) {
        setBrowserError(e?.message || 'エラーが発生しました');
        setItems([]);
      }
    } finally {
      if (stillMine()) setBrowserLoading(false);
    }
  };

  // ピン一覧を読み込む
  const loadPins = async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(`${apiBase}/organizations/${organizationId}/drive-pins`, {
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      const json = await res.json();
      if (res.ok) {
        const pinList: DriveItem[] = (json.pins || []).map((p: any) => ({
          id: p.drive_file_id,
          name: p.name || '',
          mimeType: p.mime_type || '',
          webViewLink: p.web_view_link || undefined,
          iconLink: p.icon_link || undefined,
        }));
        setPins(pinList);
        setPinnedIds(new Set(pinList.map(p => p.id)));
      }
    } catch (e) {
      console.warn('[Drive] load pins error:', e);
    }
  };

  // ファイルアップロード (Edge Function プロキシ経由)
  // 1 ファイルあたりおよそ 25MB が現実的な上限 (Edge Function のリクエスト
  // ボディサイズ制限のため)。それを超える場合はクライアント側でガードする。
  const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
  const handleUploadFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    if (!currentFolderId) return;
    if (uploading) return;

    setUploading(true);
    setBrowserError(null);

    let succeeded = 0;
    const failed: string[] = [];
    const fileArr = Array.from(files);

    for (let i = 0; i < fileArr.length; i++) {
      const file = fileArr[i];
      setUploadProgress({ current: i + 1, total: fileArr.length, name: file.name });

      // サイズ上限チェック (Edge Function 経由のため)
      if (file.size > MAX_UPLOAD_BYTES) {
        failed.push(`${file.name}: ファイルサイズが上限 (${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)}MB) を超えています`);
        continue;
      }

      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) throw new Error('未ログイン');

        const formData = new FormData();
        formData.append('file', file);
        formData.append('parentFolderId', currentFolderId);

        const res = await fetch(
          `${apiBase}/organizations/${organizationId}/drive-upload`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${session.access_token}` },
            body: formData,
          },
        );
        const json = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(json.error || `アップロード失敗 (${res.status})`);
        succeeded++;
      } catch (e: any) {
        console.error('[Drive] upload error:', file.name, e);
        failed.push(`${file.name}: ${e?.message || 'unknown'}`);
      }
    }

    setUploading(false);
    setUploadProgress(null);
    if (fileInputRef.current) fileInputRef.current.value = '';

    // 成功した分だけでも一覧を更新
    if (succeeded > 0 && currentFolderId) {
      folderCacheRef.current.delete(currentFolderId);
      loadItems(currentFolderId, searchTerm);
    }
    if (failed.length > 0) {
      setBrowserError(
        `${failed.length} 件のアップロードに失敗しました${succeeded > 0 ? ` (${succeeded} 件は成功)` : ''}\n${failed.join('\n')}`,
      );
    }
  };

  // ピン追加 / 解除
  const togglePin = async (item: DriveItem) => {
    const isPinned = pinnedIds.has(item.id);
    // タップ時のフィードバック (即時にパルス開始 → 短時間で解除)
    setPulsedPinId(item.id);
    window.setTimeout(() => {
      setPulsedPinId((prev) => (prev === item.id ? null : prev));
    }, 360);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      if (isPinned) {
        await fetch(
          `${apiBase}/organizations/${organizationId}/drive-pins/${encodeURIComponent(item.id)}`,
          { method: 'DELETE', headers: { Authorization: `Bearer ${session.access_token}` } },
        );
        setPinnedIds(prev => {
          const n = new Set(prev);
          n.delete(item.id);
          return n;
        });
        setPins(prev => prev.filter(p => p.id !== item.id));
      } else {
        const res = await fetch(`${apiBase}/organizations/${organizationId}/drive-pins`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            fileId: item.id,
            name: item.name,
            mimeType: item.mimeType,
            webViewLink: item.webViewLink,
            iconLink: item.iconLink,
          }),
        });
        if (res.ok) {
          setPinnedIds(prev => new Set(prev).add(item.id));
          setPins(prev => [item, ...prev]);
        }
      }
    } catch (e) {
      console.error('[Drive] toggle pin error:', e);
    }
  };

  useEffect(() => {
    loadSettings();
    loadPins();
    const onRefresh = () => {
      // 更新ボタンが押された時だけはキャッシュを破棄して必ずネットワーク取得
      folderCacheRef.current.clear();
      clearLsCache();
      loadSettings();
      loadPins();
      if (currentFolderId) loadItems(currentFolderId, searchTerm);
    };
    window.addEventListener('appRefresh', onRefresh);
    return () => window.removeEventListener('appRefresh', onRefresh);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [organizationId]);

  // breadcrumb / searchTerm 変化時にアイテム再取得
  useEffect(() => {
    if (currentFolderId) {
      loadItems(currentFolderId, searchTerm);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentFolderId, searchTerm]);

  // 遷移先フォルダのキャッシュを同期的に items に反映するヘルパー。
  // breadcrumb を変える同じハンドラ内で呼ぶことで前フォルダの一瞬残りを防ぐ。
  // メモリ → localStorage の順で見て、どちらにも無ければ空 + ローダー表示。
  // navTokenRef を進めて、過去の fetch レスポンスが setItems で上書きしないようにする。
  const applyFolderSync = (folderId: string) => {
    navTokenRef.current += 1;
    const memCached = folderCacheRef.current.get(folderId);
    if (memCached) {
      setItems(memCached);
      setBrowserLoading(false);
    } else {
      const lsCached = readLsCache(folderId);
      if (lsCached) {
        // メモリにも昇格させて以後の遷移を高速化
        folderCacheRef.current.set(folderId, lsCached);
        setItems(lsCached);
        setBrowserLoading(false);
      } else {
        setItems([]);
        setBrowserLoading(true);
      }
    }
    setBrowserError(null);
  };

  // フォルダクリック → 階層を1つ深く
  const enterFolder = (item: DriveItem) => {
    applyFolderSync(item.id);
    setBreadcrumb((prev) => [...prev, { id: item.id, name: item.name }]);
    setSearchInput('');
    setSearchTerm('');
  };

  // パンくずクリック → 指定階層に戻る
  const navigateTo = (index: number) => {
    const next = breadcrumb.slice(0, index + 1);
    const targetId = next.length > 0 ? next[next.length - 1].id : null;
    if (targetId) applyFolderSync(targetId);
    setBreadcrumb(next);
    setSearchInput('');
    setSearchTerm('');
  };

  // 設定保存
  const handleSaveSettings = async () => {
    setError(null);
    setSuccessMsg(null);
    const id = extractFolderId(folderInput);
    if (!id) {
      setError('フォルダ ID または Drive の URL を入力してください');
      return;
    }
    setSaving(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(`${apiBase}/organizations/${organizationId}/drive-settings`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${session.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ rootFolderId: id }),
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json.error || '設定の保存に失敗しました');
      } else {
        setSettings(json.settings);
        setSuccessMsg('Drive 連携を保存しました');
        setTimeout(() => setSuccessMsg(null), 3000);
        // ブラウザのルートも更新
        setBreadcrumb([{ id: json.settings.root_folder_id, name: json.settings.root_folder_name || 'ルート' }]);
        setShowSettings(false);
      }
    } catch (e: any) {
      setError(e?.message || 'エラーが発生しました');
    } finally {
      setSaving(false);
    }
  };

  const handleDisconnect = async () => {
    if (!confirm('Drive 連携を解除します。Drive 上のフォルダ自体は削除されません。よろしいですか？')) return;
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      await fetch(`${apiBase}/organizations/${organizationId}/drive-settings`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      setSettings(null);
      setFolderInput('');
      setBreadcrumb([]);
      setItems([]);
      setSuccessMsg('Drive 連携を解除しました');
      setTimeout(() => setSuccessMsg(null), 3000);
    } catch (e: any) {
      setError(e?.message || 'エラーが発生しました');
    }
  };

  const copyServiceAccountEmail = async () => {
    if (!serviceAccountEmail) return;
    try {
      await navigator.clipboard.writeText(serviceAccountEmail);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* ignore */ }
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setSearchTerm(searchInput.trim());
  };

  // フォルダとファイルを分離 (一応 API も folder,name で並ぶがフロント側でも保証)
  const sortedItems = useMemo(() => {
    const folders = items.filter(it => it.mimeType === FOLDER_MIME);
    const files = items.filter(it => it.mimeType !== FOLDER_MIME);
    return [...folders, ...files];
  }, [items]);

  return (
    <div className="max-w-4xl mx-auto space-y-4 animate-view-enter">
      {/* ヘッダー */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <button
          onClick={handleBack}
          className={`flex items-center gap-2 text-gray-600 hover:text-gray-900 mb-4 transition-colors text-sm${isAtRoot ? ' kw-pc-hide' : ''}`}
        >
          <ArrowLeft className="w-4 h-4" />
          {isAtRoot ? 'ホームに戻る' : '上の階層に戻る'}
        </button>
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 bg-blue-50 rounded-lg flex items-center justify-center border border-blue-200 flex-shrink-0">
              <HardDrive className="w-5 h-5 text-blue-500" />
            </div>
            <div className="min-w-0">
              <h2 className="text-gray-900 font-bold text-lg">Google Drive</h2>
              <p className="text-gray-500 text-xs truncate">{organizationName}</p>
            </div>
          </div>
          {settings && (
            <div className="flex items-center gap-2">
              {/* アップロードボタン: 現在のフォルダにファイル投入 */}
              <button
                onClick={() => fileInputRef.current?.click()}
                disabled={!currentFolderId || uploading}
                className="inline-flex items-center gap-1.5 px-3 py-2 bg-blue-50 hover:bg-blue-100 text-blue-700 border-2 border-blue-200 rounded-lg text-sm font-bold disabled:opacity-50"
                title="現在のフォルダにアップロード"
              >
                {uploading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Upload className="w-4 h-4" />}
                <span className="hidden sm:inline">{uploading ? 'アップロード中' : 'アップロード'}</span>
              </button>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => handleUploadFiles(e.target.files)}
              />
              <button
                onClick={() => {
                  if (!currentFolderId) return;
                  // 手動リフレッシュ → 該当フォルダのメモリ + LS キャッシュ両方破棄
                  folderCacheRef.current.delete(currentFolderId);
                  try { localStorage.removeItem(folderLsKey(currentFolderId)); } catch { /* ignore */ }
                  loadItems(currentFolderId, searchTerm);
                }}
                disabled={!currentFolderId || browserLoading}
                className="p-2 text-gray-600 hover:bg-gray-100 rounded-lg disabled:opacity-50"
                title="再読み込み"
              >
                <RefreshCw className={`w-4 h-4 ${browserLoading ? 'animate-spin' : ''}`} />
              </button>
              {isAdmin && (
                <button
                  onClick={() => setShowSettings(v => !v)}
                  className="p-2 text-gray-600 hover:bg-gray-100 rounded-lg"
                  title="連携設定"
                >
                  <SettingsIcon className="w-4 h-4" />
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {loading ? (
        <div className="bg-white rounded-2xl shadow-lg p-12 flex items-center justify-center">
          <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
        </div>
      ) : (
        <>
          {/* サービスアカウント未設定 */}
          {!serviceAccountConfigured && (
            <div className="bg-amber-50 border-2 border-amber-200 rounded-2xl p-4 sm:p-5">
              <div className="flex items-start gap-3">
                <AlertTriangle className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
                <div className="flex-1 text-sm">
                  <p className="font-bold text-amber-900 mb-1">サービスアカウント未設定</p>
                  <p className="text-amber-800 mb-2">
                    Edge Function の Secret に <code className="px-1 py-0.5 mx-1 bg-amber-100 rounded text-xs">GOOGLE_SERVICE_ACCOUNT_JSON</code> を設定してください。
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* 連携未設定 or 設定編集モード */}
          {(!settings || showSettings) && (
            <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
              <div className="flex items-center gap-2 mb-3">
                <SettingsIcon className="w-4 h-4 text-blue-500" />
                <h3 className="font-bold text-gray-900">{settings ? '連携設定' : 'Drive 連携を設定'}</h3>
              </div>

              {settings && (
                <div className="bg-blue-50 border border-blue-200 rounded-lg p-3 mb-3">
                  <div className="flex items-center gap-2 mb-1">
                    <CheckCircle2 className="w-4 h-4 text-blue-600" />
                    <span className="text-sm font-bold text-blue-900">連携中</span>
                  </div>
                  <p className="text-sm text-blue-800 truncate">
                    {settings.root_folder_name || '(名称取得失敗)'}
                  </p>
                  <p className="text-[10px] text-blue-700 break-all mt-0.5">ID: {settings.root_folder_id}</p>
                </div>
              )}

              {isAdmin ? (
                <>
                  <label className="block text-sm font-medium text-gray-700 mb-2">
                    ルートフォルダ ID または URL
                  </label>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <input
                      type="text"
                      value={folderInput}
                      onChange={(e) => setFolderInput(e.target.value)}
                      placeholder="https://drive.google.com/drive/folders/1AbCd... または ID 単体"
                      style={{ fontSize: '16px' }}
                      className="flex-1 px-3 py-2 border-2 border-gray-300 rounded-lg focus:border-blue-500 focus:outline-none text-sm"
                    />
                    <button
                      onClick={handleSaveSettings}
                      disabled={saving || !folderInput.trim()}
                      className="px-4 py-2 bg-blue-50 hover:bg-blue-100 text-blue-700 border-2 border-blue-300 rounded-lg font-bold text-sm disabled:opacity-50 flex items-center justify-center gap-1.5"
                    >
                      {saving && <Loader2 className="w-4 h-4 animate-spin" />}
                      {settings ? '更新' : '連携する'}
                    </button>
                  </div>
                  {error && (
                    <pre className="mt-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded p-2 whitespace-pre-wrap break-words">
                      {error}
                    </pre>
                  )}
                  {successMsg && (
                    <p className="mt-2 text-sm text-green-600">{successMsg}</p>
                  )}

                  {/* SA email 案内 */}
                  {serviceAccountEmail && (
                    <div className="mt-4 p-3 bg-gray-50 border border-gray-200 rounded-lg">
                      <div className="flex items-start gap-2">
                        <Info className="w-4 h-4 text-gray-500 flex-shrink-0 mt-0.5" />
                        <div className="text-xs text-gray-700 flex-1 min-w-0">
                          <p className="font-bold mb-1">サービスアカウントの共有先 email</p>
                          <p className="mb-2">
                            共有ドライブで対象フォルダを下記のメールアドレスに「コンテンツ管理者」で共有してください:
                          </p>
                          <div className="flex items-center gap-2">
                            <code className="flex-1 min-w-0 px-2 py-1 bg-white border border-gray-200 rounded text-xs break-all">
                              {serviceAccountEmail}
                            </code>
                            <button
                              type="button"
                              onClick={copyServiceAccountEmail}
                              className="flex-shrink-0 p-1.5 text-gray-600 hover:bg-gray-100 rounded"
                              title="コピー"
                            >
                              {copied ? <Check className="w-4 h-4 text-green-600" /> : <Copy className="w-4 h-4" />}
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  )}

                  {settings && (
                    <div className="mt-4 pt-3 border-t border-gray-100 flex items-center gap-3">
                      <button
                        onClick={handleDisconnect}
                        className="text-sm text-red-600 hover:text-red-800 inline-flex items-center gap-1"
                      >
                        <Trash2 className="w-4 h-4" />
                        連携を解除
                      </button>
                      <button
                        onClick={() => setShowSettings(false)}
                        className="text-sm text-gray-500 hover:text-gray-700"
                      >
                        閉じる
                      </button>
                    </div>
                  )}
                </>
              ) : (
                <p className="text-sm text-gray-500">
                  連携の設定は団体の管理者のみが行えます。
                </p>
              )}
            </div>
          )}

          {/* ===== ピン留めセクション ===== */}
          {settings && !showSettings && pins.length > 0 && (
            <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
              <div className="flex items-center gap-2 mb-3">
                <Pin className="w-4 h-4 text-amber-500 fill-current" />
                <h3 className="font-bold text-gray-900">ピン留め</h3>
                <span className="text-xs text-gray-500">{pins.length}件</span>
              </div>
              <ul className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {pins.map((p) => {
                  const isFolder = p.mimeType === FOLDER_MIME;
                  return (
                    <li
                      key={p.id}
                      className="flex items-center gap-2 px-3 py-2 bg-amber-50/50 border border-amber-200 rounded-lg cursor-pointer hover:bg-amber-100/60 transition-colors animate-pin-appear"
                      onClick={() => {
                        if (isFolder) {
                          // ピン経由でフォルダに入る (パンくずを差し替え)
                          applyFolderSync(p.id);
                          setBreadcrumb([
                            { id: settings.root_folder_id, name: settings.root_folder_name || 'ルート' },
                            { id: p.id, name: p.name },
                          ]);
                          setSearchInput('');
                          setSearchTerm('');
                        } else if (isGoogleDriveWebLink(p.webViewLink)) {
                          // ファイル(フォーム含む) → 既定のブラウザで開く
                          openInBrowser(p, 'pin');
                        }
                      }}
                    >
                      <div className="w-7 h-7 flex items-center justify-center flex-shrink-0 bg-white rounded">
                        {isFolder ? <FolderOpen className="w-4 h-4 text-blue-500" /> : <FileTypeIcon mimeType={p.mimeType} className="w-4 h-4" />}
                      </div>
                      <span className="flex-1 min-w-0 text-sm text-gray-900 truncate">{p.name}</span>
                      <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); togglePin(p); }}
                        title="ピンを外す"
                        className="flex-shrink-0 p-1 text-amber-600 hover:bg-amber-100 rounded"
                      >
                        <PinOff className="w-3.5 h-3.5" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {/* アップロード進捗バナー */}
          {uploading && uploadProgress && (
            <div className="bg-blue-50 border-2 border-blue-200 rounded-2xl p-3 sm:p-4 flex items-center gap-3">
              <Loader2 className="w-5 h-5 text-blue-600 animate-spin flex-shrink-0" />
              <div className="flex-1 min-w-0">
                <p className="text-sm font-bold text-blue-900">
                  アップロード中 ({uploadProgress.current} / {uploadProgress.total})
                </p>
                <p className="text-xs text-blue-700 truncate">{uploadProgress.name}</p>
              </div>
            </div>
          )}

          {/* 表示モード切替タブ */}
          {settings && !showSettings && (
            <div className="bg-white rounded-xl shadow-sm p-1.5 flex items-center gap-1 overflow-x-auto">
              {([
                { id: 'browse' as ViewMode, label: 'ファイル', icon: FolderOpen, adminOnly: false },
                { id: 'today' as ViewMode, label: '本日更新', icon: Clock, adminOnly: false },
                { id: 'recent7' as ViewMode, label: '直近7日', icon: CalendarRange, adminOnly: false },
                { id: 'log' as ViewMode, label: 'アクセス履歴', icon: History, adminOnly: true },
              ]).filter(t => !t.adminOnly || isAdmin).map(t => {
                const Active = viewMode === t.id;
                const Icon = t.icon;
                return (
                  <button
                    key={t.id}
                    onClick={() => setViewMode(t.id)}
                    className={`flex-shrink-0 inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm font-bold transition-colors ${
                      Active
                        ? 'bg-blue-50 text-blue-700 border-2 border-blue-300'
                        : 'text-gray-600 hover:bg-gray-50 border-2 border-transparent'
                    }`}
                  >
                    <Icon className="w-4 h-4" />
                    <span>{t.label}</span>
                  </button>
                );
              })}
            </div>
          )}

          {/* ===== 「本日 / 直近7日」モード: 最近更新ファイル一覧 ===== */}
          {settings && !showSettings && (viewMode === 'today' || viewMode === 'recent7') && (
            <div className="bg-white rounded-2xl shadow-lg overflow-hidden">
              <div className="px-4 sm:px-6 py-3 border-b border-gray-100 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  {viewMode === 'today' ? <Clock className="w-4 h-4 text-blue-500" /> : <CalendarRange className="w-4 h-4 text-blue-500" />}
                  <h3 className="font-bold text-gray-900">
                    {viewMode === 'today' ? '本日更新されたファイル' : '直近7日に更新されたファイル'}
                  </h3>
                  {!recentLoading && (
                    <span className="text-xs text-gray-500">{recentItems.length}件</span>
                  )}
                </div>
                <button
                  onClick={() => loadRecent(viewMode)}
                  disabled={recentLoading}
                  className="p-2 text-gray-600 hover:bg-gray-100 rounded-lg disabled:opacity-50"
                  title="再読み込み"
                >
                  <RefreshCw className={`w-4 h-4 ${recentLoading ? 'animate-spin' : ''}`} />
                </button>
              </div>
              {recentLoading ? (
                <div className="py-12 flex items-center justify-center">
                  <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
                </div>
              ) : recentError ? (
                <div className="p-6 bg-red-50 border-y border-red-200">
                  <pre className="text-sm text-red-700 whitespace-pre-wrap break-words">{recentError}</pre>
                </div>
              ) : recentItems.length === 0 ? (
                <div className="py-12 text-center text-sm text-gray-500">
                  {viewMode === 'today' ? '本日更新されたファイルはありません' : '直近7日に更新されたファイルはありません'}
                </div>
              ) : (
                <ul className="divide-y divide-gray-100">
                  {recentItems.map((item) => {
                    const isFolder = item.mimeType === FOLDER_MIME;
                    return (
                      <li
                        key={item.id}
                        className="flex items-center gap-3 px-4 sm:px-6 py-3 hover:bg-gray-50 transition-colors"
                      >
                        <div className="w-9 h-9 flex items-center justify-center flex-shrink-0 bg-gray-50 rounded-lg">
                          {isFolder ? (
                            <FolderOpen className="w-5 h-5 text-blue-500" />
                          ) : (
                            <FileTypeIcon mimeType={item.mimeType} />
                          )}
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-medium text-gray-900 truncate">{item.name}</p>
                          <p className="text-xs text-gray-500">
                            {formatDate(item.modifiedTime)}
                            {item.size && !isFolder && (
                              <span className="ml-2">{formatSize(item.size)}</span>
                            )}
                          </p>
                        </div>
                        {item.webViewLink && (
                          <button
                            type="button"
                            onClick={() => openInBrowser(item, 'recent')}
                            className="flex-shrink-0 inline-flex items-center gap-1 px-3 py-1.5 bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 rounded-lg text-xs font-bold"
                          >
                            <ExternalLink className="w-3.5 h-3.5" />
                            開く
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}

          {/* ===== アクセス履歴 (管理者のみ) ===== */}
          {settings && !showSettings && viewMode === 'log' && isAdmin && (
            <div className="bg-white rounded-2xl shadow-lg overflow-hidden">
              <div className="px-4 sm:px-6 py-3 border-b border-gray-100 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <History className="w-4 h-4 text-blue-500" />
                  <h3 className="font-bold text-gray-900">アクセス履歴</h3>
                  {!accessLogLoading && (
                    <span className="text-xs text-gray-500">{accessLogs.length}件</span>
                  )}
                </div>
                <button
                  onClick={loadAccessLogs}
                  disabled={accessLogLoading}
                  className="p-2 text-gray-600 hover:bg-gray-100 rounded-lg disabled:opacity-50"
                  title="再読み込み"
                >
                  <RefreshCw className={`w-4 h-4 ${accessLogLoading ? 'animate-spin' : ''}`} />
                </button>
              </div>
              <p className="px-4 sm:px-6 py-2 text-xs text-gray-500 bg-gray-50 border-b border-gray-100">
                KENDAI 経由で Drive ファイルを開いた履歴です（管理者のみ閲覧可能、最新200件）
              </p>
              {accessLogLoading ? (
                <div className="py-12 flex items-center justify-center">
                  <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
                </div>
              ) : accessLogError ? (
                <div className="p-6 bg-red-50 border-y border-red-200">
                  <pre className="text-sm text-red-700 whitespace-pre-wrap break-words">{accessLogError}</pre>
                </div>
              ) : accessLogs.length === 0 ? (
                <div className="py-12 text-center text-sm text-gray-500">
                  まだアクセス履歴がありません
                </div>
              ) : (
                <ul className="divide-y divide-gray-100">
                  {accessLogs.map((log) => (
                    <li key={log.id} className="px-4 sm:px-6 py-3 flex items-center gap-3 hover:bg-gray-50">
                      <div className="w-9 h-9 flex items-center justify-center flex-shrink-0 bg-blue-50 rounded-full">
                        <UserIcon className="w-4 h-4 text-blue-600" />
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-sm text-gray-900">
                          <span className="font-bold">{log.user_name}</span>
                          <span className="text-gray-500"> が </span>
                          <span className="font-medium">{log.file_name || '(名称不明)'}</span>
                          <span className="text-gray-500"> を開きました</span>
                        </p>
                        <p className="text-xs text-gray-500 mt-0.5">
                          {new Date(log.accessed_at).toLocaleString('ja-JP', {
                            year: 'numeric', month: '2-digit', day: '2-digit',
                            hour: '2-digit', minute: '2-digit',
                          })}
                          {log.via && (
                            <span className="ml-2 px-1.5 py-0.5 bg-gray-100 text-gray-600 rounded text-[10px]">
                              {log.via === 'browser' ? '一覧' : log.via === 'recent' ? '最近の更新' : log.via === 'pin' ? 'ピン' : log.via === 'pin-home' ? 'ホームピン' : log.via}
                            </span>
                          )}
                        </p>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {/* ===== ブラウザ本体 ===== */}
          {settings && !showSettings && viewMode === 'browse' && (
            <div className="bg-white rounded-2xl shadow-lg overflow-hidden">
              {/* パンくず + 検索 */}
              <div className="px-4 sm:px-6 py-3 border-b border-gray-100 space-y-2">
                <div className="flex items-center gap-1 overflow-x-auto text-sm">
                  <button
                    onClick={() => navigateTo(0)}
                    className="flex-shrink-0 inline-flex items-center gap-1 text-blue-600 hover:text-blue-800"
                    title="ルートに戻る"
                  >
                    <Home className="w-3.5 h-3.5" />
                    <span className="font-medium">{breadcrumb[0]?.name || 'ルート'}</span>
                  </button>
                  {breadcrumb.slice(1).map((b, i) => (
                    <span key={`${b.id}-${i}`} className="flex items-center gap-1 flex-shrink-0">
                      <ChevronRight className="w-3.5 h-3.5 text-gray-400" />
                      <button
                        onClick={() => navigateTo(i + 1)}
                        className="text-blue-600 hover:text-blue-800 truncate max-w-[180px]"
                        title={b.name}
                      >
                        {b.name}
                      </button>
                    </span>
                  ))}
                </div>

                <form onSubmit={handleSearchSubmit} className="flex items-center gap-2">
                  <div className="relative flex-1">
                    {/* iOS 自動ズーム対策で fontSize:16px を強制しているため、
                        標準より文字が大きい。アイコンとの間隔を確保するため
                        pl-10 (40px) に。type=text にして type=search の
                        ブラウザデフォルト UI による余分な詰まりも回避。 */}
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" />
                    <input
                      type="text"
                      value={searchInput}
                      onChange={(e) => setSearchInput(e.target.value)}
                      placeholder="このフォルダ内を検索"
                      style={{ fontSize: '16px' }}
                      className="w-full pl-10 pr-3 py-2 border border-gray-300 rounded-lg focus:border-blue-500 focus:outline-none"
                    />
                  </div>
                  {searchTerm && (
                    <button
                      type="button"
                      onClick={() => { setSearchInput(''); setSearchTerm(''); }}
                      className="text-xs text-gray-500 hover:text-gray-700 px-2 flex-shrink-0"
                    >
                      クリア
                    </button>
                  )}
                </form>
              </div>

              {/* リスト
                  key=currentFolderId で階層移動のたびに再マウント、
                  navDirection に応じて forward / back のアニメーションを再生 */}
              <div
                key={currentFolderId || 'root'}
                className={
                  navDirection === 'forward' ? 'animate-drive-forward'
                  : navDirection === 'back' ? 'animate-drive-back'
                  : ''
                }
              >
              {browserLoading ? (
                <div className="py-12 flex items-center justify-center">
                  <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
                </div>
              ) : browserError ? (
                <div className="p-6 bg-red-50 border-y border-red-200">
                  <pre className="text-sm text-red-700 whitespace-pre-wrap break-words">{browserError}</pre>
                </div>
              ) : sortedItems.length === 0 ? (
                <div className="py-12 text-center text-sm text-gray-500">
                  {searchTerm ? '検索条件に一致するファイルが見つかりません' : 'このフォルダは空です'}
                </div>
              ) : (
                <ul className="divide-y divide-gray-100">
                  {sortedItems.map((item) => {
                    const isFolder = item.mimeType === FOLDER_MIME;
                    const isPinned = pinnedIds.has(item.id);
                    return (
                      <li
                        key={item.id}
                        className={`flex items-center gap-3 px-4 sm:px-6 py-3 transition-colors ${
                          isFolder
                            ? 'cursor-pointer hover:bg-blue-50/40 active:bg-blue-50'
                            : item.webViewLink ? 'cursor-pointer hover:bg-gray-50 active:bg-gray-100' : 'hover:bg-gray-50'
                        }`}
                        onClick={() => isFolder ? enterFolder(item) : (item.webViewLink && openInBrowser(item, 'browser'))}
                      >
                        <div className="w-9 h-9 flex items-center justify-center flex-shrink-0 bg-gray-50 rounded-lg">
                          {isFolder ? (
                            <FolderOpen className="w-5 h-5 text-blue-500" />
                          ) : (
                            <FileTypeIcon mimeType={item.mimeType} />
                          )}
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-medium text-gray-900 truncate">{item.name}</p>
                          <p className="text-xs text-gray-500">
                            {formatDate(item.modifiedTime)}
                            {item.size && !isFolder && (
                              <span className="ml-2">{formatSize(item.size)}</span>
                            )}
                          </p>
                        </div>
                        {/* ピン留めボタン */}
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); togglePin(item); }}
                          aria-label={isPinned ? 'ピンを外す' : 'ピン留め'}
                          title={isPinned ? 'ピンを外す' : 'ホームにピン留め'}
                          className={`flex-shrink-0 p-1.5 rounded-lg transition-colors ${
                            isPinned
                              ? 'text-amber-600 hover:bg-amber-50'
                              : 'text-gray-300 hover:text-amber-500 hover:bg-amber-50'
                          } ${pulsedPinId === item.id ? 'animate-pin-pulse' : ''}`}
                        >
                          {isPinned ? <Pin className="w-4 h-4 fill-current" /> : <Pin className="w-4 h-4" />}
                        </button>
                        {!isFolder && item.webViewLink && (
                          <button
                            type="button"
                            className="flex-shrink-0 inline-flex items-center gap-1 px-3 py-1.5 bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 rounded-lg text-xs font-bold"
                            onClick={(e) => {
                              e.stopPropagation();
                              openInBrowser(item, 'browser');
                            }}
                          >
                            <ExternalLink className="w-3.5 h-3.5" />
                            開く
                          </button>
                        )}
                        {isFolder && (
                          <ChevronRight className="w-4 h-4 text-gray-400 flex-shrink-0" />
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              </div>

              {/* フッター: ルート Drive で開く */}
              {settings.root_folder_url && (
                <div className="px-4 sm:px-6 py-3 border-t border-gray-100 bg-gray-50">
                  <a
                    href={settings.root_folder_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-sm text-blue-600 hover:text-blue-800"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    Google Drive でこのフォルダを開く
                  </a>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

// Drive URL からフォルダ ID を抽出
function extractFolderId(input: string): string {
  const trimmed = input.trim();
  const m = trimmed.match(/\/folders\/([a-zA-Z0-9_-]+)/);
  if (m) return m[1];
  const m2 = trimmed.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (m2) return m2[1];
  return trimmed.replace(/[^a-zA-Z0-9_-]/g, '');
}
