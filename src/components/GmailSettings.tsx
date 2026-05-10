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
  RefreshCw,
  Link as LinkIcon,
  Unlink,
  Users,
  Check,
  ChevronDown,
  ChevronUp,
  X,
} from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';

interface GmailSettingsProps {
  organizationId: string;
  organizationName: string;
  currentUserId: string;
  currentUserName: string;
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

type GmailTab = 'inbox' | 'unreplied' | 'drafts';

export function GmailSettings({
  organizationId,
  organizationName,
  currentUserId,
  currentUserName,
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

  // 承認 (組織共有された下書き) - 下書きタブで参照
  const [approvals, setApprovals] = useState<DraftApproval[]>([]);
  const [approvalsLoading, setApprovalsLoading] = useState(false);

  // 各下書き行で「確認したN人」を展開しているか
  const [expandedApproverDraftIds, setExpandedApproverDraftIds] = useState<Set<string>>(new Set());

  // メール本文プレビュー
  type FullMessage = GmailMessage & { body: string; html: string };
  const [previewing, setPreviewing] = useState<{ initial: GmailMessage | null; loading: boolean; data: FullMessage | null; error: string | null } | null>(null);

  const openPreview = async (m: { id?: string; threadId?: string; subject?: string; from?: string; to?: string; date?: string; snippet?: string }) => {
    const initial: GmailMessage | null = (m.threadId || m.id) ? {
      id: m.id || '',
      threadId: m.threadId || '',
      subject: m.subject || '',
      from: m.from || '',
      to: m.to || '',
      date: m.date || '',
      snippet: m.snippet || '',
    } : null;
    setPreviewing({ initial, loading: true, data: null, error: null });
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) throw new Error('未ログイン');
      const params = new URLSearchParams();
      if (m.id) params.set('id', m.id);
      else if (m.threadId) params.set('threadId', m.threadId);
      const r = await fetch(`${apiBase}/me/gmail/message?${params.toString()}`, {
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || '取得失敗');
      setPreviewing({ initial, loading: false, data: j.message, error: null });
    } catch (e: any) {
      setPreviewing({ initial, loading: false, data: null, error: e?.message || 'エラー' });
    }
  };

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
  // silent=true なら approvalsLoading を立てずに裏で更新する。
  // 楽観的更新の後にサーバー実態と同期するために使う (ホワイトアウト防止)。
  const loadApprovals = async (silent = false) => {
    if (!silent) setApprovalsLoading(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const r = await fetch(`${apiBase}/organizations/${organizationId}/gmail/draft-approvals`, { headers: { Authorization: `Bearer ${session.access_token}` } });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || '取得失敗');
      setApprovals(j.approvals || []);
    } catch (e: any) {
      if (!silent) setError(e?.message || 'エラー');
    } finally {
      if (!silent) setApprovalsLoading(false);
    }
  };

  // タブ切替で必要なデータをロード
  useEffect(() => {
    if (!connected) return;
    if (tab === 'inbox') loadInbox();
    else if (tab === 'unreplied') loadUnreplied();
    else if (tab === 'drafts') { loadDrafts(); loadApprovals(); }
    // eslint-disable-next-line
  }, [tab, connected]);

