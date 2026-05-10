/**
 * Gmail 連携 (その他機能)
 * - OAuth 2.0 でユーザーの Gmail と連携
 * - 受信箱 / 直近1ヶ月の未返信 / 下書き一覧 / 送信許可ワークフロー
 *
 * 必要な環境変数 (Edge Function):
 *   GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET
 * GCP の OAuth 2.0 Client ID (Web application) を作成し、
 * 承認済みリダイレクト URI に "<アプリの origin>/oauth-callback.html" を登録する。
 */
import { useEffect, useState } from 'react';
import {
  ArrowLeft,
  Mail,
  ExternalLink,
  Loader2,
  AlertTriangle,
  CheckCircle2,
  Inbox,
  MailQuestion,
  FileEdit,
  ShieldCheck,
  RefreshCw,
  Link as LinkIcon,
  Unlink,
  Send,
  Users,
  Trash2,
  Check,
} from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';

interface GmailSettingsProps {
  organizationId: string;
  organizationName: string;
  currentUserId: string;
  currentUserRole: 'admin' | 'member' | 'accountant';
  onBack: () => void;
}

interface GmailMessage {
  id: string;
  threadId: string;
  subject: string;
  from: string;
  to: string;
  date: string;
  snippet: string;
}

interface GmailDraft {
  id: string;
  messageId: string;
  subject: string;
  to: string;
  from: string;
  snippet: string;
}

interface DraftApproval {
  id: string;
  draft_id: string;
  draft_owner_user_id: string;
  owner_name: string;
  subject: string | null;
  to_recipients: string | null;
  body_preview: string | null;
  shared_at: string;
  sent_at: string | null;
  approval_count: number;
  i_approved: boolean;
  approvers: { user_id: string; name: string; approved_at: string }[];
}

type GmailTab = 'inbox' | 'unreplied' | 'drafts' | 'approvals';

