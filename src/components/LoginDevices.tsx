/**
 * ログイン端末の管理 (その他機能)
 * - Google アカウントの「デバイスの管理」相当の自作版
 * - Supabase の auth.sessions を情報源にログイン中の端末を一覧表示し、
 *   個別の端末を強制ログアウト / 他のすべての端末を一括ログアウトできる
 *
 * 強制ログアウトされた側の端末は、次の API 通信またはトークン更新で 401 →
 * refresh 失敗 → SIGNED_OUT が発火し、既存の onAuthStateChange 経由で
 * ログイン画面に戻る (クライアント側の追加実装は不要)。
 */
import { useEffect, useState } from 'react';
import {
  ArrowLeft,
  Loader2,
  AlertTriangle,
  RefreshCw,
  LogOut,
  Smartphone,
  Tablet,
  Monitor,
  MonitorSmartphone,
  ShieldCheck,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';

interface LoginDevicesProps {
  onBack: () => void;
}

interface DeviceSession {
  id: string;
  createdAt: string;
  lastActive: string;
  userAgent: string | null;
  ip: string | null;
  isCurrent: boolean;
}

// これ以上使われていないセッションは「古い端末」として折りたたむ
const STALE_DAYS = 30;

// user_agent から表示用の端末名/ブラウザ名/アイコン種別を推定する。
// 制約: iOS では PWA と Safari の UA が同一のため区別できない。
// また iPadOS の Safari は「Macintosh」を名乗るため Mac と表示されることがある。
function parseDevice(ua: string | null): { os: string; browser: string; kind: 'phone' | 'tablet' | 'pc' } {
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
  else if (/CrOS/i.test(s)) os = 'Chromebook';
  else if (/Linux/i.test(s)) os = 'Linux PC';

  let browser = '';
  if (/EdgiOS\/|EdgA\/|Edg\//i.test(s)) browser = 'Edge';
  else if (/CriOS\//i.test(s)) browser = 'Chrome';
  else if (/FxiOS\//i.test(s)) browser = 'Firefox';
  else if (/SamsungBrowser\//i.test(s)) browser = 'Samsung Internet';
  else if (/Chrome\//i.test(s)) browser = 'Chrome';
  else if (/Firefox\//i.test(s)) browser = 'Firefox';
  else if (/Safari\//i.test(s)) browser = 'Safari';
  return { os, browser, kind };
}

function deviceLabel(ua: string | null): string {
  const d = parseDevice(ua);
  return d.browser ? `${d.os}・${d.browser}` : d.os;
}

function formatRelative(iso: string): string {
  const t = new Date(iso).getTime();
  if (!isFinite(t)) return '';
  const diff = Date.now() - t;
  if (diff < 60_000) return 'たった今';
  const m = Math.floor(diff / 60_000);
  if (m < 60) return `${m}分前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}時間前`;
  const d = Math.floor(h / 24);
  if (d < STALE_DAYS) return `${d}日前`;
  return new Date(t).toLocaleDateString('ja-JP', { year: 'numeric', month: 'short', day: 'numeric' });
}

function formatLoginDate(iso: string): string {
  const d = new Date(iso);
  if (!isFinite(d.getTime())) return '';
  return d.toLocaleDateString('ja-JP', { year: 'numeric', month: 'short', day: 'numeric' });
}

export function LoginDevices({ onBack }: LoginDevicesProps) {
  const supabase = createClient();
  const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;

  const [sessions, setSessions] = useState<DeviceSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [revokingIds, setRevokingIds] = useState<Set<string>>(new Set());
  const [revokingOthers, setRevokingOthers] = useState(false);
  const [showStale, setShowStale] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) throw new Error('未ログイン');
      const r = await fetch(`${apiBase}/me/sessions`, {
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      // ゲートウェイ障害等で非 JSON が返っても生のパースエラーを表示しない
      const j = await r.json().catch(() => ({} as { sessions?: DeviceSession[]; error?: string }));
      if (!r.ok) throw new Error(j.error || '取得に失敗しました');
      setSessions(j.sessions || []);
      setError(null);
    } catch (e: any) {
      setError(e?.message || 'エラーが発生しました');
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(); /* eslint-disable-next-line */ }, []);

  // 個別の端末を強制ログアウト
  const revokeSession = async (s: DeviceSession) => {
    const ok = window.confirm(
      `「${deviceLabel(s.userAgent)}」をログアウトさせます。\n` +
      `この端末は即座にデータへアクセスできなくなり、しばらくすると自動的にログイン画面に戻ります。よろしいですか?`,
    );
    if (!ok) return;
    setRevokingIds(prev => new Set(prev).add(s.id));
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) throw new Error('未ログイン');
      const r = await fetch(`${apiBase}/me/sessions/${s.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      const j = await r.json().catch(() => ({}));
      // 404 = 既に失効済み。その場合も一覧から取り除いてよい
      if (!r.ok && r.status !== 404) throw new Error(j.error || 'ログアウトに失敗しました');
      setSessions(prev => prev.filter(x => x.id !== s.id));
      setError(null);
    } catch (e: any) {
      setError(e?.message || 'ログアウトに失敗しました');
    } finally {
      setRevokingIds(prev => { const n = new Set(prev); n.delete(s.id); return n; });
    }
  };

  // この端末以外をすべてログアウト (supabase-js 標準の scope: 'others')
  const revokeOthers = async () => {
    const others = sessions.filter(s => !s.isCurrent).length;
    if (others === 0) return;
    const ok = window.confirm(
      `この端末以外のすべての端末 (${others}件) をログアウトさせます。よろしいですか?`,
    );
    if (!ok) return;
    setRevokingOthers(true);
    try {
      const { error: soErr } = await supabase.auth.signOut({ scope: 'others' });
      if (soErr) throw soErr;
      await load();
    } catch (e: any) {
      setError(e?.message || '一括ログアウトに失敗しました');
    } finally {
      setRevokingOthers(false);
    }
  };

  // 表示順: この端末 → 最終アクティビティの新しい順。30日以上未使用は折りたたみへ
  const now = Date.now();
  const staleMs = STALE_DAYS * 24 * 60 * 60 * 1000;
  const sorted = [...sessions].sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    return new Date(b.lastActive).getTime() - new Date(a.lastActive).getTime();
  });
  const isStale = (s: DeviceSession) => !s.isCurrent && now - new Date(s.lastActive).getTime() > staleMs;
  const activeSessions = sorted.filter(s => !isStale(s));
  const staleSessions = sorted.filter(isStale);
  const otherCount = sessions.filter(s => !s.isCurrent).length;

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
          <div className="w-10 h-10 bg-indigo-100 rounded-lg flex items-center justify-center flex-shrink-0">
            <MonitorSmartphone className="w-5 h-5 text-indigo-600" />
          </div>
          <div className="min-w-0">
            <h2 className="text-gray-900">ログイン端末</h2>
            <p className="text-gray-500 text-xs">このアカウントでログイン中の端末を確認・管理できます</p>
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

      {/* 端末一覧 */}
      <div className="bg-white rounded-2xl shadow-lg overflow-hidden">
        <div className="px-4 sm:px-6 py-3 border-b border-gray-100 flex items-center justify-between">
          <h3 className="text-gray-900">
            ログイン中の端末{!loading ? ` (${activeSessions.length})` : ''}
          </h3>
          <button
            onClick={load}
            disabled={loading}
            className="p-2 text-gray-600 hover:bg-gray-100 rounded-lg disabled:opacity-50"
            title="再読み込み"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        {loading ? (
          <div className="py-12 flex items-center justify-center">
            <Loader2 className="w-6 h-6 animate-spin text-indigo-600" />
          </div>
        ) : activeSessions.length === 0 ? (
          <div className="py-12 text-center text-sm text-gray-500">ログイン中の端末がありません</div>
        ) : (
          <ul>
            {activeSessions.map((s, i) => (
              <DeviceRow
                key={s.id}
                s={s}
                first={i === 0}
                revoking={revokingIds.has(s.id)}
                onRevoke={() => revokeSession(s)}
              />
            ))}
          </ul>
        )}

        {/* 30日以上未使用の端末 (折りたたみ) */}
        {!loading && staleSessions.length > 0 && (
          <div className="border-t border-gray-100">
            <button
              onClick={() => setShowStale(v => !v)}
              className="w-full px-4 sm:px-6 py-3 flex items-center justify-between text-sm text-gray-600 hover:bg-gray-50 transition-colors"
            >
              <span>{STALE_DAYS}日以上使われていない端末 ({staleSessions.length})</span>
              {showStale ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
            </button>
            {showStale && (
              <ul className="border-t border-gray-100">
                {staleSessions.map((s, i) => (
                  <DeviceRow
                    key={s.id}
                    s={s}
                    first={i === 0}
                    revoking={revokingIds.has(s.id)}
                    onRevoke={() => revokeSession(s)}
                  />
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      {/* 説明 */}
      <div className="bg-blue-50 border border-blue-200 rounded-2xl p-4 text-xs text-blue-800">
        ログアウトさせた端末は即座にデータへアクセスできなくなり、しばらくすると (最大1時間程度で) 自動的にログイン画面に戻ります。
        見覚えのない端末がある場合は、その端末をログアウトさせた上でパスワードを変更してください。
      </div>

      {/* 一括ログアウト */}
      {!loading && otherCount > 0 && (
        <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
          <button
            onClick={revokeOthers}
            disabled={revokingOthers}
            className="w-full inline-flex items-center justify-center gap-2 px-4 py-3 bg-red-50 hover:bg-red-100 text-red-700 border border-red-200 rounded-lg text-sm transition-colors disabled:opacity-50"
            style={{ fontWeight: 600 }}
          >
            {revokingOthers ? <Loader2 className="w-4 h-4 animate-spin" /> : <ShieldCheck className="w-4 h-4" />}
            他のすべての端末からログアウト
          </button>
          <p className="text-xs text-gray-500 mt-2 text-center">
            この端末のログイン状態はそのまま維持されます
          </p>
        </div>
      )}
    </div>
  );
}

function DeviceRow({
  s, first, revoking, onRevoke,
}: {
  s: DeviceSession;
  first: boolean;
  revoking: boolean;
  onRevoke: () => void;
}) {
  const d = parseDevice(s.userAgent);
  const Icon = d.kind === 'phone' ? Smartphone : d.kind === 'tablet' ? Tablet : Monitor;
  return (
    <li className={`px-4 sm:px-6 py-3 flex items-start gap-3 ${first ? '' : 'border-t border-gray-100'}`}>
      <div className="w-10 h-10 bg-gray-100 rounded-full flex items-center justify-center flex-shrink-0">
        <Icon className="w-5 h-5 text-gray-600" />
      </div>
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2 flex-wrap">
          <p className="text-sm text-gray-900 truncate" style={{ fontWeight: 600 }}>
            {d.os}{d.browser ? `・${d.browser}` : ''}
          </p>
          {s.isCurrent && (
            <span className="text-xs px-2 py-1 bg-green-100 text-green-700 rounded-full flex-shrink-0" style={{ fontWeight: 600 }}>
              この端末
            </span>
          )}
        </div>
        <p className="text-xs text-gray-500 mt-0.5">
          {s.isCurrent ? '現在使用中' : `最終アクティビティ: ${formatRelative(s.lastActive)}`}
        </p>
        <p className="text-xs text-gray-400 mt-0.5">
          ログイン: {formatLoginDate(s.createdAt)}{s.ip ? ` ・ IP: ${s.ip}` : ''}
        </p>
      </div>
      {!s.isCurrent && (
        <button
          onClick={onRevoke}
          disabled={revoking}
          className="flex-shrink-0 inline-flex items-center gap-1 px-3 py-1.5 text-xs text-red-600 hover:bg-red-50 border border-red-200 rounded-lg transition-colors disabled:opacity-50"
          style={{ fontWeight: 600 }}
        >
          {revoking ? <Loader2 className="w-4 h-4 animate-spin" /> : <LogOut className="w-4 h-4" />}
          ログアウト
        </button>
      )}
    </li>
  );
}