  // 確認済みボタンのトグル (楽観的更新でホワイトアウトなし)
  // - 即座に approvals state をローカル更新 → ボタンが瞬時に切り替わる
  // - 裏で API 呼び出し → 成功時は silent モードでサーバー実態と同期
  // - 失敗時は full reload でロールバック
  const toggleConfirmDraft = async (draftId: string) => {
    const existing = approvals.find(a => a.draft_id === draftId);
    const wasApproved = !!existing?.i_approved;
    const draft = drafts.find(d => d.id === draftId);
    const myApprover = {
      user_id: currentUserId,
      name: currentUserName || 'あなた',
      approved_at: new Date().toISOString(),
    };

    // ----- 楽観的更新 -----
    setApprovals(prev => {
      const idx = prev.findIndex(a => a.draft_id === draftId);
      if (idx >= 0) {
        const cur = prev[idx];
        if (wasApproved) {
          // 取消
          return prev.map((a, i) => i === idx ? {
            ...a,
            i_approved: false,
            approval_count: Math.max(0, (a.approval_count || 0) - 1),
            approvers: (a.approvers || []).filter(p => p.user_id !== currentUserId),
          } : a);
        }
        // 既存共有に承認追加
        return prev.map((a, i) => i === idx ? {
          ...a,
          i_approved: true,
          approval_count: (a.approval_count || 0) + 1,
          approvers: [...(a.approvers || []), myApprover],
        } : a);
      }
      // まだ共有レコードがない → 仮の approval を 1 件追加
      const optimistic: DraftApproval = {
        id: 'temp-' + draftId,
        draft_id: draftId,
        draft_owner_user_id: currentUserId,
        owner_name: currentUserName || 'あなた',
        subject: draft?.subject || '(件名なし)',
        to_recipients: draft?.to || '',
        body_preview: draft?.snippet || '',
        shared_at: new Date().toISOString(),
        sent_at: null,
        approval_count: 1,
        i_approved: true,
        approvers: [myApprover],
      };
      return [...prev, optimistic];
    });

    // ----- 裏でサーバー反映 -----
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const headers = { Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' };
      if (wasApproved && existing) {
        await fetch(`${apiBase}/organizations/${organizationId}/gmail/drafts/unapprove`, {
          method: 'POST', headers,
          body: JSON.stringify({ approvalId: existing.id }),
        });
      } else {
        if (!existing) {
          const r = await fetch(`${apiBase}/organizations/${organizationId}/gmail/drafts/share`, {
            method: 'POST', headers, body: JSON.stringify({ draftId }),
          });
          if (!r.ok) {
            const j = await r.json().catch(() => ({}));
            throw new Error(j.error || '共有に失敗しました');
          }
        }
        const r2 = await fetch(`${apiBase}/organizations/${organizationId}/gmail/drafts/approve`, {
          method: 'POST', headers, body: JSON.stringify({ draftId }),
        });
        if (!r2.ok) {
          const j = await r2.json().catch(() => ({}));
          throw new Error(j.error || '確認の登録に失敗しました');
        }
      }
      // silent 同期 (ホワイトアウトしない)。サーバー側の正式 ID や 他人の承認 もここで反映される
      await loadApprovals(true);
    } catch (e: any) {
      setError(e?.message || '確認操作に失敗しました');
      // エラー時はサーバー実態にフルロールバック
      await loadApprovals();
    }
  };