export function GmailSettings({
  organizationId,
  organizationName,
  currentUserId,
  onBack,
}: GmailSettingsProps) {
  const supabase = createClient();
  const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;

  const [statusLoading, setStatusLoading] = useState(true);
  const [connected, setConnected] = useState(false);
  const [connectedEmail, setConnectedEmail] = useState<string | null>(null);
  const [oauthClientId, setOauthClientId] = useState<string | null>(null);
  const [oauthConfigured, setOauthConfigured] = useState(false);
  const [connecting, setConnecting] = useState(false);

  const [tab, setTab] = useState<GmailTab>('inbox');

  // 受信箱
  const [inbox, setInbox] = useState<GmailMessage[]>([]);
  const [inboxLoading, setInboxLoading] = useState(false);

  // 未返信
  const [unreplied, setUnreplied] = useState<GmailMessage[]>([]);
  const [unrepliedLoading, setUnrepliedLoading] = useState(false);

  // 下書き
  const [drafts, setDrafts] = useState<GmailDraft[]>([]);
  const [draftsLoading, setDraftsLoading] = useState(false);

  // 承認 (組織共有された下書き)
  const [approvals, setApprovals] = useState<DraftApproval[]>([]);
  const [approvalsLoading, setApprovalsLoading] = useState(false);

  const [error, setError] = useState<string | null>(null);

  // 初回: 連携状態 + OAuth 設定確認
  const loadStatus = async () => {
    setStatusLoading(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const headers = { Authorization: `Bearer ${session.access_token}` };
      const [statusRes, configRes] = await Promise.all([
        fetch(`${apiBase}/me/gmail/status`, { headers }),
        fetch(`${apiBase}/me/gmail/oauth-config`, { headers }),
      ]);
      const sj = await statusRes.json();
      const cj = await configRes.json();
      if (statusRes.ok) {
        setConnected(!!sj.connected);
        setConnectedEmail(sj.email || null);
      }
      if (configRes.ok) {
        setOauthClientId(cj.clientId || null);
        setOauthConfigured(!!cj.configured);
      }
    } catch (e) {
      console.error('[Gmail] status load error:', e);
    } finally {
      setStatusLoading(false);
    }
  };
  useEffect(() => { loadStatus(); /* eslint-disable-next-line */ }, []);

  // OAuth 連携
  const handleConnect = async () => {
    if (!oauthConfigured || !oauthClientId) {
      alert('Edge Function の Secret に GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET を設定してください');
      return;
    }
    const redirectUri = `${window.location.origin}/oauth-callback.html`;
    const scope = [
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/gmail.send',
    ].join(' ');
    const state = Math.random().toString(36).slice(2);
    const url = `https://accounts.google.com/o/oauth2/v2/auth?` + new URLSearchParams({
      client_id: oauthClientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope,
      access_type: 'offline',
      prompt: 'consent',
      state,
    }).toString();

    const popup = window.open(url, 'gmail-oauth', 'width=520,height=720');
    if (!popup) {
      alert('ポップアップがブロックされました。ブラウザ設定でこのサイトのポップアップを許可してください。');
      return;
    }

    setConnecting(true);
    setError(null);
    const handler = async (ev: MessageEvent) => {
      if (ev.origin !== window.location.origin) return;
      if (ev.data?.type !== 'kendai-google-oauth-callback') return;
      window.removeEventListener('message', handler);
      const { code, error: oerr } = ev.data;
      if (oerr || !code) {
        setConnecting(false);
        setError(`認証失敗: ${oerr || 'コードが取得できませんでした'}`);
        return;
      }
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) throw new Error('未ログイン');
        const res = await fetch(`${apiBase}/me/gmail/connect`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ code, redirectUri }),
        });
        const j = await res.json();
        if (!res.ok) throw new Error(j.error || '連携に失敗しました');
        setConnected(true);
        setConnectedEmail(j.email || null);
        setError(null);
      } catch (e: any) {
        setError(e?.message || '連携に失敗しました');
      } finally {
        setConnecting(false);
      }
    };
    window.addEventListener('message', handler);
  };

  const handleDisconnect = async () => {
    if (!confirm('Gmail との連携を解除します。よろしいですか？')) return;
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) return;
    await fetch(`${apiBase}/me/gmail/disconnect`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    setConnected(false);
    setConnectedEmail(null);
    setInbox([]); setUnreplied([]); setDrafts([]); setApprovals([]);
  };

  // データ取得関数
  const loadInbox = async () => {
    setInboxLoading(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const r = await fetch(`${apiBase}/me/gmail/inbox?limit=20`, { headers: { Authorization: `Bearer ${session.access_token}` } });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || '取得失敗');
      setInbox(j.messages || []);
    } catch (e: any) {
      setError(e?.message || 'エラー');
    } finally {
      setInboxLoading(false);
    }
  };
  const loadUnreplied = async () => {
    setUnrepliedLoading(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const r = await fetch(`${apiBase}/me/gmail/unreplied?days=30`, { headers: { Authorization: `Bearer ${session.access_token}` } });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || '取得失敗');
      setUnreplied(j.threads || []);
    } catch (e: any) {
      setError(e?.message || 'エラー');
    } finally {
      setUnrepliedLoading(false);
    }
  };
  const loadDrafts = async () => {
    setDraftsLoading(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const r = await fetch(`${apiBase}/me/gmail/drafts`, { headers: { Authorization: `Bearer ${session.access_token}` } });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || '取得失敗');
      setDrafts(j.drafts || []);
    } catch (e: any) {
      setError(e?.message || 'エラー');
    } finally {
      setDraftsLoading(false);
    }
  };
  const loadApprovals = async () => {
    setApprovalsLoading(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const r = await fetch(`${apiBase}/organizations/${organizationId}/gmail/draft-approvals`, { headers: { Authorization: `Bearer ${session.access_token}` } });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || '取得失敗');
      setApprovals(j.approvals || []);
    } catch (e: any) {
      setError(e?.message || 'エラー');
    } finally {
      setApprovalsLoading(false);
    }
  };

  // タブ切替で必要なデータをロード
  useEffect(() => {
    if (!connected) return;
    if (tab === 'inbox') loadInbox();
    else if (tab === 'unreplied') loadUnreplied();
    else if (tab === 'drafts') { loadDrafts(); loadApprovals(); }
    else if (tab === 'approvals') loadApprovals();
    // eslint-disable-next-line
  }, [tab, connected]);

  // 下書きを共有
  const shareDraft = async (draftId: string) => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) return;
    const r = await fetch(`${apiBase}/organizations/${organizationId}/gmail/drafts/share`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ draftId }),
    });
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      alert(j.error || '共有に失敗しました');
      return;
    }
    await loadApprovals();
  };

  const unshareDraft = async (draftId: string) => {
    if (!confirm('この下書きの送信許可を取り下げます。よろしいですか？')) return;
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) return;
    await fetch(`${apiBase}/organizations/${organizationId}/gmail/drafts/unshare`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ draftId }),
    });
    await loadApprovals();
  };

  // 承認 / 取消
  const approve = async (a: DraftApproval) => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) return;
    const action = a.i_approved ? 'unapprove' : 'approve';
    await fetch(`${apiBase}/organizations/${organizationId}/gmail/drafts/${action}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ approvalId: a.id }),
    });
    await loadApprovals();
  };

  // 送信
  const sendDraft = async (a: DraftApproval) => {
    if (!confirm(`下書き「${a.subject || '(件名なし)'}」を送信します。よろしいですか？`)) return;
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) return;
    const r = await fetch(`${apiBase}/organizations/${organizationId}/gmail/drafts/send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ draftId: a.draft_id }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      alert(j.error || '送信に失敗しました');
      return;
    }
    alert('送信しました');
    await loadApprovals();
    await loadDrafts();
  };

  // 共有済みの draft を高速判定するための Set
  const sharedIds = new Set(approvals.map(a => a.draft_id));

  const tabs: { id: GmailTab; label: string; icon: any }[] = [
    { id: 'inbox', label: '受信箱', icon: Inbox },
    { id: 'unreplied', label: '未返信(30日)', icon: MailQuestion },
    { id: 'drafts', label: '下書き', icon: FileEdit },
    { id: 'approvals', label: '送信許可', icon: ShieldCheck },
  ];

  return (
    <div className="max-w-4xl mx-auto space-y-4 animate-view-enter">
      {/* ヘッダー */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <button
          onClick={onBack}
          className="flex items-center gap-2 text-gray-600 hover:text-gray-900 mb-4 transition-colors text-sm"
        >
          <ArrowLeft className="w-4 h-4" />
          ホームに戻る
        </button>
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 bg-red-50 rounded-lg flex items-center justify-center border border-red-200 flex-shrink-0">
              <Mail className="w-5 h-5 text-red-500" />
            </div>
            <div className="min-w-0">
              <h2 className="text-gray-900 font-bold text-lg">Gmail</h2>
              <p className="text-gray-500 text-xs truncate">
                {connected ? connectedEmail || '連携中' : '未連携'}
              </p>
            </div>
          </div>
          {connected && (
            <button
              onClick={handleDisconnect}
              className="inline-flex items-center gap-1 px-3 py-2 text-sm text-red-600 hover:bg-red-50 rounded-lg"
              title="連携を解除"
            >
              <Unlink className="w-4 h-4" />
              <span className="hidden sm:inline">解除</span>
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="bg-red-50 border-2 border-red-200 rounded-2xl p-3 sm:p-4 flex items-start gap-3">
          <AlertTriangle className="w-5 h-5 text-red-600 flex-shrink-0 mt-0.5" />
          <div className="flex-1 text-sm text-red-800">{error}</div>
          <button onClick={() => setError(null)} className="text-xs text-red-600">×</button>
        </div>
      )}

      {statusLoading ? (
        <div className="bg-white rounded-2xl shadow-lg p-12 flex items-center justify-center">
          <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
        </div>
      ) : !oauthConfigured ? (
        <div className="bg-amber-50 border-2 border-amber-200 rounded-2xl p-4 sm:p-5">
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
            <div className="flex-1 text-sm">
              <p className="font-bold text-amber-900 mb-1">Gmail OAuth 未設定</p>
              <p className="text-amber-800 mb-2">
                Edge Function の Secret に <code className="px-1 py-0.5 mx-1 bg-amber-100 rounded text-xs">GOOGLE_OAUTH_CLIENT_ID</code>
                と <code className="px-1 py-0.5 mx-1 bg-amber-100 rounded text-xs">GOOGLE_OAUTH_CLIENT_SECRET</code> を設定してください。
              </p>
              <ol className="text-amber-800 list-decimal pl-4 space-y-1 text-xs">
                <li>Google Cloud Console で OAuth 2.0 Client ID (Web) を作成</li>
                <li>承認済みリダイレクト URI に <code className="px-1 bg-amber-100 rounded">{window.location.origin}/oauth-callback.html</code> を追加</li>
                <li>Gmail API を有効化</li>
                <li>Client ID と Client Secret を Supabase Edge Function Secret に設定</li>
              </ol>
            </div>
          </div>
        </div>
      ) : !connected ? (
        <div className="bg-white rounded-2xl shadow-lg p-6 text-center">
          <Mail className="w-10 h-10 text-red-400 mx-auto mb-3" />
          <h3 className="font-bold text-gray-900 mb-2">{organizationName} の Gmail 連携を始める</h3>
          <p className="text-sm text-gray-600 mb-4">
            あなたの Gmail と連携すると、受信箱・未返信・下書き・送信許可ワークフローを KENDAI から扱えます。
          </p>
          <button
            onClick={handleConnect}
            disabled={connecting}
            className="inline-flex items-center gap-2 px-5 py-2.5 bg-gradient-to-r from-red-500 to-red-600 hover:from-red-600 hover:to-red-700 text-white rounded-lg font-bold disabled:opacity-50"
          >
            {connecting ? <Loader2 className="w-4 h-4 animate-spin" /> : <LinkIcon className="w-4 h-4" />}
            Google でログインして連携
          </button>
          <p className="text-xs text-gray-400 mt-3">
            読み取り (gmail.readonly) と送信 (gmail.send) のスコープを使用します
          </p>
        </div>
      ) : (
        <>
          {/* タブ */}
          <div className="bg-white rounded-xl shadow-sm p-1.5 flex items-center gap-1 overflow-x-auto">
            {tabs.map(t => {
              const Active = tab === t.id;
              const Icon = t.icon;
              return (
                <button
                  key={t.id}
                  onClick={() => setTab(t.id)}
                  className={`flex-shrink-0 inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm font-bold transition-colors ${
                    Active ? 'bg-red-50 text-red-700 border-2 border-red-300' : 'text-gray-600 hover:bg-gray-50 border-2 border-transparent'
                  }`}
                >
                  <Icon className="w-4 h-4" />
                  <span>{t.label}</span>
                </button>
              );
            })}
          </div>

          {/* 受信箱 */}
          {tab === 'inbox' && (
            <SectionCard title="受信箱" icon={Inbox} loading={inboxLoading} onRefresh={loadInbox}>
              {inbox.length === 0 ? (
                <Empty text="受信メールがありません" />
              ) : (
                <ul className="divide-y divide-gray-100">
                  {inbox.map(m => (
                    <MessageRow key={m.id} m={m} />
                  ))}
                </ul>
              )}
            </SectionCard>
          )}

          {/* 未返信 */}
          {tab === 'unreplied' && (
            <SectionCard title="直近30日で未返信" icon={MailQuestion} loading={unrepliedLoading} onRefresh={loadUnreplied}>
              <p className="px-4 sm:px-6 py-2 text-xs text-gray-500 bg-gray-50 border-b border-gray-100">
                INBOX で受信したものの、まだ自分から返信していないスレッドです (最大50件)。
                返信不要のものは「確認済み」で非表示にできます。
              </p>
              {unreplied.length === 0 ? (
                <Empty text="未返信のメールはありません 🎉" />
              ) : (
                <ul className="divide-y divide-gray-100">
                  {unreplied.map(m => (
                    <MessageRow
                      key={m.id}
                      m={m}
                      onDismiss={async () => {
                        // 楽観的にリストから除去
                        setUnreplied(prev => prev.filter(x => x.threadId !== m.threadId));
                        try {
                          const { data: { session } } = await supabase.auth.getSession();
                          if (!session) return;
                          await fetch(`${apiBase}/me/gmail/unreplied/dismiss`, {
                            method: 'POST',
                            headers: {
                              Authorization: `Bearer ${session.access_token}`,
                              'Content-Type': 'application/json',
                            },
                            body: JSON.stringify({ threadId: m.threadId }),
                          });
                        } catch { /* ignore - 楽観更新は維持 */ }
                      }}
                    />
                  ))}
                </ul>
              )}
            </SectionCard>
          )}

          {/* 下書き */}
          {tab === 'drafts' && (
            <SectionCard title="下書き" icon={FileEdit} loading={draftsLoading} onRefresh={() => { loadDrafts(); loadApprovals(); }}>
              <p className="px-4 sm:px-6 py-2 text-xs text-gray-500 bg-gray-50 border-b border-gray-100">
                Gmail 上の下書きを「送信許可」のために団体内に共有できます
              </p>
              {drafts.length === 0 ? (
                <Empty text="下書きはありません" />
              ) : (
                <ul className="divide-y divide-gray-100">
                  {drafts.map(d => {
                    const isShared = sharedIds.has(d.id);
                    return (
                      <li key={d.id} className="px-4 sm:px-6 py-3 flex items-start gap-3">
                        <FileEdit className="w-5 h-5 text-gray-400 flex-shrink-0 mt-0.5" />
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-bold text-gray-900 truncate">{d.subject || '(件名なし)'}</p>
                          <p className="text-xs text-gray-500 truncate">宛先: {d.to || '(未指定)'}</p>
                          {d.snippet && <p className="text-xs text-gray-600 truncate mt-1">{d.snippet}</p>}
                        </div>
                        {isShared ? (
                          <button
                            onClick={() => unshareDraft(d.id)}
                            className="flex-shrink-0 inline-flex items-center gap-1 px-2.5 py-1.5 text-xs text-gray-600 hover:bg-gray-100 rounded-lg"
                            title="共有を取り消す"
                          >
                            <Trash2 className="w-3.5 h-3.5" /> 共有取消
                          </button>
                        ) : (
                          <button
                            onClick={() => shareDraft(d.id)}
                            className="flex-shrink-0 inline-flex items-center gap-1 px-2.5 py-1.5 text-xs bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 rounded-lg font-bold"
                            title="団体に送信許可を求める"
                          >
                            <ShieldCheck className="w-3.5 h-3.5" /> 送信許可を求める
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </SectionCard>
          )}

          {/* 送信許可 */}
          {tab === 'approvals' && (
            <SectionCard title="送信許可ワークフロー" icon={ShieldCheck} loading={approvalsLoading} onRefresh={loadApprovals}>
              <p className="px-4 sm:px-6 py-2 text-xs text-gray-500 bg-gray-50 border-b border-gray-100">
                団体内で共有された下書きの一覧。確認ボタンで送信許可を出せます (複数人可)
              </p>
              {approvals.length === 0 ? (
                <Empty text="共有された下書きはありません" />
              ) : (
                <ul className="divide-y divide-gray-100">
                  {approvals.map(a => {
                    const isOwner = a.draft_owner_user_id === currentUserId;
                    const isSent = !!a.sent_at;
                    return (
                      <li key={a.id} className="px-4 sm:px-6 py-4 space-y-2">
                        <div className="flex items-start justify-between gap-3">
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-2 mb-1">
                              <p className="text-sm font-bold text-gray-900 truncate">{a.subject || '(件名なし)'}</p>
                              {isSent && <span className="px-1.5 py-0.5 text-[10px] bg-emerald-100 text-emerald-700 rounded">送信済</span>}
                            </div>
                            <p className="text-xs text-gray-500 truncate">宛先: {a.to_recipients || '(未指定)'}</p>
                            <p className="text-xs text-gray-400 mt-0.5">起案: {a.owner_name}・{new Date(a.shared_at).toLocaleString('ja-JP')}</p>
                            {a.body_preview && (
                              <pre className="mt-2 px-3 py-2 bg-gray-50 border border-gray-200 rounded-lg text-xs text-gray-700 whitespace-pre-wrap break-words max-h-40 overflow-y-auto">
                                {a.body_preview}
                              </pre>
                            )}
                          </div>
                        </div>

                        {/* 承認状況 */}
                        <div className="flex items-center gap-2 flex-wrap">
                          <Users className="w-3.5 h-3.5 text-gray-500" />
                          <span className="text-xs text-gray-600 font-medium">
                            送信許可 {a.approval_count} 件
                          </span>
                          {a.approvers.length > 0 && (
                            <div className="flex items-center gap-1 flex-wrap">
                              {a.approvers.map(p => (
                                <span
                                  key={p.user_id}
                                  className="inline-flex items-center gap-1 px-1.5 py-0.5 bg-emerald-50 border border-emerald-200 text-emerald-700 rounded text-[10px]"
                                  title={`${p.name} - ${new Date(p.approved_at).toLocaleString('ja-JP')}`}
                                >
                                  <CheckCircle2 className="w-2.5 h-2.5" />
                                  {p.name}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>

                        {/* アクション */}
                        {!isSent && (
                          <div className="flex items-center gap-2 pt-1 flex-wrap">
                            {!isOwner && (
                              <button
                                onClick={() => approve(a)}
                                className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold border ${
                                  a.i_approved
                                    ? 'bg-emerald-50 text-emerald-700 border-emerald-300'
                                    : 'bg-blue-50 hover:bg-blue-100 text-blue-700 border-blue-200'
                                }`}
                              >
                                {a.i_approved ? <><CheckCircle2 className="w-3.5 h-3.5" /> 確認済 (取消)</> : <><Check className="w-3.5 h-3.5" /> 確認</>}
                              </button>
                            )}
                            {isOwner && (
                              <>
                                <button
                                  onClick={() => sendDraft(a)}
                                  className="inline-flex items-center gap-1 px-3 py-1.5 bg-red-500 hover:bg-red-600 text-white rounded-lg text-xs font-bold"
                                  title="この下書きを送信"
                                >
                                  <Send className="w-3.5 h-3.5" /> 送信
                                </button>
                                <button
                                  onClick={() => unshareDraft(a.draft_id)}
                                  className="inline-flex items-center gap-1 px-3 py-1.5 text-xs text-gray-600 hover:bg-gray-100 rounded-lg"
                                >
                                  <Trash2 className="w-3.5 h-3.5" /> 共有取消
                                </button>
                              </>
                            )}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </SectionCard>
          )}
        </>
      )}
    </div>
  );
}

// =============================
// 共通サブコンポーネント
// =============================
function SectionCard({
  title, icon: Icon, loading, onRefresh, children,
}: {
  title: string;
  icon: any;
  loading: boolean;
  onRefresh: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className="bg-white rounded-2xl shadow-lg overflow-hidden">
      <div className="px-4 sm:px-6 py-3 border-b border-gray-100 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Icon className="w-4 h-4 text-red-500" />
          <h3 className="font-bold text-gray-900">{title}</h3>
        </div>
        <button
          onClick={onRefresh}
          disabled={loading}
          className="p-2 text-gray-600 hover:bg-gray-100 rounded-lg disabled:opacity-50"
          title="再読み込み"
        >
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>
      {loading ? (
        <div className="py-12 flex items-center justify-center">
          <Loader2 className="w-6 h-6 animate-spin text-red-500" />
        </div>
      ) : children}
    </div>
  );
}

function Empty({ text }: { text: string }) {
  return <div className="py-12 text-center text-sm text-gray-500">{text}</div>;
}

function MessageRow({ m, onDismiss }: { m: GmailMessage; onDismiss?: () => void }) {
  const fromName = m.from?.replace(/<.+>/, '').trim() || m.from;
  const dateStr = m.date ? new Date(m.date).toLocaleString('ja-JP', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  return (
    <li className="px-4 sm:px-6 py-3 flex items-start gap-3">
      <Mail className="w-5 h-5 text-red-400 flex-shrink-0 mt-0.5" />
      <div className="flex-1 min-w-0">
        <div className="flex items-center justify-between gap-2">
          <p className="text-sm font-bold text-gray-900 truncate">{m.subject}</p>
          {dateStr && <span className="text-xs text-gray-400 flex-shrink-0">{dateStr}</span>}
        </div>
        <p className="text-xs text-gray-500 truncate">{fromName}</p>
        {m.snippet && <p className="text-xs text-gray-600 line-clamp-2 mt-0.5">{m.snippet}</p>}
      </div>
      <div className="flex flex-col sm:flex-row items-end sm:items-center gap-1.5 flex-shrink-0">
        <a
          href={`https://mail.google.com/mail/u/0/#inbox/${m.threadId}`}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-red-50 hover:bg-red-100 text-red-700 border border-red-200 rounded-lg text-xs font-bold"
          title="Gmail で開く"
        >
          <ExternalLink className="w-3.5 h-3.5" />
          開く
        </a>
        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-gray-50 hover:bg-emerald-50 text-gray-600 hover:text-emerald-700 border border-gray-200 hover:border-emerald-200 rounded-lg text-xs font-bold transition-colors"
            title="このスレッドを未返信リストから除外"
          >
            <Check className="w-3.5 h-3.5" />
            確認済み
          </button>
        )}
      </div>
    </li>
  );
}
