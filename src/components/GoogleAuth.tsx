/**
 * Google 認証 (その他機能)
 *
 * 団体の共有 Google アカウントの 2段階認証コードを KENDAI WORKS で発行する。
 *   1. Google でログインすると確認コードを求められる
 *   2. この画面で「Googleアカウントにログインする」を押す
 *   3. 確認の窓でログイン端末を答え「記録してコードを表示」を押した時点で、日時とユーザー名を記録
 *      (管理者に通知が届く。ログインしたことのある人は名簿に残る)
 *   4. 認証コードが表示されるので Google に入力する
 *
 * Google が受け付けるコードは 30 秒ごとに変わる (Google 側の仕様で延長できない)。そのため
 * 記録から 1時間はこの画面が最新のコードを自動で表示し続ける (取り直しても記録は増えない)。
 *
 * - ログイン: メンバー全員
 * - 発行記録 (2週間で自動で消える)・名簿・セットアップキーの登録/解除: 管理者のみ
 * - PC: 発行記録は左に一覧・右に詳細。名簿は表
 */
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ChevronLeft,
  ChevronRight,
  Loader2,
  AlertTriangle,
  RefreshCw,
  KeyRound,
  Settings2,
  Copy,
  Check,
  LogIn,
  ShieldCheck,
  Monitor,
  Smartphone,
  X,
} from 'lucide-react';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { usePcLayout } from '../hooks/usePcLayout';
import { authedFetch } from '../utils/authedFetch';
import { projectId } from '../utils/supabase/info';
import { kwToast } from '../utils/kwToast';
import { PcPageHead, pcWide } from './PcPageHead';
import { ConfirmDialog } from './ConfirmDialog';
import { ScheduleSheet } from './scheduleShared';

export type GoogleAuthTab = 'login' | 'records' | 'roster' | 'settings';