  // 共有解除 (作成者がやり直したい時用)
  const unshareDraft = async (draftId: string) => {
    if (!confirm('この下書きの共有を取り下げます。確認した記録もすべて消えます。よろしいですか？')) return;
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) return;
    await fetch(`${apiBase}/organizations/${organizationId}/gmail/drafts/unshare`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ draftId }),
    });
    await loadApprovals();
  };

  const toggleApproverExpand = (draftId: string) => {
    setExpandedApproverDraftIds(prev => {
      const next = new Set(prev);
      if (next.has(draftId)) next.delete(draftId);
      else next.add(draftId);
      return next;
    });
  };

  // 下書き一覧 (自分のもの + 団体内で共有されたもの) を統合
  // approvals に含まれる "他人の" 下書きと、自分の Gmail から取得した drafts を結合
  type CombinedDraft = {
    draftId: string;
    isOwn: boolean;
    ownerName: string;
    subject: string;
    to: string;
    preview: string;
    approval?: DraftApproval;
  };
  const combinedDrafts: CombinedDraft[] = (() => {
    const out: CombinedDraft[] = [];
    const ownIds = new Set<string>();
    for (const d of drafts) {
      ownIds.add(d.id);
      const a = approvals.find(x => x.draft_id === d.id);
      out.push({
        draftId: d.id,
        isOwn: true,
        ownerName: 'あなた',
        subject: d.subject,
        to: d.to,
        preview: a?.body_preview || d.snippet || '',
        approval: a,
      });
    }
    for (const a of approvals) {
      if (ownIds.has(a.draft_id)) continue; // 自分のは既に追加済み
      if (a.draft_owner_user_id === currentUserId) continue; // 念のため
      out.push({
        draftId: a.draft_id,
        isOwn: false,
        ownerName: a.owner_name,
        subject: a.subject || '(件名なし)',
        to: a.to_recipients || '',
        preview: a.body_preview || '',
        approval: a,
      });
    }
    return out;
  })();

  const tabs: { id: GmailTab; label: string; icon: any }[] = [
    { id: 'inbox', label: '受信箱', icon: Inbox },
    { id: 'unreplied', label: '未返信(30日)', icon: MailQuestion },
    { id: 'drafts', label: '下書き', icon: FileEdit },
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
                    <MessageRow key={m.id} m={m} onOpenPreview={() => openPreview(m)} />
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
                      onOpenPreview={() => openPreview(m)}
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

          {/* 下書き (確認 + 送信許可ワークフロー統合) */}
          {tab === 'drafts' && (
            <SectionCard title="下書き" icon={FileEdit} loading={draftsLoading || approvalsLoading} onRefresh={() => { loadDrafts(); loadApprovals(); }}>
              <p className="px-4 sm:px-6 py-2 text-xs text-gray-500 bg-gray-50 border-b border-gray-100">
                自分の下書き + 団体内で共有された下書きの一覧。
                「確認済み」をタップすると送信許可を登録します (初回タップで自動共有、複数人可)
              </p>
              {combinedDrafts.length === 0 ? (
                <Empty text="下書きはありません" />
              ) : (
                <ul className="divide-y divide-gray-100">
                  {combinedDrafts.map(d => {
                    const a = d.approval;
                    const isSent = !!a?.sent_at;
                    const approvalCount = a?.approval_count || 0;
                    const iApproved = a?.i_approved || false;
                    const expanded = expandedApproverDraftIds.has(d.draftId);
                    return (
                      <li key={d.draftId} className="px-4 sm:px-6 py-4 space-y-2">
                        <div className="flex items-start gap-3">
                          <FileEdit className="w-5 h-5 text-gray-400 flex-shrink-0 mt-0.5" />
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-2 mb-1 flex-wrap">
                              <p className="text-sm font-bold text-gray-900 truncate">{d.subject || '(件名なし)'}</p>
                              {isSent && <span className="px-1.5 py-0.5 text-[10px] bg-emerald-100 text-emerald-700 rounded">送信済</span>}
                              {!d.isOwn && (
                                <span className="px-1.5 py-0.5 text-[10px] bg-purple-100 text-purple-700 rounded">{d.ownerName} の下書き</span>
                              )}
                            </div>
                            <p className="text-xs text-gray-500 truncate">宛先: {d.to || '(未指定)'}</p>
                            {d.preview && (
                              <p className="text-xs text-gray-600 line-clamp-2 mt-1">{d.preview}</p>
                            )}
                          </div>
                        </div>

                        {/* アクション + 承認状況 */}
                        {!isSent && (
                          <div className="flex flex-wrap items-center gap-2 pt-1">
                            <button
                              type="button"
                              onClick={() => toggleConfirmDraft(d.draftId)}
                              className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors ${
                                iApproved
                                  ? 'bg-emerald-50 text-emerald-700 border-emerald-300'
                                  : 'bg-blue-50 hover:bg-blue-100 text-blue-700 border-blue-200'
                              }`}
                              title={iApproved ? '確認を取り消す' : '送信許可を出す'}
                            >
                              {iApproved
                                ? <><CheckCircle2 className="w-3.5 h-3.5" /> 確認済み (取消)</>
                                : <><Check className="w-3.5 h-3.5" /> 確認済み</>
                              }
                            </button>

                            {/* 確認した人の一覧トグル */}
                            <button
                              type="button"
                              onClick={() => toggleApproverExpand(d.draftId)}
                              disabled={approvalCount === 0}
                              className="inline-flex items-center gap-1 px-3 py-1.5 bg-white hover:bg-gray-50 text-gray-700 border border-gray-300 rounded-lg text-xs font-bold disabled:opacity-50 disabled:cursor-not-allowed"
                              title={approvalCount > 0 ? '確認した人を表示' : 'まだ誰も確認していません'}
                            >
                              <Users className="w-3.5 h-3.5" />
                              確認 {approvalCount}人
                              {approvalCount > 0 && (expanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />)}
                            </button>

                            {d.isOwn && a && (
                              <button
                                type="button"
                                onClick={() => unshareDraft(d.draftId)}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs text-gray-500 hover:bg-gray-100 rounded-lg"
                                title="共有 + 確認記録を取り消す"
                              >
                                共有取消
                              </button>
                            )}
                          </div>
                        )}

                        {/* 確認した人の一覧 (展開時) */}
                        {expanded && a && a.approvers.length > 0 && (
                          <div className="ml-1 pl-4 border-l-2 border-emerald-200 space-y-1">
                            {a.approvers.map(p => (
                              <div key={p.user_id} className="flex items-center gap-2 text-xs">
                                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 flex-shrink-0" />
                                <span className="text-gray-900 font-medium">{p.name}</span>
                                <span className="text-gray-400">
                                  {new Date(p.approved_at).toLocaleString('ja-JP', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                                </span>
                              </div>
                            ))}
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

      {/* メール本文プレビューモーダル */}
      {previewing && (
        <GmailPreviewModal
          state={previewing}
          onClose={() => setPreviewing(null)}
          onOpenInGmailApp={(threadId) => openInGmailApp(threadId)}
        />
      )}
    </div>
  );
}

// =============================
// メールプレビューモーダル
// =============================
function GmailPreviewModal({
  state, onClose, onOpenInGmailApp,
}: {
  state: { initial: GmailMessage | null; loading: boolean; data: (GmailMessage & { body: string; html: string }) | null; error: string | null };
  onClose: () => void;
  onOpenInGmailApp: (threadId: string) => void;
}) {
  const m = state.data || state.initial;
  const fromName = m?.from?.replace(/<.+>/, '').trim() || m?.from || '';
  const toStr = m?.to || '';
  const dateStr = m?.date ? new Date(m.date).toLocaleString('ja-JP') : '';
  const html = state.data?.html || '';
  const body = state.data?.body || '';
  return (
    // アプリのヘッダー下からモーダルを表示するため、top をヘッダー高さ分だけ下げる。
    // 値: safe-area-inset-top (iOS ノッチ) + 56px (Dashboard ヘッダー高さ実測)
    // 背景は白で統一し、件名バーと本文の境目を消す。
    <div
      className="fixed left-0 right-0 bottom-0 z-[70] flex flex-col bg-white"
      style={{ top: 'calc(env(safe-area-inset-top, 0px) + 56px)' }}
      onClick={onClose}
    >
      <div
        className="flex items-center gap-3 px-3 sm:px-4 py-3 bg-white text-gray-900 border-b border-gray-100"
        onClick={(e) => e.stopPropagation()}
      >
        <Mail className="w-5 h-5 flex-shrink-0 text-red-500" />
        <p className="flex-1 min-w-0 text-sm font-bold truncate">{m?.subject || '(件名なし)'}</p>
        {m?.threadId && (
          <button
            type="button"
            onClick={() => onOpenInGmailApp(m.threadId)}
            className="flex-shrink-0 inline-flex items-center gap-1 px-2.5 py-1.5 bg-red-50 hover:bg-red-100 text-red-700 border border-red-200 rounded-lg text-xs font-bold"
            title="Gmail アプリで開く"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            <span>Gmail で開く</span>
          </button>
        )}
        <button
          type="button"
          onClick={onClose}
          className="flex-shrink-0 p-1.5 text-gray-600 hover:text-gray-900 hover:bg-gray-100 rounded-lg"
          aria-label="閉じる"
        >
          <X className="w-5 h-5" />
        </button>
      </div>
      <div
        className="flex-1 min-h-0 overflow-auto bg-white"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="max-w-3xl mx-auto">
          {/* メタ情報 */}
          <div className="px-4 sm:px-6 py-3 border-b border-gray-100 bg-gray-50 space-y-1 text-xs sm:text-sm">
            <div><span className="text-gray-500">差出人: </span><span className="text-gray-900 break-all">{fromName}</span></div>
            {toStr && <div><span className="text-gray-500">宛先: </span><span className="text-gray-900 break-all">{toStr}</span></div>}
            {dateStr && <div><span className="text-gray-500">日時: </span><span className="text-gray-900">{dateStr}</span></div>}
          </div>
          {/* 本文 */}
          <div className="p-4 sm:p-6">
            {state.loading ? (
              <div className="py-12 flex items-center justify-center">
                <Loader2 className="w-6 h-6 animate-spin text-red-500" />
              </div>
            ) : state.error ? (
              <div className="py-6 text-center">
                <AlertTriangle className="w-8 h-8 text-amber-500 mx-auto mb-2" />
                <p className="text-sm text-red-700">{state.error}</p>
              </div>
            ) : html ? (
              <iframe
                title="email-html"
                srcDoc={`<!doctype html><meta charset="utf-8"><base target="_blank"><style>body{font-family:-apple-system,BlinkMacSystemFont,'Hiragino Sans','Yu Gothic',sans-serif;font-size:14px;color:#1f2937;margin:0;padding:0;line-height:1.6;word-break:break-word}img{max-width:100%;height:auto}a{color:#2563eb}table{max-width:100%}</style>${html}`}
                sandbox="allow-popups allow-popups-to-escape-sandbox"
                className="w-full bg-white"
                style={{ minHeight: '60vh', border: 0 }}
              />
            ) : body ? (
              <pre className="whitespace-pre-wrap break-words text-sm text-gray-800 font-sans">{body}</pre>
            ) : (
              <p className="text-sm text-gray-500 text-center py-6">本文がありません</p>
            )}
          </div>
        </div>
      </div>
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

// Gmail アプリで開く (なければブラウザ)。Capacitor / モバイル / デスクトップ判別。
//   - iOS: googlegmail:// スキームでアプリ起動。インストール済みなら OS が引き取る。
//     インストールされていない場合は時間内に visibility が変わらないことを検知して
//     web にフォールバック。
//   - Android: intent:// 形式で Gmail パッケージを直接指定し、未インストール時の
//     S.browser_fallback_url を web URL にしておく (OS が自動でフォールバック)。
//   - デスクトップ: そのまま web の Gmail を新規タブで開く。
function openInGmailApp(threadId: string) {
  const ua = (navigator.userAgent || '').toLowerCase();
  const isAndroid = ua.includes('android');
  const isIOS = /iphone|ipad|ipod/.test(ua);
  const webUrl = `https://mail.google.com/mail/u/0/#inbox/${threadId}`;

  if (isAndroid) {
    // Android intent → Gmail app or fallback to web
    const intentUrl = `intent://#Intent;scheme=googlegmail;package=com.google.android.gm;S.browser_fallback_url=${encodeURIComponent(webUrl)};end`;
    window.location.href = intentUrl;
    return;
  }

  if (isIOS) {
    // iOS: try Gmail app scheme, fall back to web after a short delay if app didn't take over
    let appOpened = false;
    const onVis = () => { if (document.hidden) appOpened = true; };
    document.addEventListener('visibilitychange', onVis);
    window.location.href = 'googlegmail://';
    window.setTimeout(() => {
      document.removeEventListener('visibilitychange', onVis);
      if (!appOpened) {
        window.open(webUrl, '_blank', 'noopener,noreferrer');
      }
    }, 1200);
    return;
  }

  // Desktop
  window.open(webUrl, '_blank', 'noopener,noreferrer');
}

function MessageRow({ m, onDismiss, onOpenPreview }: { m: GmailMessage; onDismiss?: () => void; onOpenPreview?: () => void }) {
  const fromName = m.from?.replace(/<.+>/, '').trim() || m.from;
  const dateStr = m.date ? new Date(m.date).toLocaleString('ja-JP', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  return (
    <li
      className={`px-4 sm:px-6 py-3 flex items-start gap-3 transition-colors ${onOpenPreview ? 'cursor-pointer hover:bg-red-50/30 active:bg-red-50' : ''}`}
      onClick={() => onOpenPreview?.()}
    >
      <Mail className="w-5 h-5 text-red-400 flex-shrink-0 mt-0.5" />
      <div className="flex-1 min-w-0">
        <div className="flex items-center justify-between gap-2">
          <p className="text-sm font-bold text-gray-900 truncate">{m.subject}</p>
          {dateStr && <span className="text-xs text-gray-400 flex-shrink-0">{dateStr}</span>}
        </div>
        <p className="text-xs text-gray-500 truncate">{fromName}</p>
        {m.snippet && <p className="text-xs text-gray-600 line-clamp-2 mt-0.5">{m.snippet}</p>}
      </div>
      <div className="flex flex-col sm:flex-row items-end sm:items-center gap-1.5 flex-shrink-0" onClick={(e) => e.stopPropagation()}>
        <button
          type="button"
          onClick={() => onOpenPreview?.()}
          disabled={!onOpenPreview}
          className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-red-50 hover:bg-red-100 text-red-700 border border-red-200 rounded-lg text-xs font-bold disabled:opacity-50"
          title="プレビューを開く"
        >
          <ExternalLink className="w-3.5 h-3.5" />
          開く
        </button>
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
