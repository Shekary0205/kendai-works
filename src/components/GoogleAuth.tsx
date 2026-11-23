/**
 * Google 認証 (その他機能)
 *
 * 団体の共有 Google アカウントの 2段階認証コードを KENDAI WORKS で発行する。
 *   1. Google でログインすると確認コードを求められる
 *   2. この画面で「Googleアカウントにログインする」を押す
 *   3. 「ログイン記録が残ります…」の確認で「はい」を押した時点で、日時とユーザー名を記録
 *   4. 認証コードが表示されるので Google に入力する
 *
 * Google が受け付けるコードは 30 秒ごとに変わる (Google 側の仕様で延長できない)。そのため
 * 「はい」から 1時間はこの画面が最新のコードを自動で表示し続ける (取り直しても記録は増えない)。
 *
 * - ログイン: メンバー全員
 * - ログイン記録の表・セットアップキーの登録/解除: 管理者のみ
 */
import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Loader2,
  AlertTriangle,
  RefreshCw,
  KeyRound,
  ClipboardList,
  Settings2,
  Copy,
  Check,
  LogIn,
  ShieldCheck,
  Info,
  Monitor,
  Smartphone,
} from 'lucide-react';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { authedFetch } from '../utils/authedFetch';
import { projectId } from '../utils/supabase/info';

interface GoogleAuthProps {
  organizationId: string;
  organizationName: string;
  currentUserRole: 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager';
  onBack: () => void;
}

interface AuthStatus {
  configured: boolean;
  label: string | null;
  updatedAt: string | null;
  isAdmin: boolean;
  keyTail: string | null;
}

interface LoginRecord {
  id: string;
  userId: string;
  userName: string | null;
  ip: string | null;
  userAgent: string | null;
  loginDevice: string | null;
  createdAt: string;
  expiresAt: string;
  endedAt: string | null;
  lastCodeAt: string | null;
  active: boolean;
  remainingSec: number;
}

type AuthTab = 'login' | 'records' | 'settings';

// 表示中のログイン。期限・コードの切替時刻は「サーバーが返した残り秒数 + 受信時刻」で持ち、
// 端末の時計のずれに左右されないようにする
interface ActiveLogin {
  id: string;
  deadline: number;
}
interface ShownCode {
  value: string;
  validUntil: number;
}

// 「はい」の前に回答する「ログイン端末」(Google にログインする端末)。
// 選択肢と必須項目はサーバー側 (parseGoogleLoginDevice) と同じにすること
interface DeviceAnswer {
  type: '' | 'pc' | 'smartphone';
  os: '' | 'windows' | 'mac' | 'iphone' | 'android';
  browser: '' | 'chrome' | 'edge' | 'safari' | 'other';
  browserOther: string;
  model: string;
}
const EMPTY_DEVICE_ANSWER: DeviceAnswer = { type: '', os: '', browser: '', browserOther: '', model: '' };
const DEVICE_TEXT_MAX = 60;
const PC_BROWSERS: Record<'windows' | 'mac', { value: DeviceAnswer['browser']; label: string }[]> = {
  windows: [{ value: 'chrome', label: 'Chrome' }, { value: 'edge', label: 'Edge' }, { value: 'other', label: 'その他' }],
  mac: [{ value: 'safari', label: 'Safari' }, { value: 'chrome', label: 'Chrome' }, { value: 'other', label: 'その他' }],
};

// サーバーの parseGoogleLoginDevice と同じ正規化 (制御文字→空白、空白の連続をまとめる、前後の空白を除く)。
// 揃えておかないと、貼り付けた制御文字だけの入力で「はい」が押せてサーバーが 400 を返す
function normalizeDeviceText(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
}

function isDeviceAnswerComplete(d: DeviceAnswer): boolean {
  const textOk = (s: string) => {
    const n = normalizeDeviceText(s);
    return n.length > 0 && n.length <= DEVICE_TEXT_MAX;
  };
  if (d.type === 'pc') {
    if (d.os !== 'windows' && d.os !== 'mac') return false;
    if (!PC_BROWSERS[d.os].some(b => b.value === d.browser)) return false;
    return d.browser !== 'other' || textOk(d.browserOther);
  }
  if (d.type === 'smartphone') {
    return (d.os === 'iphone' || d.os === 'android') && textOk(d.model);
  }
  return false;
}

// 選んだ経路に関係する項目だけを送る (途中で選び直した古い入力を送らない)
function deviceAnswerPayload(d: DeviceAnswer): Record<string, string> {
  if (d.type === 'pc') {
    return d.browser === 'other'
      ? { type: d.type, os: d.os, browser: d.browser, browserOther: normalizeDeviceText(d.browserOther) }
      : { type: d.type, os: d.os, browser: d.browser };
  }
  return { type: d.type, os: d.os, model: normalizeDeviceText(d.model) };
}

