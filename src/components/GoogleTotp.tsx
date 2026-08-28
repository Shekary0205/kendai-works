/**
 * Google 2段階認証 (TOTP) ゲート (その他機能)
 *
 * 団体の共有 Google アカウントに 2段階認証 (認証システム方式) を設定し、
 * セットアップキーを KENDAI WORKS に登録する。以後 Google へのログインには
 * この画面で発行する 6桁コードが必須になり、発行のたびに「誰が・いつ・
 * どの端末/IP から」がサーバー側に記録される (= ログイン者を特定できる)。
 *
 * - コード発行: メンバー全員 (発行は全件ログに記録)
 * - 発行ログ閲覧 / セットアップキー登録・解除: 管理者のみ
 */
import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Loader2,
  AlertTriangle,
  RefreshCw,
  KeyRound,
  ShieldCheck,
  ClipboardList,
  Settings2,
  Copy,
  Check,
  Smartphone,
  Tablet,
  Monitor,
} from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';

interface GoogleTotpProps {
  organizationId: string;
  organizationName: string;
  currentUserRole: 'admin' | 'member' | 'accountant' | 'secretary';
  onBack: () => void;
}

interface TotpLog {
  id: string;
  userId: string;
  userName: string | null;
  ip: string | null;
  userAgent: string | null;
  createdAt: string;
  usedReportedAt: string | null;
}

// Google がアカウント宛に送るセキュリティ通知 (ログイン検知) の取込結果
interface LoginAlert {
  id: string;
  occurredAt: string | null;
  subject: string | null;
  snippet: string | null;
  matchedLogId: string | null;
  matchedUserName: string | null;
}

type TotpTab = 'code' | 'logs' | 'settings';