interface GoogleAuthProps {
  organizationId: string;
  organizationName: string;
  currentUserRole: 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager';
  /** 通知から開いたときに最初に出すタブ (管理者のみ有効) */
  initialTab?: GoogleAuthTab;
  /** 設定状態が分かったとき (ホーム・メニューに出すかの判断に使う) */
  onConfiguredChange?: (configured: boolean) => void;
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

interface RosterEntry {
  userId: string;
  userName: string | null;
  firstLoginAt: string;
  lastLoginAt: string;
  lastLoginDevice: string | null;
  loginDevices: string[];
  loginCount: number;
  isMember: boolean;
}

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

// 確認の窓で回答する「ログイン端末」(Google にログインする端末)。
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
// 揃えておかないと、貼り付けた制御文字だけの入力で押せてしまいサーバーが 400 を返す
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

function formatDateTime(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (!isFinite(d.getTime())) return '';
  const sameYear = d.getFullYear() === new Date().getFullYear();
  const date = d.toLocaleDateString('ja-JP', sameYear
    ? { month: 'numeric', day: 'numeric', weekday: 'short' }
    : { year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short' });
  const time = d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
  return `${date} ${time}`;
}

function formatRemaining(sec: number): string {
  if (sec >= 60) return `${Math.ceil(sec / 60)}分`;
  return `${Math.max(0, sec)}秒`;
}

function recordState(r: LoginRecord): { label: string; tone: 'ok' | 'plain' } {
  if (r.active) return { label: `表示中 残り${formatRemaining(r.remainingSec)}`, tone: 'ok' };
  if (r.endedAt) return { label: '終了', tone: 'plain' };
  return { label: '期限切れ', tone: 'plain' };
}

async function readJson(r: Response): Promise<any> {
  return r.json().catch(() => ({}));
}

const rootBase: React.CSSProperties = { overflow: 'visible', minHeight: '100%', maxWidth: 672, margin: '0 auto', background: 'transparent' };
const spinBox: React.CSSProperties = { display: 'flex', justifyContent: 'center', padding: '40px 0', color: 'var(--kw-p)' };
const monoFont = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

export function GoogleAuth({
  organizationId,
  organizationName,
  currentUserRole,
  initialTab,
  onConfiguredChange,
  onBack,
}: GoogleAuthProps) {
  const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/google-login`;
  const isPc = usePcLayout();

  const [tab, setTab] = useState<GoogleAuthTab>(initialTab || 'login');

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
  // 確認の窓は閉じる動きの間も押せるため、二重送信 (記録が2件) を防ぐ
  const startingRef = useRef(false);
  // キーを再登録するたびに進める。再登録前に始まったコード取得の結果 (古いキーのコード) を捨てるため
  const keyVersionRef = useRef(0);

  // 発行記録 (管理者)
  const [records, setRecords] = useState<LoginRecord[]>([]);
  const [recordsLoading, setRecordsLoading] = useState(false);
  const [recordsLoaded, setRecordsLoaded] = useState(false);
  const [recordsError, setRecordsError] = useState<string | null>(null);
  const [recordsHasMore, setRecordsHasMore] = useState(false);
  const [recordsLoadingMore, setRecordsLoadingMore] = useState(false);
  const [openRecordId, setOpenRecordId] = useState<string | null>(null);

  // 名簿 (管理者)
  const [roster, setRoster] = useState<RosterEntry[]>([]);
  const [rosterLoading, setRosterLoading] = useState(false);
  const [rosterLoaded, setRosterLoaded] = useState(false);
  const [rosterError, setRosterError] = useState<string | null>(null);
  const [openRosterId, setOpenRosterId] = useState<string | null>(null);

  // セットアップ (管理者)
  const [showSetupForm, setShowSetupForm] = useState(false);
  const [secretInput, setSecretInput] = useState('');
  const [labelInput, setLabelInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  // ブラウザ標準のポップアップの代わりの確認の窓
  const [askShortKey, setAskShortKey] = useState<number | null>(null);
  const [askOverwrite, setAskOverwrite] = useState(false);
  const [askRemove, setAskRemove] = useState(false);

  const isAdmin = status ? status.isAdmin : currentUserRole === 'admin';
  // 管理者以外は「ログイン」だけ
  const view: GoogleAuthTab = isAdmin ? tab : 'login';

  const applyActiveLogin = (next: ActiveLogin | null) => {
    activeLoginRef.current = next;
    setActiveLogin(next);
  };

  const clearActiveLogin = (message: string | null) => {
    applyActiveLogin(null);
    setShownCode(null);
    setCodeError(null);
    setCopied(false);
    if (message) kwToast(message);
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
      setCodeError(null);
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
      onConfiguredChange?.(!!j.configured);
      // 1時間以内に記録したログインがあれば、押し直さずにコード表示を再開する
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
      if (!r.ok) throw new Error(j.error || '発行記録の取得に失敗しました');
      const list = (j.records || []) as LoginRecord[];
      setRecords(prev => (more ? [...prev, ...list] : list));
      setRecordsHasMore(!!j.hasMore);
      setRecordsLoaded(true);
      setRecordsError(null);
    } catch (e: any) {
      if (more) kwToast(e?.message || '発行記録の取得に失敗しました', 'error');
      else setRecordsError(e?.message || '発行記録の取得に失敗しました');
    } finally {
      setRecordsLoading(false);
      setRecordsLoadingMore(false);
    }
  };

  const loadRoster = async () => {
    setRosterLoading(true);
    try {
      const r = await authedFetch(`${apiBase}/roster`);
      const j = await readJson(r);
      if (!r.ok) throw new Error(j.error || '名簿の取得に失敗しました');
      setRoster((j.roster || []) as RosterEntry[]);
      setRosterLoaded(true);
      setRosterError(null);
    } catch (e: any) {
      setRosterError(e?.message || '名簿の取得に失敗しました');
    } finally {
      setRosterLoading(false);
    }
  };

  // 記録してコードを表示: ここでサーバーがログイン日時・ユーザー・ログイン端末を記録し、コードを返す
  const startLogin = async (device: DeviceAnswer) => {
    setConfirmOpen(false);
    if (startingRef.current || !isDeviceAnswerComplete(device)) return;
    startingRef.current = true;
    setStarting(true);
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
      setRecordsLoaded(false); // 管理者の一覧を次に開いたとき取り直す
      setRosterLoaded(false);
    } catch (e: any) {
      kwToast(e?.message || 'コードの表示に失敗しました', 'error');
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
      clearActiveLogin('コードの表示を終了しました');
      setRecordsLoaded(false);
    } catch (e: any) {
      kwToast(e?.message || '終了の処理に失敗しました', 'error');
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

  const normalizedSecret = () => secretInput.replace(/[\s-]/g, '').replace(/=+$/, '');

  // 保存の前の確認 (キーの長さ → 上書き) を順に行い、すべて通ったら保存する
  const requestSave = (skipLength = false, skipOverwrite = false) => {
    const normalized = normalizedSecret();
    if (!normalized) { kwToast('セットアップキーを入力してください', 'error'); return; }
    if (!/^[A-Za-z2-7]+$/.test(normalized)) {
      kwToast('セットアップキーに使えない文字が含まれています (英字 a〜z と数字 2〜7 のみ)', 'error');
      return;
    }
    if (!skipLength && normalized.length !== 32) { setAskShortKey(normalized.length); return; }
    if (!skipOverwrite && status?.configured) { setAskOverwrite(true); return; }
    saveSetup(normalized);
  };

  const saveSetup = async (normalized: string) => {
    setSaving(true);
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
      kwToast(`セットアップキーを保存しました (末尾: ${j.keyTail})`, 'info', 5000);
    } catch (e: any) {
      kwToast(e?.message || '保存に失敗しました', 'error');
    } finally {
      setSaving(false);
    }
  };

  const removeSetup = async () => {
    setAskRemove(false);
    setRemoving(true);
    try {
      const r = await authedFetch(`${apiBase}/setup`, { method: 'DELETE' });
      const j = await readJson(r);
      if (!r.ok) throw new Error(j.error || '解除に失敗しました');
      clearActiveLogin(null);
      await loadStatus();
      kwToast('Google認証の設定を解除しました');
    } catch (e: any) {
      kwToast(e?.message || '解除に失敗しました', 'error');
    } finally {
      setRemoving(false);
    }
  };

  useEffect(() => { loadStatus(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

  useEffect(() => {
    if (view === 'records' && !recordsLoaded && !recordsLoading) loadRecords();
    if (view === 'roster' && !rosterLoaded && !rosterLoading) loadRoster();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, recordsLoaded, rosterLoaded]);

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
      clearActiveLogin('コードの表示期限 (1時間) が終了しました');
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
  const openRecord = records.find(r => r.id === openRecordId) || null;
  const openRoster = roster.find(r => r.userId === openRosterId) || null;
  const splitRecords = isPc && view === 'records';
  const root = isPc ? { ...pcWide(rootBase, splitRecords ? 1240 : 1040), margin: 0 } : rootBase;

  const subLine = statusLoading
    ? '確認中...'
    : !status
      ? '読み込みに失敗しました'
      : status.configured
        ? `${organizationName} の Google アカウント${status.label ? ` (${status.label})` : ''}`
        : '未設定';

  const tabs: { id: GoogleAuthTab; label: string }[] = [
    { id: 'login', label: 'ログイン' },
    { id: 'records', label: '発行記録' },
    { id: 'roster', label: '名簿' },
    { id: 'settings', label: '設定' },
  ];

  // ===== ログイン (全員) =====
  const loginView = !status?.configured ? (
    <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', padding: '36px 20px' }}>
      <span className="kw-ic" style={{ width: 56, height: 56 }}><KeyRound /></span>
      <b style={{ fontSize: 17 }}>Google認証はまだ設定されていません</b>
      {isAdmin ? (
        <>
          <p className="kw-sub" style={{ fontSize: 14 }}>
            団体の Google アカウントに2段階認証を設定し、セットアップキーを登録すると、ここでコードを表示できます。
          </p>
          <button onClick={() => setTab('settings')} className="kw-btn is-primary is-sm"><Settings2 />設定を始める</button>
        </>
      ) : (
        <p className="kw-sub" style={{ fontSize: 14 }}>設定は管理者が行います。団体の管理者に依頼してください。</p>
      )}
    </div>
  ) : activeLogin ? (
    <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', maxWidth: isPc ? 560 : undefined }}>
      <p className="kw-sub" style={{ fontSize: 14 }}>Google の確認コードの欄に、この6桁を入力してください</p>
      {codeFresh ? (
        <div
          aria-live="polite"
          style={{ fontSize: 44, fontWeight: 700, letterSpacing: 8, lineHeight: 1.2, fontVariantNumeric: 'tabular-nums', fontFamily: monoFont, color: 'var(--kw-text)' }}
        >
          {shownCode!.value.slice(0, 3)} {shownCode!.value.slice(3)}
        </div>
      ) : (
        <div className="kw-sub" style={{ display: 'flex', alignItems: 'center', gap: 8, height: 53 }}>
          <Loader2 className="animate-spin" style={{ width: 20, height: 20 }} />最新のコードを取得しています
        </div>
      )}
      {/* 次のコードまでの残り時間 */}
      <div style={{ width: '100%', height: 6, borderRadius: 3, background: 'var(--kw-fill)', overflow: 'hidden' }} aria-hidden="true">
        <div
          style={{
            height: '100%',
            borderRadius: 3,
            width: `${codeFresh ? Math.min(100, (codeSecondsLeft / 30) * 100) : 0}%`,
            background: codeSecondsLeft > 7 ? 'var(--kw-p)' : 'var(--kw-wait)',
            transition: 'width 1s linear',
          }}
        />
      </div>
      <p className="kw-sub">
        {codeFresh ? `あと ${codeSecondsLeft} 秒で次のコードに変わります` : 'コードを更新しています'}
        {codeError ? '' : ` ・ 表示できるのは残り${formatRemaining(loginSecondsLeft)}`}
      </p>
      {codeError && <p style={{ fontSize: 13, color: 'var(--kw-ng)', overflowWrap: 'anywhere' }}>{codeError} (数秒後に自動で再試行します)</p>}
      <div style={{ display: 'flex', gap: 10, width: '100%', flexWrap: 'wrap' }}>
        <button onClick={copyCode} disabled={!codeFresh} className="kw-btn is-tonal is-sm" style={{ flex: '1 1 200px' }}>
          {copied ? <Check /> : <Copy />}{copied ? 'コピーしました' : 'コードをコピー'}
        </button>
        <button onClick={endLogin} disabled={ending} className="kw-btn is-secondary is-sm" style={{ flex: '1 1 200px' }}>
          {ending ? <Loader2 className="animate-spin" /> : <X />}表示を終了する
        </button>
      </div>
      <p className="kw-sub" style={{ fontSize: 12 }}>記録から1時間は、この画面を開けば最新のコードが出ます。</p>
    </div>
  ) : (
    <div className="kw-card" style={{ maxWidth: isPc ? 560 : undefined }}>
      <div>
        <b style={{ fontSize: 17 }}>Google で確認コードを求められたら</b>
        <p className="kw-sub" style={{ fontSize: 14, marginTop: 6 }}>
          団体の Google アカウントでログインし、確認コードを求められたら下のボタンを押してください。
        </p>
      </div>
      <button onClick={() => setConfirmOpen(true)} disabled={starting} className="kw-btn is-primary is-block">
        {starting ? <Loader2 className="animate-spin" /> : <LogIn />}Googleアカウントにログインする
      </button>
      <p className="kw-sub" style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 12 }}>
        <ShieldCheck style={{ width: 16, height: 16, flex: 'none', marginTop: 1 }} />
        <span>押すと、日時・氏名・ログイン端末と、この端末の IP アドレス・ブラウザの情報が記録され、管理者に通知が届きます。IP アドレスとブラウザの情報は2週間で消えます。</span>
      </p>
    </div>
  );

  // ===== 発行記録 (管理者) =====
  const recordRows = (
    <div className="kw-group kw-swap">
      {records.map(r => {
        const st = recordState(r);
        const selected = isPc && r.id === openRecordId;
        return (
          <button
            key={r.id}
            type="button"
            className="kw-row"
            aria-current={selected ? 'true' : undefined}
            onClick={() => setOpenRecordId(r.id)}
            style={{ width: '100%', textAlign: 'left', ...(selected ? { background: 'var(--kw-p-soft)', boxShadow: 'inset 3px 0 0 var(--kw-p)' } : {}) }}
          >
            <span className="kw-row-main">
              <b className="kw-ellip">{r.userName || '不明なユーザー'}</b>
              <span className="kw-ellip kw-num">{formatDateTime(r.createdAt)} ・ {r.loginDevice || 'ログイン端末は未回答'}</span>
            </span>
            {st.tone === 'ok' && <span className="kw-pill is-ok">{st.label}</span>}
            {!isPc && <ChevronRight className="kw-chev" />}
          </button>
        );
      })}
    </div>
  );

  const recordsView = (
    <>
      <div className="kw-sec-h">
        <p className="kw-hint" style={{ padding: 0, flex: 1 }}>コードを表示した記録です。IP アドレスなどを含むため2週間で自動で消えます。</p>
        <button type="button" className="kw-btn is-text is-sub" onClick={() => loadRecords(false)} disabled={recordsLoading} style={{ flex: 'none' }}>
          <RefreshCw className={recordsLoading ? 'animate-spin' : ''} />更新
        </button>
      </div>
      {recordsLoading && records.length === 0 ? (
        <div style={spinBox}><Loader2 className="animate-spin" /></div>
      ) : recordsError ? (
        <div className="kw-note"><AlertTriangle />{recordsError}</div>
      ) : records.length === 0 ? (
        <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', padding: '36px 20px' }}>
          <p className="kw-sub" style={{ fontSize: 15 }}>この2週間の発行記録はありません</p>
        </div>
      ) : (
        <>
          {recordRows}
          {recordsHasMore && (
            <button type="button" className="kw-btn is-secondary is-sm is-block" onClick={() => loadRecords(true)} disabled={recordsLoadingMore}>
              {recordsLoadingMore && <Loader2 className="animate-spin" />}さらに読み込む
            </button>
          )}
        </>
      )}
    </>
  );

  const recordDetail = (r: LoginRecord) => {
    const st = recordState(r);
    const items: [string, React.ReactNode][] = [
      ['ログイン日時', formatDateTime(r.createdAt)],
      ['ユーザー', r.userName || '不明なユーザー'],
      ['ログイン端末', r.loginDevice || '未回答'],
      ['コードを表示した端末', deviceLabel(r.userAgent)],
      ['IP アドレス', r.ip ? <span style={{ wordBreak: 'break-all', fontFamily: monoFont, fontSize: 14 }}>{r.ip}</span> : '不明'],
      ['最後にコードを表示', formatDateTime(r.lastCodeAt) || '-'],
      ['状態', r.endedAt ? `${st.label} (${formatDateTime(r.endedAt)})` : st.label],
    ];
    return (
      <>
        <div className="kw-group">
          {items.map(([k, v]) => (
            <div key={k} className="kw-row" style={{ minHeight: 52, alignItems: 'flex-start' }}>
              <span className="kw-sub" style={{ width: 132, flex: 'none', fontSize: 13, paddingTop: 2 }}>{k}</span>
              <span style={{ flex: 1, minWidth: 0, fontSize: 15, overflowWrap: 'anywhere' }}>{v}</span>
            </div>
          ))}
        </div>
        <p className="kw-hint">「ログイン端末」は本人の回答です。Google アカウントの「セキュリティ」のログイン履歴と照らし合わせると、誰のログインかを確かめられます。</p>
      </>
    );
  };

  // ===== 名簿 (管理者) =====
  const rosterView = (
    <>
      <div className="kw-sec-h">
        <p className="kw-hint" style={{ padding: 0, flex: 1 }}>ログインしたことのあるメンバーです。この名簿は消えずに残ります。</p>
        <button type="button" className="kw-btn is-text is-sub" onClick={loadRoster} disabled={rosterLoading} style={{ flex: 'none' }}>
          <RefreshCw className={rosterLoading ? 'animate-spin' : ''} />更新
        </button>
      </div>
      {rosterLoading && roster.length === 0 ? (
        <div style={spinBox}><Loader2 className="animate-spin" /></div>
      ) : rosterError ? (
        <div className="kw-note"><AlertTriangle />{rosterError}</div>
      ) : roster.length === 0 ? (
        <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', padding: '36px 20px' }}>
          <p className="kw-sub" style={{ fontSize: 15 }}>まだ誰もログインしていません</p>
        </div>
      ) : isPc ? (
        <div className="kw-card kw-swap" style={{ padding: 0, overflow: 'visible' }}>
          <table className="pc-tbl">
            <thead>
              <tr>
                <th>氏名</th>
                <th>最後のログイン</th>
                <th>最後のログイン端末</th>
                <th>初めてのログイン</th>
                <th style={{ textAlign: 'right' }}>回数</th>
              </tr>
            </thead>
            <tbody>
              {roster.map(m => (
                <tr key={m.userId} onClick={() => setOpenRosterId(m.userId)}>
                  <td>
                    <b style={{ fontWeight: 600 }}>{m.userName || '不明なユーザー'}</b>
                    {!m.isMember && <span className="kw-pill" style={{ marginLeft: 8 }}>退会済み</span>}
                  </td>
                  <td className="kw-num">{formatDateTime(m.lastLoginAt)}</td>
                  <td style={{ overflowWrap: 'anywhere' }}>{m.lastLoginDevice || '未回答'}</td>
                  <td className="kw-num kw-sub" style={{ fontSize: 14 }}>{formatDateTime(m.firstLoginAt)}</td>
                  <td className="kw-num" style={{ textAlign: 'right' }}>{m.loginCount}回</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="kw-group kw-swap">
          {roster.map(m => (
            <button key={m.userId} type="button" className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => setOpenRosterId(m.userId)}>
              <span className="kw-row-main">
                <b className="kw-ellip">{m.userName || '不明なユーザー'}</b>
                <span className="kw-ellip kw-num">最後 {formatDateTime(m.lastLoginAt)} ・ {m.lastLoginDevice || '未回答'}</span>
              </span>
              {!m.isMember ? <span className="kw-pill">退会済み</span> : <span className="kw-pill kw-num">{m.loginCount}回</span>}
              <ChevronRight className="kw-chev" />
            </button>
          ))}
        </div>
      )}
    </>
  );

  // ===== 設定 (管理者) =====
  const settingsView = status?.configured && !showSetupForm ? (
    <div className="kw-card" style={{ maxWidth: isPc ? 640 : undefined }}>
      <div>
        <b style={{ fontSize: 17 }}>現在の設定</b>
        <p style={{ fontSize: 15, marginTop: 6, overflowWrap: 'anywhere' }}>
          セットアップキー登録済み{status.keyTail ? ` (末尾: ${status.keyTail})` : ''}
        </p>
        {status.label && <p className="kw-sub" style={{ fontSize: 14, overflowWrap: 'anywhere' }}>{status.label}</p>}
        {status.updatedAt && <p className="kw-sub" style={{ fontSize: 12, marginTop: 2 }}>最終更新: {formatDateTime(status.updatedAt)}</p>}
      </div>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
        <button
          onClick={() => { setLabelInput(status.label || ''); setShowSetupForm(true); }}
          className="kw-btn is-secondary is-sm"
          style={{ flex: '1 1 200px' }}
        >
          <Settings2 />キーを登録し直す
        </button>
        <button onClick={() => setAskRemove(true)} disabled={removing} className="kw-btn is-danger is-sm" style={{ flex: '1 1 200px' }}>
          {removing ? <Loader2 className="animate-spin" /> : <AlertTriangle />}設定を解除する
        </button>
      </div>
      <p className="kw-sub" style={{ fontSize: 12 }}>
        Google に「このコードは無効です」と出る場合は、Google 側のキーと登録したキーが違います。Google 側で認証システムを設定し直し、新しいキーを登録してください。
      </p>
    </div>
  ) : (
    <div className="kw-card" style={{ maxWidth: isPc ? 640 : undefined }}>
      <b style={{ fontSize: 17 }}>セットアップキーの登録</b>
      <ol style={{ display: 'flex', flexDirection: 'column', gap: 10, background: 'var(--kw-soft)', borderRadius: 'var(--kw-r-in)', padding: 16 }}>
        {[
          '団体の Google アカウントで「Google アカウントを管理 → セキュリティ → 2段階認証プロセス」を開き、「認証システム」を追加する (既にある場合は一度削除してから追加し直す)',
          'QR コードの画面で「スキャンできない場合」を押し、英数字のセットアップキーをコピーする。この画面は開いたままにする (開き直すとキーが変わります)',
          'コピーしたキーを下の欄に貼り付けて「保存する」を押す',
          '「ログイン」で「Googleアカウントにログインする」を押し、表示された6桁を Google の確認欄に入力する',
          'Google のバックアップコードを控え、管理者が安全な場所に保管する (緊急時のログイン用)',
        ].map((step, i) => (
          <li key={i} style={{ display: 'flex', gap: 10, alignItems: 'flex-start', fontSize: 13 }}>
            <span className="kw-num" style={{ flex: 'none', width: 20, height: 20, borderRadius: 10, display: 'grid', placeItems: 'center', fontSize: 11, fontWeight: 700, background: 'var(--kw-p-soft)', color: 'var(--kw-p)' }}>{i + 1}</span>
            <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{step}</span>
          </li>
        ))}
      </ol>
      <div className="kw-field">
        <label htmlFor="google-auth-secret">セットアップキー (必須)</label>
        <input
          id="google-auth-secret"
          className="kw-input"
          type="text"
          value={secretInput}
          onChange={(e) => setSecretInput(e.target.value)}
          placeholder="例: abcd efgh ijkl mnop qrst uvwx yz23 4567"
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          style={{ fontFamily: monoFont, fontSize: 16 }}
        />
      </div>
      <div className="kw-field">
        <label htmlFor="google-auth-label">Google アカウントのアドレス (任意・表示用)</label>
        <input
          id="google-auth-label"
          className="kw-input"
          type="text"
          value={labelInput}
          onChange={(e) => setLabelInput(e.target.value)}
          placeholder="例: example@gmail.com"
          autoComplete="off"
          autoCapitalize="off"
          style={{ fontSize: 16 }}
        />
      </div>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
        {status?.configured && (
          <button onClick={() => { setShowSetupForm(false); setSecretInput(''); }} className="kw-btn is-secondary is-sm" style={{ flex: '1 1 160px' }}>
            キャンセル
          </button>
        )}
        <button onClick={() => requestSave()} disabled={saving || !secretInput.trim()} className="kw-btn is-primary is-sm" style={{ flex: '1 1 160px' }}>
          {saving ? <Loader2 className="animate-spin" /> : <Check />}保存する
        </button>
      </div>
      <p className="kw-sub" style={{ fontSize: 12 }}>
        セットアップキーはコードの計算にだけ使い、保存後は表示しません (照合用に末尾4文字だけ出します)。
      </p>
    </div>
  );

  return (
    <div className={`kw kw-enter${splitRecords ? ' pc-split' : ''}`} style={root}>
      {isPc ? (
        <PcPageHead title="Google認証" />
      ) : (
        <header className="kw-top is-sub">
          <button className="kw-icon-btn" aria-label="戻る" onClick={onBack}><ChevronLeft /></button>
          <h1>Google認証</h1>
          <span className="kw-top-space" />
        </header>
      )}
      <main className="kw-body" style={{ gap: 14, paddingTop: isPc ? 0 : 4 }}>
        <p className="kw-sub" style={{ fontSize: 14, padding: '0 4px', overflowWrap: 'anywhere', marginTop: isPc ? -8 : 0 }}>{subLine}</p>

        {isAdmin && !statusLoading && status && (
          <div className="kw-seg" role="tablist" aria-label="Google認証の画面" style={{ maxWidth: 560 }}>
            {tabs.map(t => (
              <button key={t.id} type="button" role="tab" aria-selected={view === t.id} className={view === t.id ? 'is-on' : ''} onClick={() => setTab(t.id)}>
                {t.label}
              </button>
            ))}
          </div>
        )}

        {statusLoading ? (
          <div style={spinBox}><Loader2 className="animate-spin" /></div>
        ) : !status ? (
          /* 取得失敗は「未設定」と区別する (未設定と誤表示すると、管理者が警告なしでキーを上書きできてしまう) */
          <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', padding: '36px 20px' }}>
            <span className="kw-ic is-ng" style={{ width: 56, height: 56 }}><AlertTriangle /></span>
            <b style={{ fontSize: 17 }}>設定状態を読み込めませんでした</b>
            <p className="kw-sub" style={{ fontSize: 14, overflowWrap: 'anywhere' }}>{statusError || '通信状態を確認して、もう一度お試しください。'}</p>
            <button onClick={retryStatus} className="kw-btn is-secondary is-sm"><RefreshCw />再読み込み</button>
          </div>
        ) : (
          <div className="kw-swap" key={view} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            {view === 'login' && loginView}
            {view === 'records' && recordsView}
            {view === 'roster' && rosterView}
            {view === 'settings' && settingsView}
          </div>
        )}
      </main>

      {/* PC の発行記録: 右に選んだ記録の詳細 */}
      {splitRecords && status && createPortal(
        openRecord ? (
          <div className="kw pc-pane" key={openRecord.id} style={{ display: 'flex', flexDirection: 'column' }}>
            <div className="pc-pane-head">
              <button type="button" className="pc-acc-back" style={{ margin: 0 }} onClick={() => setOpenRecordId(null)}><X />閉じる</button>
            </div>
            <main className="kw-body kw-swap" style={{ gap: 14, overflowY: 'auto', minHeight: 0, flex: 1, paddingTop: 4, maxWidth: 720, width: '100%' }}>
              <h2 style={{ fontSize: 22, fontWeight: 700, padding: '0 4px' }}>{openRecord.userName || '不明なユーザー'} さんのログイン</h2>
              {recordDetail(openRecord)}
            </main>
          </div>
        ) : (
          <div className="kw pc-pane is-empty">記録を選ぶと、ここに詳しい内容が出ます</div>
        ),
        document.body,
      )}

      {/* スマホの発行記録の詳細 */}
      {!isPc && (
        <ScheduleSheet open={!!openRecord && view === 'records'} onClose={() => setOpenRecordId(null)} title={openRecord ? `${openRecord.userName || '不明なユーザー'} さんのログイン` : ''}>
          {openRecord && recordDetail(openRecord)}
        </ScheduleSheet>
      )}

      {/* 名簿の1人 (スマホ・PC とも下から/中央に出す) */}
      <ScheduleSheet open={!!openRoster && view === 'roster'} onClose={() => setOpenRosterId(null)} title={openRoster ? (openRoster.userName || '不明なユーザー') : ''}>
        {openRoster && (
          <>
            <div className="kw-group">
              {([
                ['最後のログイン', formatDateTime(openRoster.lastLoginAt)],
                ['初めてのログイン', formatDateTime(openRoster.firstLoginAt)],
                ['回数', `${openRoster.loginCount}回`],
                ['所属', openRoster.isMember ? 'メンバー' : '退会済み'],
              ] as [string, string][]).map(([k, v]) => (
                <div key={k} className="kw-row" style={{ minHeight: 52 }}>
                  <span className="kw-sub" style={{ width: 120, flex: 'none', fontSize: 13 }}>{k}</span>
                  <span className="kw-num" style={{ flex: 1, minWidth: 0, fontSize: 15 }}>{v}</span>
                </div>
              ))}
            </div>
            <div className="kw-label">使ったログイン端末 (新しい順)</div>
            <div className="kw-group">
              {openRoster.loginDevices.length === 0 ? (
                <div className="kw-row" style={{ minHeight: 52 }}><span className="kw-sub">未回答</span></div>
              ) : openRoster.loginDevices.map(d => (
                <div key={d} className="kw-row" style={{ minHeight: 52 }}>
                  <span className="kw-ic">{d.startsWith('スマホ') ? <Smartphone /> : <Monitor />}</span>
                  <span style={{ flex: 1, minWidth: 0, fontSize: 15, overflowWrap: 'anywhere' }}>{d}</span>
                </div>
              ))}
            </div>
          </>
        )}
      </ScheduleSheet>

      <LoginConfirmDialog isOpen={confirmOpen} onConfirm={startLogin} onCancel={() => setConfirmOpen(false)} />

      <ConfirmDialog
        isOpen={askShortKey !== null}
        title="キーの長さを確認してください"
        message={`入力されたキーは ${askShortKey ?? 0} 文字です。Google のセットアップキーは通常 32 文字 (4文字×8組) です。コピー漏れがないか確かめてください。`}
        confirmText="このまま保存"
        cancelText="入力に戻る"
        onConfirm={() => { setAskShortKey(null); requestSave(true); }}
        onCancel={() => setAskShortKey(null)}
      />
      <ConfirmDialog
        isOpen={askOverwrite}
        title="登録済みのキーを上書きしますか"
        message={'Google 側で認証システムを設定し直していない場合、古いキーは元に戻せず、誰もログインできなくなります。Google で新しいキーを表示した直後のときだけ続けてください。'}
        confirmText="上書きする"
        cancelText="やめる"
        danger
        onConfirm={() => { setAskOverwrite(false); requestSave(true, true); }}
        onCancel={() => setAskOverwrite(false)}
      />
      <ConfirmDialog
        isOpen={askRemove}
        title="Google認証の設定を解除しますか"
        message={'Google 側の認証システムが有効なまま解除すると、コードを出せなくなり誰もログインできなくなります。先に Google 側で認証システムを削除するか、バックアップコードを確保してください。発行記録と名簿は残ります。'}
        confirmText="解除する"
        cancelText="やめる"
        danger
        onConfirm={removeSetup}
        onCancel={() => setAskRemove(false)}
      />
    </div>
  );
}

// 選択肢の並び。押下状態のボタン (aria-pressed) として扱い、Tab と Enter/Space で操作する
function ChoiceGroup<T extends string>({
  label, options, value, onChange,
}: {
  label: string;
  options: { value: T; label: string; icon?: any }[];
  value: T | '';
  onChange: (v: T) => void;
}) {
  return (
    <div className="kw-field" style={{ gap: 6 }}>
      <span className="kw-label">{label}</span>
      <div className="kw-chips is-outline" role="group" aria-label={label}>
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
              className={`kw-chip${selected ? ' is-on' : ''}`}
            >
              {Icon && <Icon style={{ width: 16, height: 16 }} />}
              {o.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

// ログインの確認の窓。「ログイン端末」をすべて選択・入力するまで「記録してコードを表示」は押せない。
// 祖先の重なり順や PC の枠に左右されないよう body 直下に出す
function LoginConfirmDialog({
  isOpen, onConfirm, onCancel,
}: {
  isOpen: boolean;
  onConfirm: (device: DeviceAnswer) => void;
  onCancel: () => void;
}) {
  const [answer, setAnswer] = useState<DeviceAnswer>(EMPTY_DEVICE_ANSWER);
  // 閉じる動きの間も押せるため、押した後は無効にする
  const [submitted, setSubmitted] = useState(false);
  const { render, closing, requestClose } = useAnimatedModal(isOpen, onCancel);

  // 開くたびに回答をやり直させる (前回の端末のまま押させない)
  useEffect(() => {
    if (isOpen) {
      setAnswer(EMPTY_DEVICE_ANSWER);
      setSubmitted(false);
    }
  }, [isOpen]);

  if (!render) return null;
  const complete = isDeviceAnswerComplete(answer);

  return createPortal(
    <div
      className={`kw${closing ? ' is-closing' : ''}`}
      style={{ position: 'fixed', inset: 0, zIndex: 1100, background: 'transparent', display: 'grid', placeItems: 'center', padding: 16 }}
    >
      <button className="kw-scrim" aria-label="やめる" onClick={requestClose} />
      <div
        className="kw-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="google-login-confirm-title"
        style={{ position: 'relative', width: '100%', maxWidth: 440, maxHeight: '90vh', overflowY: 'auto', background: 'var(--kw-surface)', borderRadius: 24, padding: '24px 20px 20px', display: 'flex', flexDirection: 'column', gap: 14 }}
      >
        <div>
          <b id="google-login-confirm-title" style={{ fontSize: 18 }}>ログインの記録を残します</b>
          <p className="kw-sub" style={{ fontSize: 14, marginTop: 6 }}>
            Google にログインする端末を選んでください。日時・氏名・端末が記録され、管理者に通知が届きます。
          </p>
        </div>

        <ChoiceGroup
          label="ログインする端末"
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
          <div className="kw-field">
            <label htmlFor="google-login-browser-other">ブラウザ名</label>
            <input
              id="google-login-browser-other"
              className="kw-input"
              type="text"
              value={answer.browserOther}
              onChange={(e) => setAnswer({ ...answer, browserOther: e.target.value })}
              placeholder="例: Firefox"
              maxLength={DEVICE_TEXT_MAX}
              autoComplete="off"
              style={{ fontSize: 16 }}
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
          <div className="kw-field">
            <label htmlFor="google-login-model">機種名</label>
            <input
              id="google-login-model"
              className="kw-input"
              type="text"
              value={answer.model}
              onChange={(e) => setAnswer({ ...answer, model: e.target.value })}
              placeholder={answer.os === 'iphone' ? '例: iPhone 15' : '例: Galaxy S23、Pixel 8'}
              maxLength={DEVICE_TEXT_MAX}
              autoComplete="off"
              style={{ fontSize: 16 }}
            />
          </div>
        )}

        <div style={{ display: 'flex', gap: 10, marginTop: 4 }}>
          <button type="button" className="kw-btn is-secondary" style={{ flex: 1, height: 48, padding: '0 12px' }} onClick={onCancel}>
            やめる
          </button>
          <button
            type="button"
            className="kw-btn is-primary"
            style={{ flex: 1.4, height: 48, padding: '0 12px' }}
            onClick={() => {
              if (!complete || submitted) return;
              setSubmitted(true);
              onConfirm(answer);
            }}
            disabled={!complete || submitted}
          >
            記録してコードを表示
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