// user_agent から表示用の端末名を推定 (iOS では PWA と Safari の区別は不可)
function deviceLabel(ua: string | null): string {
  const s = ua || '';
  let os = '不明な端末';
  if (/iPhone|iPod/i.test(s)) os = 'iPhone';
  else if (/iPad/i.test(s)) os = 'iPad';
  else if (/Android/i.test(s)) os = /Mobile/i.test(s) ? 'Android' : 'Android タブレット';
  else if (/Windows/i.test(s)) os = 'Windows';
  else if (/Macintosh|Mac OS X/i.test(s)) os = 'Mac';
  else if (/CrOS/i.test(s)) os = 'Chromebook';
  else if (/Linux/i.test(s)) os = 'Linux';
  let browser = '';
  if (/EdgiOS\/|EdgA\/|Edg\//i.test(s)) browser = 'Edge';
  else if (/CriOS\//i.test(s)) browser = 'Chrome';
  else if (/FxiOS\//i.test(s)) browser = 'Firefox';
  else if (/SamsungBrowser\//i.test(s)) browser = 'Samsung';
  else if (/Line\//i.test(s)) browser = 'LINE';
  else if (/Chrome\//i.test(s)) browser = 'Chrome';
  else if (/Firefox\//i.test(s)) browser = 'Firefox';
  else if (/Safari\//i.test(s)) browser = 'Safari';
  return browser ? `${os}・${browser}` : os;
}

function formatRecordDate(iso: string): { date: string; time: string } {
  const d = new Date(iso);
  if (!isFinite(d.getTime())) return { date: '', time: '' };
  const sameYear = d.getFullYear() === new Date().getFullYear();
  const date = d.toLocaleDateString('ja-JP', sameYear
    ? { month: 'numeric', day: 'numeric', weekday: 'short' }
    : { year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short' });
  const time = d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
  return { date, time };
}

function formatRemaining(sec: number): string {
  if (sec >= 60) return `${Math.ceil(sec / 60)}分`;
  return `${Math.max(0, sec)}秒`;
}

async function readJson(r: Response): Promise<any> {
  return r.json().catch(() => ({}));
}

export function GoogleAuth({
  organizationId,
  organizationName,
  currentUserRole,
  onBack,
}: GoogleAuthProps) {
  const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/google-login`;

  const [tab, setTab] = useState<AuthTab>('login');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 設定状態 (取得に失敗したときは「未設定」と区別して statusError を出す)
  const [statusLoading, setStatusLoading] = useState(true);
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);

  // ログイン (コード表示)
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  const [activeLogin, setActiveLogin] = useState<ActiveLogin | null>(null);
  const [shownCode, setShownCode] = useState<ShownCode | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [ending, setEnding] = useState(false);
  const [copied, setCopied] = useState(false);
  const activeLoginRef = useRef<ActiveLogin | null>(null);
  const fetchingCodeRef = useRef(false);
  const retryAtRef = useRef(0);
  // 確認ダイアログは閉じるアニメーション中も「はい」を押せるため、二重送信 (記録が2件) を防ぐ
  const startingRef = useRef(false);
  // キーを再登録するたびに進める。再登録前に始まったコード取得の結果 (古いキーのコード) を捨てるため
  const keyVersionRef = useRef(0);

  // ログイン記録 (管理者)
  const [records, setRecords] = useState<LoginRecord[]>([]);
  const [recordsLoading, setRecordsLoading] = useState(false);
  const [recordsLoaded, setRecordsLoaded] = useState(false);
  const [recordsHasMore, setRecordsHasMore] = useState(false);
  const [recordsLoadingMore, setRecordsLoadingMore] = useState(false);

  // セットアップ (管理者)
  const [showSetupForm, setShowSetupForm] = useState(false);
  const [secretInput, setSecretInput] = useState('');
  const [labelInput, setLabelInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);

  const isAdmin = status ? status.isAdmin : currentUserRole === 'admin';

  const applyActiveLogin = (next: ActiveLogin | null) => {
    activeLoginRef.current = next;
    setActiveLogin(next);
  };

  const clearActiveLogin = (message: string | null) => {
    applyActiveLogin(null);
    setShownCode(null);
    setCodeError(null);
    setCopied(false);
    if (message) setNotice(message);
  };

  // 有効なログインの最新コードを取り直す (記録は増えない)
  const fetchCode = async (loginId: string) => {
    if (fetchingCodeRef.current) return;
    fetchingCodeRef.current = true;
    const keyVersion = keyVersionRef.current;
    try {
      const r = await authedFetch(`${apiBase}/sessions/${loginId}/code`, { method: 'POST' });
      const j = await readJson(r);
      if (activeLoginRef.current?.id !== loginId) return; // 取得中に終了・切替された
      if (keyVersionRef.current !== keyVersion) return; // 取得中にキーが再登録された (次の秒で取り直す)
      if (r.status === 410 || r.status === 404) {
        clearActiveLogin(j.error || 'コードの表示期限 (1時間) が終了しました。');
        return;
      }
      if (!r.ok) throw new Error(j.error || 'コードの取得に失敗しました');
      const received = Date.now();
      setShownCode({ value: j.code, validUntil: received + j.expiresIn * 1000 });
      applyActiveLogin({ id: loginId, deadline: received + j.remainingSec * 1000 });
      setNow(received);
      retryAtRef.current = 0;
      setCodeError(null); // 画面共通のエラー (設定の保存失敗など) は消さない
    } catch (e: any) {
      // 通信失敗時は 5 秒おいて再試行する (切替のたびの連打を防ぐ)
      retryAtRef.current = Date.now() + 5000;
      setCodeError(e?.message || 'コードの取得に失敗しました。通信状態を確認してください');
    } finally {
      fetchingCodeRef.current = false;
    }
  };

  const loadStatus = async () => {
    try {
      const r = await authedFetch(`${apiBase}/status`);
      const j = await readJson(r);
      if (!r.ok) throw new Error(j.error || '設定状態の取得に失敗しました');
      setStatus({
        configured: !!j.configured,
        label: j.label || null,
        updatedAt: j.updatedAt || null,
        isAdmin: !!j.isAdmin,
        keyTail: j.keyTail || null,
      });
      // 1時間以内に「はい」を押したログインがあれば、押し直さずにコード表示を再開する
      if (j.activeSession?.id) {
        const received = Date.now();
        if (activeLoginRef.current?.id !== j.activeSession.id) {
          applyActiveLogin({ id: j.activeSession.id, deadline: received + j.activeSession.remainingSec * 1000 });
          setShownCode(null);
          fetchCode(j.activeSession.id);
        }
      } else if (activeLoginRef.current) {
        clearActiveLogin(null);
      }
      setStatusError(null);
    } catch (e: any) {
      setStatusError(e?.message || '設定状態の取得に失敗しました');
    } finally {
      setStatusLoading(false);
    }
  };

  const retryStatus = () => {
    setStatusLoading(true);
    setStatusError(null);
    loadStatus();
  };

  const loadRecords = async (more = false) => {
    if (more) setRecordsLoadingMore(true);
    else setRecordsLoading(true);
    try {
      const last = records[records.length - 1];
      const cursor = more && last ? `&before=${encodeURIComponent(last.createdAt)}` : '';
      const r = await authedFetch(`${apiBase}/records?limit=50${cursor}`);
      const j = await readJson(r);
      if (!r.ok) throw new Error(j.error || 'ログイン記録の取得に失敗しました');
      const list = (j.records || []) as LoginRecord[];
      setRecords(prev => (more ? [...prev, ...list] : list));
      setRecordsHasMore(!!j.hasMore);
      setRecordsLoaded(true);
      setError(null);
    } catch (e: any) {
      setError(e?.message || 'ログイン記録の取得に失敗しました');
    } finally {
      setRecordsLoading(false);
      setRecordsLoadingMore(false);
    }
  };

  // 「はい」: ここでサーバーがログイン日時・ユーザー・ログイン端末を記録し、コードを返す
  const startLogin = async (device: DeviceAnswer) => {
    setConfirmOpen(false);
    if (startingRef.current || !isDeviceAnswerComplete(device)) return;
    startingRef.current = true;
    setStarting(true);
    setError(null);
    setNotice(null);
    try {
      const r = await authedFetch(`${apiBase}/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device: deviceAnswerPayload(device) }),
      });
      const j = await readJson(r);
      if (!r.ok) throw new Error(j.error || 'コードの表示に失敗しました');
      const received = Date.now();
      applyActiveLogin({ id: j.session.id, deadline: received + j.session.remainingSec * 1000 });
      setShownCode({ value: j.code, validUntil: received + j.expiresIn * 1000 });
      setCodeError(null);
      setNow(received);
      setCopied(false);
      retryAtRef.current = 0;
      setRecordsLoaded(false); // 管理者の表を次に開いたとき取り直す
    } catch (e: any) {
      setError(e?.message || 'コードの表示に失敗しました');
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  };

  const endLogin = async () => {
    const current = activeLoginRef.current;
    if (!current) return;
    setEnding(true);
    try {
      const r = await authedFetch(`${apiBase}/sessions/${current.id}/end`, { method: 'POST' });
      const j = await readJson(r);
      if (!r.ok) throw new Error(j.error || '終了の処理に失敗しました');
      clearActiveLogin('コードの表示を終了しました。');
      setRecordsLoaded(false);
    } catch (e: any) {
      setError(e?.message || '終了の処理に失敗しました');
    } finally {
      setEnding(false);
    }
  };

  const copyCode = async () => {
    if (!shownCode) return;
    try {
      await navigator.clipboard.writeText(shownCode.value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch { /* クリップボード非対応の環境では何もしない */ }
  };

  const saveSetup = async () => {
    const normalized = secretInput.replace(/[\s-]/g, '').replace(/=+$/, '');
    if (!normalized) { setError('セットアップキーを入力してください'); return; }
    if (!/^[A-Za-z2-7]+$/.test(normalized)) {
      setError('セットアップキーに使えない文字が含まれています (英字 a〜z と数字 2〜7 のみ)');
      return;
    }
    if (normalized.length !== 32) {
      const ok = window.confirm(
        `入力されたキーは ${normalized.length} 文字です。Google のセットアップキーは通常 32 文字 (4文字×8組) です。\n` +
        'コピー漏れがないか確認してください。\n\nこのまま保存しますか?',
      );
      if (!ok) return;
    }
    if (status?.configured) {
      const ok = window.confirm(
        '登録済みのセットアップキーを新しいキーで上書きします。\n\n' +
        '【重要】Google 側で認証システムを設定し直していない場合、古いキーは元に戻せないため、' +
        '誰も Google アカウントにログインできなくなる恐れがあります。\n' +
        'Google 側で新しいセットアップキーを表示した直後の場合のみ続けてください。\n\n上書きしますか?',
      );
      if (!ok) return;
    }
    setSaving(true);
    setError(null);
    try {
      const r = await authedFetch(`${apiBase}/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: normalized, label: labelInput.trim() || null }),
      });
      const j = await readJson(r);
      if (!r.ok) throw new Error(j.error || '保存に失敗しました');
      setSecretInput('');
      setShowSetupForm(false);
      // 表示中のコードは古いキーで計算したものなので捨て、すぐ新しいキーで取り直させる
      keyVersionRef.current += 1;
      setShownCode(null);
      setCodeError(null);
      retryAtRef.current = 0;
      await loadStatus();
      setTab('login');
      setNotice(
        activeLoginRef.current
          ? `セットアップキーを保存しました (末尾: ${j.keyTail})。表示中のコードは新しいキーのものに切り替わります。` +
            'そのコードを Google の設定画面の確認欄に入力して有効化してください。'
          : `セットアップキーを保存しました (末尾: ${j.keyTail})。続けて「Googleアカウントにログインする」を押し、` +
            '表示されたコードを Google の設定画面の確認欄に入力して有効化してください。',
      );
    } catch (e: any) {
      setError(e?.message || '保存に失敗しました');
    } finally {
      setSaving(false);
    }
  };

  const removeSetup = async () => {
    const ok = window.confirm(
      'Google 認証の設定を解除します。\n\n' +
      '【重要】Google 側の2段階認証 (認証システム) が有効なまま解除すると、コードを表示できなくなり誰もログインできなくなります。\n' +
      '先に Google アカウント側で認証システムを削除するか、バックアップコードを確保してから解除してください。\n\n本当に解除しますか?',
    );
    if (!ok) return;
    setRemoving(true);
    setError(null);
    try {
      const r = await authedFetch(`${apiBase}/setup`, { method: 'DELETE' });
      const j = await readJson(r);
      if (!r.ok) throw new Error(j.error || '解除に失敗しました');
      clearActiveLogin(null);
      await loadStatus();
      setNotice('Google 認証の設定を解除しました。ログイン記録は残っています。');
    } catch (e: any) {
      setError(e?.message || '解除に失敗しました');
    } finally {
      setRemoving(false);
    }
  };

  useEffect(() => { loadStatus(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

  useEffect(() => {
    if (tab === 'records' && isAdmin && !recordsLoaded) loadRecords();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, isAdmin, recordsLoaded]);

  // 表示中は 1 秒ごとに時刻を進める (残り秒数・切替の判定用)
  useEffect(() => {
    if (!activeLogin) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [activeLogin?.id]);

  // 1時間の期限切れ、またはコードの切替時刻になったら処理する
  useEffect(() => {
    if (!activeLogin) return;
    if (now >= activeLogin.deadline) {
      clearActiveLogin('コードの表示期限 (1時間) が終了しました。再度ログインする場合は、もう一度ボタンを押してください。');
      setRecordsLoaded(false);
      return;
    }
    if ((!shownCode || now >= shownCode.validUntil) && now >= retryAtRef.current) {
      fetchCode(activeLogin.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [now, activeLogin, shownCode]);

  // Google の画面から戻ってきたら、すぐ最新のコードに更新する
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      const current = activeLoginRef.current;
      if (!current) return;
      retryAtRef.current = 0;
      setNow(Date.now());
      fetchCode(current.id);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const codeSecondsLeft = shownCode ? Math.max(0, Math.ceil((shownCode.validUntil - now) / 1000)) : 0;
  const codeFresh = !!shownCode && codeSecondsLeft > 0;
  const loginSecondsLeft = activeLogin ? Math.max(0, Math.ceil((activeLogin.deadline - now) / 1000)) : 0;
  const activeRecords = records.filter(r => r.active);

  const tabs: { id: AuthTab; label: string; icon: any }[] = [
    { id: 'login', label: 'ログイン', icon: LogIn },
    { id: 'records', label: 'ログイン記録', icon: ClipboardList },
    { id: 'settings', label: '設定', icon: Settings2 },
  ];

  return (
    <div className="max-w-2xl mx-auto space-y-4 animate-view-enter">
      {/* ヘッダー */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <button
          onClick={onBack}
          className="flex items-center gap-2 text-gray-600 hover:text-gray-900 mb-4 transition-colors text-sm kw-pc-hide"
        >
          <ArrowLeft className="w-4 h-4" />
          ホームに戻る
        </button>
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 bg-green-100 rounded-lg flex items-center justify-center flex-shrink-0">
            <KeyRound className="w-5 h-5 text-green-600" />
          </div>
          <div className="min-w-0">
            <h2 className="text-gray-900" style={{ fontWeight: 700, fontSize: 18 }}>Google 認証</h2>
            <p className="text-gray-500 text-xs truncate">
              {statusLoading
                ? '確認中...'
                : !status
                  ? '読み込みに失敗しました'
                  : status.configured
                  ? `${organizationName} の Google アカウント${status.label ? ` (${status.label})` : ''}`
                  : '未設定'}
            </p>
          </div>
        </div>
      </div>

      {error && (
        <div className="bg-red-50 border border-red-200 rounded-2xl p-4 flex items-start gap-3">
          <AlertTriangle className="w-5 h-5 text-red-600 flex-shrink-0 mt-0.5" />
          <div className="flex-1 min-w-0 text-sm text-red-800 break-words">{error}</div>
          <button onClick={() => setError(null)} className="text-xs text-red-600 flex-shrink-0">閉じる</button>
        </div>
      )}

      {/* タブ (管理者のみ) */}
      {isAdmin && !statusLoading && status && (
        <div className="bg-white rounded-xl border border-gray-200 p-1 flex items-center gap-1">
          {tabs.map(t => {
            const active = tab === t.id;
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                className={`flex-1 inline-flex items-center justify-center gap-1 px-2 py-2 rounded-lg text-sm border transition-colors ${
                  active ? 'bg-green-50 text-green-700 border-green-200' : 'text-gray-600 hover:bg-gray-50'
                }`}
                style={{ fontWeight: active ? 700 : 500, ...(active ? {} : { borderColor: 'transparent' }) }}
              >
                <Icon className="w-4 h-4 flex-shrink-0" />
                <span className="truncate">{t.label}</span>
              </button>
            );
          })}
        </div>
      )}

      {statusLoading ? (
        <div className="bg-white rounded-2xl shadow-lg p-12 flex items-center justify-center">
          <Loader2 className="w-6 h-6 animate-spin text-green-600" />
        </div>
      ) : !status ? (
        /* 取得失敗は「未設定」と区別する (未設定と誤表示すると、管理者が警告なしでキーを上書きできてしまう) */
        <div className="bg-white rounded-2xl shadow-lg p-6 text-center">
          <AlertTriangle className="w-10 h-10 text-red-600 mx-auto mb-3" />
          <p className="text-gray-900 mb-2" style={{ fontWeight: 700 }}>設定状態を読み込めませんでした</p>
          <p className="text-sm text-gray-600 mb-4 break-words">
            {statusError || '通信状態を確認して、もう一度お試しください。'}
          </p>
          <button
            onClick={retryStatus}
            className="inline-flex items-center gap-2 px-4 py-2 bg-gray-100 text-gray-700 rounded-lg text-sm"
            style={{ fontWeight: 700 }}
          >
            <RefreshCw className="w-4 h-4" />
            再読み込み
          </button>
        </div>
      ) : (
        <>
          {/* ===== ログイン (全員) ===== */}
          {(tab === 'login' || !isAdmin) && (
            <>
              {notice && (
                <div className="bg-blue-50 border border-blue-200 rounded-2xl p-4 flex items-start gap-3">
                  <Info className="w-5 h-5 text-blue-600 flex-shrink-0 mt-0.5" />
                  <p className="flex-1 min-w-0 text-sm text-blue-800 break-words">{notice}</p>
                  <button onClick={() => setNotice(null)} className="text-xs text-blue-600 flex-shrink-0">閉じる</button>
                </div>
              )}

              {!status?.configured ? (
                <div className="bg-white rounded-2xl shadow-lg p-6 text-center">
                  <KeyRound className="w-10 h-10 text-gray-300 mx-auto mb-3" />
                  <p className="text-gray-900 mb-2" style={{ fontWeight: 700 }}>Google 認証はまだ設定されていません</p>
                  {isAdmin ? (
                    <>
                      <p className="text-sm text-gray-600 mb-4">
                        団体の Google アカウントに2段階認証を設定し、セットアップキーを登録すると、
                        ここでログイン用の認証コードを表示できるようになります。
                      </p>
                      <button
                        onClick={() => setTab('settings')}
                        className="inline-flex items-center gap-2 px-4 py-2 bg-green-500 text-white rounded-lg text-sm"
                        style={{ fontWeight: 700 }}
                      >
                        <Settings2 className="w-4 h-4" />
                        設定を開始する
                      </button>
                    </>
                  ) : (
                    <p className="text-sm text-gray-500">設定は管理者のみが行えます。団体の管理者に依頼してください。</p>
                  )}
                </div>
              ) : activeLogin ? (
                /* コード表示中 */
                <div className="bg-white rounded-2xl shadow-lg p-6 text-center">
                  <p className="text-sm text-gray-600 mb-3">Google の確認コード入力欄に、次の6桁を入力してください</p>
                  {codeFresh ? (
                    <div
                      className="text-gray-900 mb-3"
                      style={{
                        fontSize: 44,
                        fontWeight: 700,
                        letterSpacing: 8,
                        lineHeight: 1.2,
                        fontVariantNumeric: 'tabular-nums',
                        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
                      }}
                      aria-live="polite"
                    >
                      {shownCode!.value.slice(0, 3)} {shownCode!.value.slice(3)}
                    </div>
                  ) : (
                    <div className="flex items-center justify-center gap-2 text-gray-500 mb-3" style={{ height: 53 }}>
                      <Loader2 className="w-5 h-5 animate-spin" />
                      <span className="text-sm">最新のコードを取得しています...</span>
                    </div>
                  )}
                  {/* 次のコードまでの残り時間 */}
                  <div className="w-full bg-gray-100 rounded-full overflow-hidden" style={{ height: 6 }}>
                    <div
                      className="rounded-full"
                      style={{
                        height: 6,
                        width: `${codeFresh ? Math.min(100, (codeSecondsLeft / 30) * 100) : 0}%`,
                        backgroundColor: codeSecondsLeft > 7 ? '#22c55e' : '#f59e0b',
                        transition: 'width 1s linear',
                      }}
                    />
                  </div>
                  <p className="text-xs text-gray-500 mt-2">
                    {codeFresh
                      ? `あと ${codeSecondsLeft} 秒で次のコードに切り替わります (自動で更新されます)`
                      : 'コードを更新しています'}
                  </p>
                  {codeError && (
                    <p className="text-xs text-red-600 mt-1 break-words">{codeError} (数秒後に自動で再試行します)</p>
                  )}
                  <div className="flex items-center justify-center gap-2 mt-4">
                    <button
                      onClick={copyCode}
                      disabled={!codeFresh}
                      className="inline-flex items-center gap-2 px-4 py-2 bg-gray-100 text-gray-700 rounded-lg text-sm disabled:opacity-50"
                      style={{ fontWeight: 700 }}
                    >
                      {copied ? <Check className="w-4 h-4 text-green-600" /> : <Copy className="w-4 h-4" />}
                      {copied ? 'コピーしました' : 'コードをコピー'}
                    </button>
                  </div>
                  <div className="bg-green-50 border border-green-200 rounded-xl p-3 mt-4 text-left">
                    <p className="text-xs text-green-700 break-words">
                      「はい」を押してから1時間 (残り {formatRemaining(loginSecondsLeft)}) は、この画面を開くたびに最新のコードが表示されます。
                      ボタンを押し直す必要はありません。ログインが済んだら、下のボタンで表示を終了できます。
                    </p>
                  </div>
                  <button
                    onClick={endLogin}
                    disabled={ending}
                    className="w-full inline-flex items-center justify-center gap-2 px-4 py-2 text-sm text-gray-600 border border-gray-200 rounded-lg hover:bg-gray-50 disabled:opacity-50"
                    style={{ marginTop: 12 }}
                  >
                    {ending && <Loader2 className="w-4 h-4 animate-spin" />}
                    コードの表示を終了する
                  </button>
                </div>
              ) : (
                /* ログイン前 */
                <div className="bg-white rounded-2xl shadow-lg p-6">
                  <p className="text-gray-900 mb-2" style={{ fontWeight: 700 }}>Google で確認コードを求められたら</p>
                  <p className="text-sm text-gray-600 mb-4">
                    団体の Google アカウントでログインしたときに「確認コード」を求められたら、下のボタンを押してください。
                    表示された認証コードを Google に入力するとログインできます。
                  </p>
                  <button
                    onClick={() => { setError(null); setConfirmOpen(true); }}
                    disabled={starting}
                    className="w-full inline-flex items-center justify-center gap-2 px-3 py-3 bg-green-500 text-white rounded-lg disabled:opacity-50"
                    style={{ fontWeight: 700, fontSize: 15 }}
                  >
                    {starting ? <Loader2 className="w-5 h-5 animate-spin" /> : <LogIn className="w-5 h-5" />}
                    Googleアカウントにログインする
                  </button>
                  <div className="flex items-start gap-2" style={{ marginTop: 12 }}>
                    <ShieldCheck className="w-4 h-4 text-gray-400 flex-shrink-0 mt-0.5" />
                    <p className="text-xs text-gray-500">
                      ボタンを押すと、ログインする端末を入力したうえで、日時・あなたの名前・端末が記録されます。記録は団体の管理者が確認できます。
                    </p>
                  </div>
                </div>
              )}
            </>
          )}

          {/* ===== ログイン記録 (管理者) ===== */}
          {tab === 'records' && isAdmin && (
            <div className="bg-white rounded-2xl shadow-lg overflow-hidden">
              <div className="px-4 sm:px-6 py-3 border-b border-gray-100 flex items-center justify-between gap-2">
                <p className="text-gray-900" style={{ fontWeight: 700 }}>ログイン記録</p>
                <button
                  onClick={() => loadRecords(false)}
                  disabled={recordsLoading}
                  className="p-2 text-gray-600 hover:bg-gray-50 rounded-lg disabled:opacity-50"
                  title="再読み込み"
                  aria-label="再読み込み"
                >
                  <RefreshCw className={`w-4 h-4 ${recordsLoading ? 'animate-spin' : ''}`} />
                </button>
              </div>
              <p className="px-4 sm:px-6 py-2 text-xs text-gray-500 bg-gray-50 border-b border-gray-100">
                「はい」を押して認証コードを表示した日時とユーザーです。Google アカウントの「セキュリティ」にあるログイン履歴の日時・端末と照らし合わせると、誰のログインかを確認できます。
                「ログイン端末」は本人が「はい」の前に回答した、Google にログインする端末です。小さく表示している「コード表示」は、KENDAI WORKS でコードを表示した端末です。この表は管理者だけが見られます。
              </p>

              {!recordsLoading && activeRecords.length > 0 && (
                <div className="px-4 sm:px-6 py-3 border-b border-gray-100">
                  <p className="text-xs text-gray-500 mb-2">現在コードを表示できるユーザー (「はい」から1時間以内)</p>
                  <div className="flex flex-wrap gap-2">
                    {activeRecords.map(r => (
                      <span
                        key={r.id}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-xs bg-green-50 text-green-700 border border-green-200"
                        style={{ fontWeight: 700 }}
                      >
                        {r.userName || '不明なユーザー'}
                        <span style={{ fontWeight: 400 }}>残り{formatRemaining(r.remainingSec)}</span>
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {recordsLoading ? (
                <div className="py-12 flex items-center justify-center">
                  <Loader2 className="w-6 h-6 animate-spin text-green-600" />
                </div>
              ) : records.length === 0 ? (
                <div className="py-12 text-center text-sm text-gray-500">まだログインの記録はありません</div>
              ) : (
                <>
                  {/* 列幅は固定レイアウトで配分する (自動レイアウトだと英字の端末名に押されて
                      ユーザー名の列が1文字幅まで潰れる) */}
                  <table className="w-full text-sm" style={{ tableLayout: 'fixed' }}>
                    <colgroup>
                      <col style={{ width: '28%' }} />
                      <col style={{ width: '36%' }} />
                      <col style={{ width: '36%' }} />
                    </colgroup>
                    <thead>
                      <tr className="bg-gray-50 text-gray-500 text-xs">
                        <th className="text-left px-3 py-2" style={{ fontWeight: 600 }}>ログイン日時</th>
                        <th className="text-left px-3 py-2" style={{ fontWeight: 600 }}>ユーザー</th>
                        <th className="text-left px-3 py-2" style={{ fontWeight: 600 }}>ログイン端末</th>
                      </tr>
                    </thead>
                    <tbody>
                      {records.map(r => {
                        const when = formatRecordDate(r.createdAt);
                        return (
                          <tr key={r.id} className="border-t border-gray-100" style={{ verticalAlign: 'top' }}>
                            <td className="px-3 py-2 text-gray-700">
                              <span className="block">{when.date}</span>
                              <span className="block text-gray-900" style={{ fontWeight: 600 }}>{when.time}</span>
                            </td>
                            <td className="px-3 py-2 text-gray-900 break-words">
                              <span style={{ fontWeight: 600 }}>{r.userName || '不明なユーザー'}</span>
                              {r.active && (
                                <span className="block text-xs text-green-700" style={{ fontWeight: 600 }}>
                                  コード表示中
                                </span>
                              )}
                            </td>
                            <td className="px-3 py-2 break-words">
                              {r.loginDevice
                                ? <span className="text-gray-900">{r.loginDevice}</span>
                                : <span className="text-gray-400">未回答</span>}
                              <span className="block text-xs text-gray-400">
                                コード表示: {deviceLabel(r.userAgent)}
                              </span>
                              {r.ip && (
                                <span className="block text-xs text-gray-400" style={{ wordBreak: 'break-all' }}>{r.ip}</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                  {recordsHasMore && (
                    <div className="px-4 sm:px-6 py-3 border-t border-gray-100">
                      <button
                        onClick={() => loadRecords(true)}
                        disabled={recordsLoadingMore}
                        className="w-full inline-flex items-center justify-center gap-2 py-2 text-sm text-gray-600 hover:bg-gray-50 rounded-lg disabled:opacity-50"
                      >
                        {recordsLoadingMore && <Loader2 className="w-4 h-4 animate-spin" />}
                        さらに読み込む
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* ===== 設定 (管理者) ===== */}
          {tab === 'settings' && isAdmin && (
            <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6 space-y-4">
              {status?.configured && !showSetupForm ? (
                <>
                  <div>
                    <p className="text-gray-900 mb-2" style={{ fontWeight: 700 }}>現在の設定</p>
                    <p className="text-sm text-gray-600 break-words">
                      セットアップキー登録済み{status.keyTail ? ` (末尾: ${status.keyTail})` : ''}
                      {status.label ? ` ・ ${status.label}` : ''}
                    </p>
                    {status.updatedAt && (
                      <p className="text-xs text-gray-400 mt-1">最終更新: {new Date(status.updatedAt).toLocaleString('ja-JP')}</p>
                    )}
                  </div>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <button
                      onClick={() => { setError(null); setLabelInput(status.label || ''); setShowSetupForm(true); }}
                      className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2 bg-gray-100 text-gray-700 rounded-lg text-sm"
                      style={{ fontWeight: 700 }}
                    >
                      <Settings2 className="w-4 h-4" />
                      キーを再登録
                    </button>
                    <button
                      onClick={removeSetup}
                      disabled={removing}
                      className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2 text-red-600 border border-red-200 rounded-lg text-sm hover:bg-red-50 disabled:opacity-50"
                      style={{ fontWeight: 700 }}
                    >
                      {removing ? <Loader2 className="w-4 h-4 animate-spin" /> : <AlertTriangle className="w-4 h-4" />}
                      設定を解除
                    </button>
                  </div>
                  <p className="text-xs text-gray-500">
                    Google に「このコードは無効です」と表示される場合は、Google 側のキーと登録したキーが一致していません。
                    Google 側で認証システムを設定し直し、表示された新しいキーを「キーを再登録」から登録してください。
                  </p>
                </>
              ) : (
                <>
                  <p className="text-gray-900" style={{ fontWeight: 700 }}>セットアップキーの登録</p>
                  <div className="bg-gray-50 rounded-xl p-4 space-y-3">
                    {[
                      '団体の Google アカウントで「Google アカウントを管理 → セキュリティ → 2段階認証プロセス」を開き、「認証システム」を追加する (既に認証システムがある場合は、一度削除してから追加し直す)',
                      'QR コードが表示されたら「スキャンできない場合」を押し、表示された英数字のセットアップキーをコピーする。この画面は閉じずに開いたままにする (開き直すとキーが変わり、コードが合わなくなります)',
                      'コピーしたキーを下の欄に貼り付けて「保存する」を押す',
                      '「ログイン」タブで「Googleアカウントにログインする」→「はい」を押し、表示された6桁のコードを、開いたままの Google の確認欄に入力する',
                      'Google が発行するバックアップコードを必ず控え、管理者が安全な場所に保管する (緊急時のログイン用)',
                    ].map((step, i) => (
                      <div key={i} className="flex items-start gap-2 text-xs text-gray-700">
                        <span
                          className="flex-shrink-0 bg-green-100 text-green-700 rounded-full flex items-center justify-center"
                          style={{ width: 18, height: 18, fontSize: 11, fontWeight: 700 }}
                        >
                          {i + 1}
                        </span>
                        <span className="flex-1 min-w-0 break-words">{step}</span>
                      </div>
                    ))}
                  </div>
                  <div>
                    <label className="block text-xs text-gray-600 mb-1" style={{ fontWeight: 700 }} htmlFor="google-auth-secret">
                      セットアップキー (必須)
                    </label>
                    <input
                      id="google-auth-secret"
                      type="text"
                      value={secretInput}
                      onChange={(e) => setSecretInput(e.target.value)}
                      placeholder="例: abcd efgh ijkl mnop qrst uvwx yz23 4567"
                      autoComplete="off"
                      autoCapitalize="off"
                      autoCorrect="off"
                      spellCheck={false}
                      className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm"
                      style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 16 }}
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-gray-600 mb-1" style={{ fontWeight: 700 }} htmlFor="google-auth-label">
                      Google アカウントのアドレス (任意・表示用)
                    </label>
                    <input
                      id="google-auth-label"
                      type="text"
                      value={labelInput}
                      onChange={(e) => setLabelInput(e.target.value)}
                      placeholder="例: example@gmail.com"
                      autoComplete="off"
                      autoCapitalize="off"
                      className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm"
                      style={{ fontSize: 16 }}
                    />
                  </div>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <button
                      onClick={saveSetup}
                      disabled={saving || !secretInput.trim()}
                      className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2 bg-green-500 text-white rounded-lg text-sm disabled:opacity-50"
                      style={{ fontWeight: 700 }}
                    >
                      {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
                      保存する
                    </button>
                    {status?.configured && (
                      <button
                        onClick={() => { setShowSetupForm(false); setSecretInput(''); }}
                        className="flex-1 inline-flex items-center justify-center px-4 py-2 bg-gray-100 text-gray-700 rounded-lg text-sm"
                        style={{ fontWeight: 700 }}
                      >
                        キャンセル
                      </button>
                    )}
                  </div>
                  <p className="text-xs text-gray-400">
                    セットアップキーはコードの計算にだけ使われ、保存後はこのアプリ上に再表示されません (照合用に末尾4文字のみ表示します)。
                  </p>
                </>
              )}
            </div>
          )}
        </>
      )}

      <LoginConfirmDialog
        isOpen={confirmOpen}
        onConfirm={startLogin}
        onCancel={() => setConfirmOpen(false)}
      />
    </div>
  );
}

// 選択肢ボタンの並び (選ぶと緑で強調)。押下状態のボタン (aria-pressed) として扱い、Tab と Enter/Space で操作する
function ChoiceGroup<T extends string>({
  label, options, value, onChange,
}: {
  label: string;
  options: { value: T; label: string; icon?: any }[];
  value: T | '';
  onChange: (v: T) => void;
}) {
  return (
    <div>
      <p className="text-xs text-gray-600 mb-1" style={{ fontWeight: 700 }}>{label}</p>
      <div className={`grid gap-2 ${options.length === 3 ? 'grid-cols-3' : 'grid-cols-2'}`} role="group" aria-label={label}>
        {options.map(o => {
          const selected = value === o.value;
          const Icon = o.icon;
          return (
            <button
              key={o.value}
              type="button"
              aria-pressed={selected}
              // 選択済みを押し直しても、その下の回答 (入力した機種名など) を消さない
              onClick={() => { if (!selected) onChange(o.value); }}
              className={`inline-flex items-center justify-center gap-1 px-2 py-2 rounded-lg text-sm border transition-colors ${
                selected ? 'bg-green-50 text-green-700' : 'bg-white text-gray-700 border-gray-200 hover:bg-gray-50'
              }`}
              style={{ fontWeight: selected ? 700 : 500, ...(selected ? { borderColor: '#22c55e' } : {}) }}
            >
              {Icon && <Icon className="w-4 h-4 flex-shrink-0" />}
              <span className="truncate">{o.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

// 手順3の確認ダイアログ。「ログイン端末」をすべて選択・入力するまで「はい」は押せない
function LoginConfirmDialog({
  isOpen, onConfirm, onCancel,
}: {
  isOpen: boolean;
  onConfirm: (device: DeviceAnswer) => void;
  onCancel: () => void;
}) {
  const [answer, setAnswer] = useState<DeviceAnswer>(EMPTY_DEVICE_ANSWER);
  // 閉じるアニメーション中 (約0.2秒) も「はい」が押せるため、押した後は無効にする
  const [submitted, setSubmitted] = useState(false);
  const { render, closing, requestClose } = useAnimatedModal(isOpen, onCancel);

  // 開くたびに回答をやり直させる (前回の端末のまま「はい」を押させない)
  useEffect(() => {
    if (isOpen) {
      setAnswer(EMPTY_DEVICE_ANSWER);
      setSubmitted(false);
    }
  }, [isOpen]);

  if (!render) return null;
  const complete = isDeviceAnswerComplete(answer);
  const textInputStyle = { fontSize: 16 };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div
        className={`absolute inset-0 bg-black/50 ${closing ? 'animate-modal-fade-out' : 'animate-modal-fade-in'}`}
        onClick={requestClose}
      />
      <div
        className={`bg-white rounded-2xl shadow-2xl max-w-md w-full relative z-10 max-h-[90vh] overflow-y-auto ${closing ? 'animate-modal-slide-down' : 'animate-modal-slide-up'}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="google-login-confirm-title"
      >
        <div className="p-6">
          <div className="flex items-center mb-4">
            <div className="w-10 h-10 bg-orange-100 rounded-full flex items-center justify-center mr-3 flex-shrink-0">
              <AlertTriangle className="w-5 h-5 text-orange-600" />
            </div>
            <h3 id="google-login-confirm-title" className="text-gray-900" style={{ fontWeight: 700 }}>
              Googleアカウントにログインしますか？
            </h3>
          </div>
          <p className="text-sm text-gray-600 mb-4">
            ログイン記録（日時・あなたの名前・ログイン端末）が残ります。表示される認証コードをGoogleに入力してください。ログインを行いますか？
          </p>

          <div className="bg-gray-50 rounded-xl p-4 space-y-4 mb-4">
            <p className="text-sm text-gray-900" style={{ fontWeight: 700 }}>ログイン端末 (Google にログインする端末)</p>
            <ChoiceGroup
              label="PC ですか？スマホですか？"
              options={[
                { value: 'pc', label: 'PC', icon: Monitor },
                { value: 'smartphone', label: 'スマホ', icon: Smartphone },
              ]}
              value={answer.type}
              onChange={(type) => setAnswer({ ...EMPTY_DEVICE_ANSWER, type })}
            />

            {answer.type === 'pc' && (
              <ChoiceGroup
                label="パソコンの種類"
                options={[
                  { value: 'windows', label: 'Windows' },
                  { value: 'mac', label: 'Mac' },
                ]}
                value={answer.os}
                onChange={(os) => setAnswer({ ...EMPTY_DEVICE_ANSWER, type: 'pc', os })}
              />
            )}

            {answer.type === 'pc' && (answer.os === 'windows' || answer.os === 'mac') && (
              <ChoiceGroup
                label="ブラウザ"
                options={PC_BROWSERS[answer.os] as { value: 'chrome' | 'edge' | 'safari' | 'other'; label: string }[]}
                value={answer.browser}
                onChange={(browser) => setAnswer({ ...answer, browser, browserOther: '' })}
              />
            )}

            {answer.type === 'pc' && answer.browser === 'other' && (
              <div>
                <label className="block text-xs text-gray-600 mb-1" style={{ fontWeight: 700 }} htmlFor="google-login-browser-other">
                  ブラウザ名
                </label>
                <input
                  id="google-login-browser-other"
                  type="text"
                  value={answer.browserOther}
                  onChange={(e) => setAnswer({ ...answer, browserOther: e.target.value })}
                  placeholder="例: Firefox"
                  maxLength={DEVICE_TEXT_MAX}
                  autoComplete="off"
                  className="w-full px-3 py-2 border border-gray-200 rounded-lg bg-white"
                  style={textInputStyle}
                />
              </div>
            )}

            {answer.type === 'smartphone' && (
              <ChoiceGroup
                label="スマホの種類"
                options={[
                  { value: 'iphone', label: 'iPhone' },
                  { value: 'android', label: 'Android' },
                ]}
                value={answer.os}
                onChange={(os) => setAnswer({ ...EMPTY_DEVICE_ANSWER, type: 'smartphone', os })}
              />
            )}

            {answer.type === 'smartphone' && (answer.os === 'iphone' || answer.os === 'android') && (
              <div>
                <label className="block text-xs text-gray-600 mb-1" style={{ fontWeight: 700 }} htmlFor="google-login-model">
                  機種名
                </label>
                <input
                  id="google-login-model"
                  type="text"
                  value={answer.model}
                  onChange={(e) => setAnswer({ ...answer, model: e.target.value })}
                  placeholder={answer.os === 'iphone' ? '例: iPhone 11' : '例: Galaxy S23、Pixel 8'}
                  maxLength={DEVICE_TEXT_MAX}
                  autoComplete="off"
                  className="w-full px-3 py-2 border border-gray-200 rounded-lg bg-white"
                  style={textInputStyle}
                />
              </div>
            )}
          </div>

          <div className="flex gap-3">
            <button
              type="button"
              onClick={onCancel}
              className="flex-1 px-4 py-3 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors"
            >
              いいえ
            </button>
            <button
              type="button"
              onClick={() => {
                if (!complete || submitted) return;
                setSubmitted(true);
                onConfirm(answer);
              }}
              disabled={!complete || submitted}
              className="flex-1 px-4 py-3 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg transition-all shadow-md disabled:opacity-50"
              style={{ fontWeight: 700 }}
            >
              はい
            </button>
          </div>
          {!complete && (
            <p className="text-xs text-gray-500 text-center mt-2">
              ログイン端末をすべて選択・入力すると「はい」を押せます
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