// user_agent から表示用の端末名を推定 (iOS では PWA と Safari の区別は不可)
function parseDevice(ua: string | null): { label: string; kind: 'phone' | 'tablet' | 'pc' } {
  const s = ua || '';
  let os = '不明な端末';
  let kind: 'phone' | 'tablet' | 'pc' = 'pc';
  if (/iPhone|iPod/i.test(s)) { os = 'iPhone'; kind = 'phone'; }
  else if (/iPad/i.test(s)) { os = 'iPad'; kind = 'tablet'; }
  else if (/Android/i.test(s)) {
    const mobile = /Mobile/i.test(s);
    os = mobile ? 'Android' : 'Android タブレット';
    kind = mobile ? 'phone' : 'tablet';
  }
  else if (/Windows/i.test(s)) os = 'Windows PC';
  else if (/Macintosh|Mac OS X/i.test(s)) os = 'Mac';
  else if (/Linux/i.test(s)) os = 'Linux PC';
  let browser = '';
  if (/EdgiOS\/|EdgA\/|Edg\//i.test(s)) browser = 'Edge';
  else if (/CriOS\//i.test(s)) browser = 'Chrome';
  else if (/FxiOS\//i.test(s)) browser = 'Firefox';
  else if (/SamsungBrowser\//i.test(s)) browser = 'Samsung Internet';
  else if (/Chrome\//i.test(s)) browser = 'Chrome';
  else if (/Firefox\//i.test(s)) browser = 'Firefox';
  else if (/Safari\//i.test(s)) browser = 'Safari';
  return { label: browser ? `${os}・${browser}` : os, kind };
}

export function GoogleTotp({
  organizationId,
  organizationName,
  currentUserRole,
  onBack,
}: GoogleTotpProps) {
  const supabase = createClient();
  const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;
  const isAdmin = currentUserRole === 'admin';

  const [tab, setTab] = useState<TotpTab>('code');
  const [error, setError] = useState<string | null>(null);

  // 設定状態
  const [statusLoading, setStatusLoading] = useState(true);
  const [configured, setConfigured] = useState(false);
  const [label, setLabel] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);

  // 発行済みコード (expiresIn は 1秒ごとにローカルでカウントダウン)
  const [issued, setIssued] = useState<{ code: string; expiresIn: number; logId: string | null; usedReported: boolean } | null>(null);
  const [issuing, setIssuing] = useState(false);
  const [copied, setCopied] = useState(false);
  const [reportingUsed, setReportingUsed] = useState(false);

  // 発行ログ (管理者)
  const [logs, setLogs] = useState<TotpLog[]>([]);
  const [alerts, setAlerts] = useState<LoginAlert[]>([]);
  const [scanError, setScanError] = useState<string | null>(null);
  const [gmailConnected, setGmailConnected] = useState(true);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsLoaded, setLogsLoaded] = useState(false);
  const [logsHasMore, setLogsHasMore] = useState(false);
  const [logsLoadingMore, setLogsLoadingMore] = useState(false);

  // 設定フォーム (管理者)
  const [secretInput, setSecretInput] = useState('');
  const [labelInput, setLabelInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [showSetupForm, setShowSetupForm] = useState(false);
  const [removing, setRemoving] = useState(false);

  const authedHeaders = async (): Promise<Record<string, string> | null> => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) return null;
    return { Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' };
  };

  const loadStatus = async () => {
    setStatusLoading(true);
    try {
      const headers = await authedHeaders();
      if (!headers) throw new Error('未ログイン');
      const r = await fetch(`${apiBase}/organizations/${organizationId}/totp/status`, { headers });
      const j = await r.json().catch(() => ({} as any));
      if (!r.ok) throw new Error(j.error || '取得に失敗しました');
      setConfigured(!!j.configured);
      setLabel(j.label || null);
      setUpdatedAt(j.updatedAt || null);
      setError(null);
    } catch (e: any) {
      setError(e?.message || 'エラーが発生しました');
    } finally {
      setStatusLoading(false);
    }
  };
  useEffect(() => { loadStatus(); /* eslint-disable-next-line */ }, []);

  // カウントダウン (0 になったらコードを消して再発行を促す)
  useEffect(() => {
    if (!issued || issued.expiresIn <= 0) return;
    const t = window.setInterval(() => {
      setIssued(prev => {
        if (!prev) return prev;
        return prev.expiresIn > 0 ? { ...prev, expiresIn: prev.expiresIn - 1 } : prev;
      });
    }, 1000);
    return () => window.clearInterval(t);
  }, [issued?.code]);

  // 期限切れ間際 (残り5秒以下) のコードを掴んだ場合の自動再発行タイマー
  const autoRenewTimer = useRef<number | null>(null);
  useEffect(() => () => {
    if (autoRenewTimer.current) window.clearTimeout(autoRenewTimer.current);
  }, []);

  const issueCode = async () => {
    setIssuing(true);
    setCopied(false);
    try {
      const headers = await authedHeaders();
      if (!headers) throw new Error('未ログイン');
      const r = await fetch(`${apiBase}/organizations/${organizationId}/totp/code`, {
        method: 'POST', headers,
      });
      const j = await r.json().catch(() => ({} as any));
      if (!r.ok) throw new Error(j.error || 'コードの発行に失敗しました');
      setIssued({ code: j.code, expiresIn: j.expiresIn, logId: j.logId || null, usedReported: false });
      setError(null);
      // 残りわずかなコードだった場合は期限切れ後に自動で取り直す
      // (再取得後は expiresIn がほぼ30秒になるためループはしない)
      if (typeof j.expiresIn === 'number' && j.expiresIn <= 5) {
        if (autoRenewTimer.current) window.clearTimeout(autoRenewTimer.current);
        autoRenewTimer.current = window.setTimeout(() => { issueCode(); }, (j.expiresIn + 1) * 1000);
      }
    } catch (e: any) {
      setError(e?.message || 'コードの発行に失敗しました');
    } finally {
      setIssuing(false);
    }
  };

  // 「このコードでログインした」の自己申告 (発行記録に used_reported_at が残る)
  const reportUsed = async () => {
    if (!issued?.logId || issued.usedReported) return;
    setReportingUsed(true);
    try {
      const headers = await authedHeaders();
      if (!headers) throw new Error('未ログイン');
      const r = await fetch(`${apiBase}/organizations/${organizationId}/totp/code/${issued.logId}/used`, {
        method: 'POST', headers,
      });
      const j = await r.json().catch(() => ({} as any));
      if (!r.ok) throw new Error(j.error || '記録に失敗しました');
      // 往復中に再発行された場合、新しいコードに誤って「記録済み」を付けない
      const reportedLogId = issued.logId;
      setIssued(prev => (prev && prev.logId === reportedLogId ? { ...prev, usedReported: true } : prev));
      setError(null);
    } catch (e: any) {
      setError(e?.message || '記録に失敗しました');
    } finally {
      setReportingUsed(false);
    }
  };

  const copyCode = async () => {
    if (!issued) return;
    try {
      await navigator.clipboard.writeText(issued.code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch { /* clipboard 非対応環境では無視 */ }
  };

  const loadLogs = async (more = false) => {
    if (more) setLogsLoadingMore(true);
    else setLogsLoading(true);
    try {
      const headers = await authedHeaders();
      if (!headers) throw new Error('未ログイン');
      const before = more && logs.length > 0 ? `&before=${encodeURIComponent(logs[logs.length - 1].createdAt)}` : '';
      const r = await fetch(`${apiBase}/organizations/${organizationId}/totp/logs?limit=50${before}`, { headers });
      const j = await r.json().catch(() => ({} as any));
      if (!r.ok) throw new Error(j.error || 'ログの取得に失敗しました');
      const list = (j.logs || []) as TotpLog[];
      setLogs(prev => (more ? [...prev, ...list] : list));
      setLogsHasMore(!!j.hasMore);
      if (!more) {
        setAlerts((j.alerts || []) as LoginAlert[]);
        setScanError(j.scanError || null);
        setGmailConnected(j.gmailConnected !== false);
      }
      setLogsLoaded(true);
      setError(null);
    } catch (e: any) {
      setError(e?.message || 'ログの取得に失敗しました');
    } finally {
      setLogsLoading(false);
      setLogsLoadingMore(false);
    }
  };
  useEffect(() => {
    if (tab === 'logs' && isAdmin && !logsLoaded) loadLogs();
    // eslint-disable-next-line
  }, [tab]);

  const saveSetup = async () => {
    const secret = secretInput.trim();
    if (!secret) { setError('セットアップキーを入力してください'); return; }
    // 稼働中のキーの上書きはロックアウトに直結するため強い警告を挟む
    if (configured) {
      const ok = window.confirm(
        '既に登録済みのセットアップキーを新しいキーで上書きします。\n\n' +
        '【重要】Google 側で認証システムの変更を同時に行っていない場合、古いキーは復元できないため、全メンバーが Google アカウントにログインできなくなる恐れがあります。\n' +
        'Google 側で新しいセットアップキーを発行した直後である場合のみ続行してください。\n\n' +
        '上書きしますか?',
      );
      if (!ok) return;
    }
    setSaving(true);
    try {
      const headers = await authedHeaders();
      if (!headers) throw new Error('未ログイン');
      const r = await fetch(`${apiBase}/organizations/${organizationId}/totp/setup`, {
        method: 'POST', headers,
        body: JSON.stringify({ secret, label: labelInput.trim() || null }),
      });
      const j = await r.json().catch(() => ({} as any));
      if (!r.ok) throw new Error(j.error || '保存に失敗しました');
      setSecretInput('');
      setShowSetupForm(false);
      // Google 側の有効化確認にすぐ使えるよう、返ってきたコードを表示してコードタブへ
      // (発行記録に失敗した場合 code は null で返るため、コードタブから発行し直す)
      setIssued(j.code ? { code: j.code, expiresIn: j.expiresIn, logId: j.logId || null, usedReported: false } : null);
      setTab('code');
      await loadStatus();
      setError(null);
    } catch (e: any) {
      setError(e?.message || '保存に失敗しました');
    } finally {
      setSaving(false);
    }
  };

  const removeSetup = async () => {
    const ok = window.confirm(
      '2段階認証の設定を解除します。\n\n' +
      '【重要】Google 側の2段階認証が有効なまま解除すると、コードが発行できず誰もログインできなくなります。\n' +
      '先に Google アカウント側で2段階認証を無効化 (またはバックアップコードを確保) してから解除してください。\n\n' +
      '本当に解除しますか?',
    );
    if (!ok) return;
    setRemoving(true);
    try {
      const headers = await authedHeaders();
      if (!headers) throw new Error('未ログイン');
      const r = await fetch(`${apiBase}/organizations/${organizationId}/totp`, {
        method: 'DELETE', headers,
      });
      const j = await r.json().catch(() => ({} as any));
      if (!r.ok) throw new Error(j.error || '解除に失敗しました');
      setIssued(null);
      await loadStatus();
      setError(null);
    } catch (e: any) {
      setError(e?.message || '解除に失敗しました');
    } finally {
      setRemoving(false);
    }
  };

  const tabs: { id: TotpTab; label: string; icon: any; adminOnly: boolean }[] = [
    { id: 'code', label: 'コード', icon: KeyRound, adminOnly: false },
    { id: 'logs', label: '発行ログ', icon: ClipboardList, adminOnly: true },
    { id: 'settings', label: '設定', icon: Settings2, adminOnly: true },
  ];
  const visibleTabs = tabs.filter(t => !t.adminOnly || isAdmin);
  const codeAlive = !!issued && issued.expiresIn > 0;
  // ログイン検知と突合済みの発行ログ id (行バッジ表示用)
  const matchedLogIds = new Set(alerts.filter(a => a.matchedLogId).map(a => a.matchedLogId as string));

  return (
    <div className="max-w-2xl mx-auto space-y-4 animate-view-enter">
      {/* ヘッダー */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <button
          onClick={onBack}
          className="flex items-center gap-2 text-gray-600 hover:text-gray-900 mb-4 transition-colors text-sm"
        >
          <ArrowLeft className="w-4 h-4" />
          ホームに戻る
        </button>
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 bg-green-100 rounded-lg flex items-center justify-center flex-shrink-0">
            <KeyRound className="w-5 h-5 text-green-600" />
          </div>
          <div className="min-w-0">
            <h2 className="text-gray-900">Google 2段階認証</h2>
            <p className="text-gray-500 text-xs truncate">
              {statusLoading ? '確認中...' : configured ? `設定済み${label ? ` (${label})` : ''}` : '未設定'}
            </p>
          </div>
        </div>
      </div>

      {error && (
        <div className="bg-red-50 border border-red-200 rounded-2xl p-4 flex items-start gap-3">
          <AlertTriangle className="w-5 h-5 text-red-600 flex-shrink-0 mt-0.5" />
          <div className="flex-1 text-sm text-red-800">{error}</div>
          <button onClick={() => setError(null)} className="text-xs text-red-600">×</button>
        </div>
      )}

      {/* タブ (管理者のみ複数表示) */}
      {visibleTabs.length > 1 && (
        <div className="bg-white rounded-xl border border-gray-200 p-1.5 flex items-center gap-1">
          {visibleTabs.map(t => {
            const Active = tab === t.id;
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                className={`flex-1 inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-sm transition-colors border ${
                  Active ? 'bg-green-50 text-green-700 border-green-200' : 'text-gray-600 hover:bg-gray-50'
                }`}
                style={{ fontWeight: Active ? 600 : 500, ...(Active ? {} : { borderColor: 'transparent' }) }}
              >
                <Icon className="w-4 h-4" />
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>
      )}

      {statusLoading ? (
        <div className="bg-white rounded-2xl shadow-lg p-12 flex items-center justify-center">
          <Loader2 className="w-6 h-6 animate-spin text-green-600" />
        </div>
      ) : (
        <>
          {/* ===== コード ===== */}
          {tab === 'code' && (
            !configured ? (
              <div className="bg-white rounded-2xl shadow-lg p-6 text-center">
                <KeyRound className="w-10 h-10 text-gray-300 mx-auto mb-3" />
                <h3 className="text-gray-900 mb-2">2段階認証はまだ設定されていません</h3>
                {isAdmin ? (
                  <>
                    <p className="text-sm text-gray-600 mb-4">
                      団体の Google アカウントに2段階認証を設定し、セットアップキーを登録すると、
                      ログイン用の6桁コードをこの画面で発行できるようになります。
                    </p>
                    <button
                      onClick={() => setTab('settings')}
                      className="inline-flex items-center gap-2 px-4 py-2 bg-green-500 text-white rounded-lg text-sm disabled:opacity-50"
                      style={{ fontWeight: 600 }}
                    >
                      <Settings2 className="w-4 h-4" />
                      設定を開始する
                    </button>
                  </>
                ) : (
                  <p className="text-xs text-gray-500">設定は管理者のみが行えます。団体管理者に依頼してください。</p>
                )}
              </div>
            ) : (
              <>
                <div className="bg-white rounded-2xl shadow-lg p-6 text-center">
                  <p className="text-sm text-gray-600 mb-4">
                    団体の Google アカウント{label ? ` (${label})` : ''} にログインする際、
                    パスワードの後に求められる「確認コード」です。
                  </p>
                  {codeAlive ? (
                    <>
                      <div
                        className="text-gray-900 mb-2"
                        style={{
                          fontSize: 42,
                          fontWeight: 700,
                          letterSpacing: 10,
                          fontVariantNumeric: 'tabular-nums',
                          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                        }}
                      >
                        {issued!.code.slice(0, 3)} {issued!.code.slice(3)}
                      </div>
                      {/* 残り時間バー */}
                      <div className="w-full bg-gray-100 rounded-full overflow-hidden mb-1" style={{ height: 6 }}>
                        <div
                          className="rounded-full"
                          style={{
                            height: 6,
                            width: `${Math.max(0, Math.min(100, (issued!.expiresIn / 30) * 100))}%`,
                            backgroundColor: issued!.expiresIn > 10 ? '#22c55e' : '#f59e0b',
                            transition: 'width 1s linear',
                          }}
                        />
                      </div>
                      <p className="text-xs text-gray-500 mb-4">残り {issued!.expiresIn} 秒</p>
                      <div className="flex items-center justify-center gap-2">
                        <button
                          onClick={copyCode}
                          className="inline-flex items-center gap-2 px-4 py-2 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-lg text-sm"
                          style={{ fontWeight: 600 }}
                        >
                          {copied ? <Check className="w-4 h-4 text-green-600" /> : <Copy className="w-4 h-4" />}
                          {copied ? 'コピーしました' : 'コピー'}
                        </button>
                        <button
                          onClick={issueCode}
                          disabled={issuing}
                          className="inline-flex items-center gap-2 px-4 py-2 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-lg text-sm disabled:opacity-50"
                          style={{ fontWeight: 600 }}
                        >
                          <RefreshCw className={`w-4 h-4 ${issuing ? 'animate-spin' : ''}`} />
                          再発行
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      {issued && (
                        <p className="text-xs text-gray-400 mb-3">コードの有効期限が切れました</p>
                      )}
                      <button
                        onClick={issueCode}
                        disabled={issuing}
                        className="w-full inline-flex items-center justify-center gap-2 px-4 py-3 bg-green-500 text-white rounded-lg text-sm disabled:opacity-50"
                        style={{ fontWeight: 600 }}
                      >
                        {issuing ? <Loader2 className="w-4 h-4 animate-spin" /> : <KeyRound className="w-4 h-4" />}
                        コードを発行
                      </button>
                    </>
                  )}
                  {/* ログイン完了の自己申告 (期限切れ後もログイン中の可能性があるため表示し続ける) */}
                  {issued?.logId && (
                    <div className="mt-4">
                      {issued.usedReported ? (
                        <p className="text-xs text-green-700 inline-flex items-center gap-1" style={{ fontWeight: 600 }}>
                          <Check className="w-4 h-4" />
                          ログインを記録しました
                        </p>
                      ) : (
                        <>
                          <button
                            onClick={reportUsed}
                            disabled={reportingUsed}
                            className="w-full inline-flex items-center justify-center gap-2 px-4 py-2 bg-blue-50 text-blue-700 border border-blue-200 rounded-lg text-sm disabled:opacity-50"
                            style={{ fontWeight: 600 }}
                          >
                            {reportingUsed ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
                            このコードでログインした (記録する)
                          </button>
                          <p className="text-xs text-gray-400 mt-1">
                            Google へのログインが完了したらタップしてください。発行記録に「ログイン報告」が残ります。
                          </p>
                        </>
                      )}
                    </div>
                  )}
                </div>
                <div className="bg-blue-50 border border-blue-200 rounded-2xl p-4 flex items-start gap-3">
                  <ShieldCheck className="w-5 h-5 text-blue-600 flex-shrink-0 mt-0.5" />
                  <p className="flex-1 text-xs text-blue-800">
                    コードの発行は、発行した人・日時・端末・IP がすべて記録されます。
                    記録は管理者が「発行ログ」で確認でき、Google アカウントへのログインが誰によるものかを特定するために使われます。
                  </p>
                </div>
              </>
            )
          )}

          {/* ===== 発行ログ (管理者) ===== */}
          {tab === 'logs' && isAdmin && (
            <>
            <div className="bg-white rounded-2xl shadow-lg overflow-hidden">
              <div className="px-4 sm:px-6 py-3 border-b border-gray-100 flex items-center justify-between">
                <h3 className="text-gray-900">コード発行ログ</h3>
                <button
                  onClick={() => loadLogs(false)}
                  disabled={logsLoading}
                  className="p-2 text-gray-600 hover:bg-gray-100 rounded-lg disabled:opacity-50"
                  title="再読み込み"
                >
                  <RefreshCw className={`w-4 h-4 ${logsLoading ? 'animate-spin' : ''}`} />
                </button>
              </div>
              <p className="px-4 sm:px-6 py-2 text-xs text-gray-500 bg-gray-50 border-b border-gray-100">
                コードが発行された記録です。Google の「デバイスとアクティビティ」画面のログイン日時と突き合わせることで、誰がログインしたか特定できます。
              </p>
              {logsLoading ? (
                <div className="py-12 flex items-center justify-center">
                  <Loader2 className="w-6 h-6 animate-spin text-green-600" />
                </div>
              ) : logs.length === 0 ? (
                <div className="py-12 text-center text-sm text-gray-500">まだ発行記録がありません</div>
              ) : (
                <>
                  <ul>
                    {logs.map((l, i) => {
                      const d = parseDevice(l.userAgent);
                      const Icon = d.kind === 'phone' ? Smartphone : d.kind === 'tablet' ? Tablet : Monitor;
                      const dt = new Date(l.createdAt);
                      const dtStr = isFinite(dt.getTime())
                        ? dt.toLocaleString('ja-JP', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
                        : '';
                      return (
                        <li key={l.id} className={`px-4 sm:px-6 py-3 flex items-start gap-3 ${i === 0 ? '' : 'border-t border-gray-100'}`}>
                          <div className="w-8 h-8 bg-gray-100 rounded-full flex items-center justify-center flex-shrink-0">
                            <Icon className="w-4 h-4 text-gray-600" />
                          </div>
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center justify-between gap-2">
                              <p className="text-sm text-gray-900 truncate" style={{ fontWeight: 600 }}>
                                {l.userName || '不明なユーザー'}
                              </p>
                              <span className="text-xs text-gray-400 flex-shrink-0 whitespace-nowrap">{dtStr}</span>
                            </div>
                            <p className="text-xs text-gray-500 mt-0.5">
                              {d.label}{l.ip ? ` ・ IP: ${l.ip}` : ''}
                            </p>
                            {(l.usedReportedAt || matchedLogIds.has(l.id)) && (
                              <div className="flex items-center gap-1 mt-1 flex-wrap">
                                {l.usedReportedAt && (
                                  <span className="text-xs px-2 py-1 bg-green-100 text-green-700 rounded-full" style={{ fontWeight: 600 }}>
                                    ログイン報告あり
                                  </span>
                                )}
                                {matchedLogIds.has(l.id) && (
                                  <span className="text-xs px-2 py-1 bg-blue-100 text-blue-700 rounded-full" style={{ fontWeight: 600 }}>
                                    ログイン検知
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                  {logsHasMore && (
                    <div className="px-4 sm:px-6 py-3 border-t border-gray-100">
                      <button
                        onClick={() => loadLogs(true)}
                        disabled={logsLoadingMore}
                        className="w-full inline-flex items-center justify-center gap-2 py-2 text-sm text-gray-600 hover:bg-gray-50 rounded-lg disabled:opacity-50"
                      >
                        {logsLoadingMore && <Loader2 className="w-4 h-4 animate-spin" />}
                        さらに読み込む
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>

            {/* ログイン検知 (Google がアカウント宛に送るセキュリティ通知の自動取込) */}
            <div className="bg-white rounded-2xl shadow-lg overflow-hidden">
              <div className="px-4 sm:px-6 py-3 border-b border-gray-100">
                <h3 className="text-gray-900">ログイン検知 (Google セキュリティ通知)</h3>
              </div>
              <p className="px-4 sm:px-6 py-2 text-xs text-gray-500 bg-gray-50 border-b border-gray-100">
                Google が新しい端末/ブラウザからのログイン時などにアカウント宛へ送る通知メールを、Gmail 連携で自動取得しています (直近7日)。
                時刻の近いコード発行と自動で突合します。既知の端末からの再ログインは通知が送られない場合があります。
              </p>
              {!gmailConnected && (
                <p className="px-4 sm:px-6 py-2 text-xs text-blue-800 bg-blue-50 border-b border-gray-100">
                  Gmail 連携が未設定のため、ログイン検知は利用できません。「その他 → Gmail」から連携すると自動検知が有効になります。
                </p>
              )}
              {scanError && (
                <p className="px-4 sm:px-6 py-2 text-xs text-red-700 bg-red-50 border-b border-gray-100">
                  取込エラー: {scanError}
                </p>
              )}
              {alerts.length === 0 ? (
                <div className="py-8 text-center text-sm text-gray-500">
                  {gmailConnected ? '直近7日の通知はありません' : '― '}
                </div>
              ) : (
                <ul>
                  {alerts.map((a, i) => (
                    <li key={a.id} className={`px-4 sm:px-6 py-3 ${i === 0 ? '' : 'border-t border-gray-100'}`}>
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-sm text-gray-900 truncate" style={{ fontWeight: 600 }}>{a.subject || '(件名なし)'}</p>
                        <span className="text-xs text-gray-400 flex-shrink-0 whitespace-nowrap">
                          {a.occurredAt ? new Date(a.occurredAt).toLocaleString('ja-JP', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''}
                        </span>
                      </div>
                      {a.snippet && <p className="text-xs text-gray-500 mt-0.5 line-clamp-2">{a.snippet}</p>}
                      <p className="text-xs mt-1" style={{ color: a.matchedUserName ? '#1d4ed8' : '#9ca3af', fontWeight: a.matchedUserName ? 600 : 400 }}>
                        {a.matchedUserName
                          ? `→ この時間帯のコード発行: ${a.matchedUserName}`
                          : '→ 対応するコード発行なし (コードを使わないログイン・別の通知の可能性)'}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            </>
          )}

          {/* ===== 設定 (管理者) ===== */}
          {tab === 'settings' && isAdmin && (
            <>
              {configured && !showSetupForm ? (
                <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6 space-y-4">
                  <div>
                    <h3 className="text-gray-900 mb-2">現在の設定</h3>
                    <p className="text-sm text-gray-600">
                      セットアップキー登録済み{label ? ` ・ ラベル: ${label}` : ''}
                    </p>
                    {updatedAt && (
                      <p className="text-xs text-gray-400 mt-1">
                        最終更新: {new Date(updatedAt).toLocaleString('ja-JP')}
                      </p>
                    )}
                  </div>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <button
                      onClick={() => setShowSetupForm(true)}
                      className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-lg text-sm"
                      style={{ fontWeight: 600 }}
                    >
                      <Settings2 className="w-4 h-4" />
                      キーを再登録
                    </button>
                    <button
                      onClick={removeSetup}
                      disabled={removing}
                      className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2 text-red-600 hover:bg-red-50 border border-red-200 rounded-lg text-sm disabled:opacity-50"
                      style={{ fontWeight: 600 }}
                    >
                      {removing ? <Loader2 className="w-4 h-4 animate-spin" /> : <AlertTriangle className="w-4 h-4" />}
                      設定を解除
                    </button>
                  </div>
                </div>
              ) : (
                <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6 space-y-4">
                  <h3 className="text-gray-900">セットアップキーの登録</h3>
                  <div className="bg-gray-50 rounded-xl p-4 space-y-2">
                    {[
                      '団体の Google アカウントで「Google アカウント管理 → セキュリティ → 2段階認証プロセス」から「認証システム」の設定を開始する (既に認証システムが設定済みの場合は、一度削除して作り直す)',
                      'QR コードの画面で「スキャンできない場合」を選び、セットアップキーをコピーする。【重要】この画面は閉じたり戻ったりせず開いたままにする (開き直すとキーが変わり、コードが一致しなくなります)',
                      'コピーしたキーを下の欄に貼り付けて保存する',
                      '保存すると6桁コードが表示されるので、開いたままにした Google の確認欄にすぐ入力して有効化する',
                      'Google が発行するバックアップコードを必ず取得し、管理者が安全な場所に保管する (緊急時のログイン用)',
                    ].map((step, i) => (
                      <div key={i} className="flex items-start gap-2 text-xs text-gray-700">
                        <span
                          className="flex-shrink-0 w-4 h-4 bg-green-100 text-green-700 rounded-full flex items-center justify-center"
                          style={{ fontSize: 10, fontWeight: 700 }}
                        >
                          {i + 1}
                        </span>
                        <span className="flex-1">{step}</span>
                      </div>
                    ))}
                  </div>
                  <p className="text-xs text-gray-500">
                    Google に「このコードは無効です」と表示される場合は、Google 側のキーとアプリに登録したキーがズレています。
                    Google 側で認証システムの設定をやり直して新しいセットアップキーを表示し、上の手順どおり「キーを再登録」で登録し直してください。
                  </p>
                  <div>
                    <label className="text-xs text-gray-600 mb-1 flex" style={{ fontWeight: 600 }}>セットアップキー (必須)</label>
                    <input
                      type="text"
                      value={secretInput}
                      onChange={(e) => setSecretInput(e.target.value)}
                      placeholder="例: abcd efgh ijkl mnop qrst uvwx yz23 4567"
                      autoComplete="off"
                      className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm"
                      style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}
                    />
                  </div>
                  <div>
                    <label className="text-xs text-gray-600 mb-1 flex" style={{ fontWeight: 600 }}>ラベル (任意・対象の Gmail アドレスなど)</label>
                    <input
                      type="text"
                      value={labelInput}
                      onChange={(e) => setLabelInput(e.target.value)}
                      placeholder={`例: ${organizationName.toLowerCase()}@gmail.com`}
                      autoComplete="off"
                      className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm"
                    />
                  </div>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <button
                      onClick={saveSetup}
                      disabled={saving || !secretInput.trim()}
                      className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2 bg-green-500 text-white rounded-lg text-sm disabled:opacity-50"
                      style={{ fontWeight: 600 }}
                    >
                      {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
                      保存してコードを表示
                    </button>
                    {configured && (
                      <button
                        onClick={() => { setShowSetupForm(false); setSecretInput(''); }}
                        className="flex-1 inline-flex items-center justify-center px-4 py-2 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-lg text-sm"
                        style={{ fontWeight: 600 }}
                      >
                        キャンセル
                      </button>
                    )}
                  </div>
                  <p className="text-xs text-gray-400">
                    セットアップキーは暗号コードの生成にのみ使用され、この画面を含めアプリ上に再表示されることはありません。
                  </p>
                </div>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
