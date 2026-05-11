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
import { useEffect, useRef, useState } from 'react';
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
  message_id: string | null;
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
  currentUserRole,
  onBack,
}: GmailSettingsProps) {
  const supabase = createClient();
  const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;

  // 連携状態キャッシュ (Gmail タブを開いた瞬間にタブやリストを描画開始するため)
  const statusCacheKey = `kw-gmail-status:${organizationId}`;
  const statusCache = (() => {
    try {
      const raw = localStorage.getItem(statusCacheKey);
      if (!raw) return null;
      return JSON.parse(raw) as { connected: boolean; email: string | null; connectedByName: string | null };
    } catch { return null; }
  })();
  const writeStatusCache = (v: { connected: boolean; email: string | null; connectedByName: string | null }) => {
    try { localStorage.setItem(statusCacheKey, JSON.stringify(v)); } catch { /* ignore */ }
  };

  // キャッシュがあれば「未連携で待つ画面」をスキップして即タブ表示
  const [statusLoading, setStatusLoading] = useState(!statusCache);
  const [connected, setConnected] = useState(!!statusCache?.connected);
  const [connectedEmail, setConnectedEmail] = useState<string | null>(statusCache?.email || null);
  const [connectedByName, setConnectedByName] = useState<string | null>(statusCache?.connectedByName || null);
  const [oauthClientId, setOauthClientId] = useState<string | null>(null);
  const [oauthConfigured, setOauthConfigured] = useState(true);
  const [connecting, setConnecting] = useState(false);

  const [tab, setTab] = useState<GmailTab>('inbox');

  // localStorage キャッシュ (タブ切替・再訪時のロード待ち時間ゼロ化)
  const inboxCacheKey = `kw-gmail-inbox:${organizationId}`;
  const unrepliedCacheKey = `kw-gmail-unreplied:${organizationId}`;
  const draftsCacheKey = `kw-gmail-drafts:${organizationId}`;
  const readCache = <T,>(key: string): T | null => {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      return JSON.parse(raw) as T;
    } catch { return null; }
  };
  const writeCache = (key: string, data: unknown) => {
    try { localStorage.setItem(key, JSON.stringify(data)); } catch { /* ignore */ }
  };

  // 受信箱 (キャッシュからの初期復元あり)
  const [inbox, setInbox] = useState<GmailMessage[]>(() => readCache<GmailMessage[]>(inboxCacheKey) || []);
  const [inboxLoading, setInboxLoading] = useState(false);

  // 未返信
  const [unreplied, setUnreplied] = useState<GmailMessage[]>(() => readCache<GmailMessage[]>(unrepliedCacheKey) || []);
  const [unrepliedLoading, setUnrepliedLoading] = useState(false);

  // 下書き
  const [drafts, setDrafts] = useState<GmailDraft[]>(() => readCache<GmailDraft[]>(draftsCacheKey) || []);
  const [draftsLoading, setDraftsLoading] = useState(false);

  // 承認 (組織共有された下書き) - 下書きタブで参照
  const [approvals, setApprovals] = useState<DraftApproval[]>([]);
  const [approvalsLoading, setApprovalsLoading] = useState(false);

  // 各下書き行で「確認したN人」を展開しているか
  const [expandedApproverDraftIds, setExpandedApproverDraftIds] = useState<Set<string>>(new Set());

  // 直近に押された確認ボタンの draftId (パルスアニメ用、~0.4 秒)
  const [pulsedConfirmDraftId, setPulsedConfirmDraftId] = useState<string | null>(null);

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
      const r = await fetch(`${apiBase}/organizations/${organizationId}/gmail/message?${params.toString()}`, {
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

  // 初回: 連携状態 + OAuth 設定確認 (団体単位)
  // キャッシュがあれば statusLoading は false で開始しているのでスピナー出さず
  // 裏で fresh 同期する。キャッシュなしのときだけ最初に立てる。
  const loadStatus = async () => {
    const hasStatusCache = !!statusCache;
    if (!hasStatusCache) setStatusLoading(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const headers = { Authorization: `Bearer ${session.access_token}` };
      const [statusRes, configRes] = await Promise.all([
        fetch(`${apiBase}/organizations/${organizationId}/gmail/status`, { headers }),
        fetch(`${apiBase}/me/gmail/oauth-config`, { headers }),
      ]);
      const sj = await statusRes.json();
      const cj = await configRes.json();
      if (statusRes.ok) {
        setConnected(!!sj.connected);
        setConnectedEmail(sj.email || null);
        setConnectedByName(sj.connectedByName || null);
        writeStatusCache({
          connected: !!sj.connected,
          email: sj.email || null,
          connectedByName: sj.connectedByName || null,
        });
      }
      if (configRes.ok) {
        setOauthClientId(cj.clientId || null);
        setOauthConfigured(!!cj.configured);
      }
    } catch (e) {
      console.error('[Gmail] status load error:', e);
    } finally {
      if (!hasStatusCache) setStatusLoading(false);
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
        const res = await fetch(`${apiBase}/organizations/${organizationId}/gmail/connect`, {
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
    await fetch(`${apiBase}/organizations/${organizationId}/gmail/disconnect`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    setConnected(false);
    setConnectedEmail(null);
    setConnectedByName(null);
    setInbox([]); setUnreplied([]); setDrafts([]); setApprovals([]);
    // すべてのキャッシュを破棄 (古いメールが復活しないように)
    try {
      localStorage.removeItem(statusCacheKey);
      localStorage.removeItem(inboxCacheKey);
      localStorage.removeItem(unrepliedCacheKey);
      localStorage.removeItem(draftsCacheKey);
    } catch { /* ignore */ }
  };

  // データ取得 (キャッシュ優先 + バックグラウンド更新)
  // キャッシュがあれば即時表示し、ローダーは出さない。
  // 新規 (キャッシュなし) のときだけスピナー表示。
  const loadInbox = async () => {
    const hasCache = inbox.length > 0;
    if (!hasCache) setInboxLoading(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const r = await fetch(`${apiBase}/organizations/${organizationId}/gmail/inbox?limit=20`, { headers: { Authorization: `Bearer ${session.access_token}` } });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || '取得失敗');
      const list = (j.messages || []) as GmailMessage[];
      setInbox(list);
      writeCache(inboxCacheKey, list);
    } catch (e: any) {
      if (!hasCache) setError(e?.message || 'エラー');
    } finally {
      if (!hasCache) setInboxLoading(false);
    }
  };
  const loadUnreplied = async () => {
    const hasCache = unreplied.length > 0;
    if (!hasCache) setUnrepliedLoading(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const r = await fetch(`${apiBase}/organizations/${organizationId}/gmail/unreplied?days=30`, { headers: { Authorization: `Bearer ${session.access_token}` } });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || '取得失敗');
      const list = (j.threads || []) as GmailMessage[];
      setUnreplied(list);
      writeCache(unrepliedCacheKey, list);
    } catch (e: any) {
      if (!hasCache) setError(e?.message || 'エラー');
    } finally {
      if (!hasCache) setUnrepliedLoading(false);
    }
  };
  const loadDrafts = async () => {
    const hasCache = drafts.length > 0;
    if (!hasCache) setDraftsLoading(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const r = await fetch(`${apiBase}/organizations/${organizationId}/gmail/drafts-list`, { headers: { Authorization: `Bearer ${session.access_token}` } });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || '取得失敗');
      const list = (j.drafts || []) as GmailDraft[];
      setDrafts(list);
      writeCache(draftsCacheKey, list);
    } catch (e: any) {
      if (!hasCache) setError(e?.message || 'エラー');
    } finally {
      if (!hasCache) setDraftsLoading(false);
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
  // - 裏で API 呼び出し
  // - 取消パスは silent refetch を行わない (Postgres レプリカ遅延で古い状態が
  //   返ってボタンが一瞬戻る現象を防ぐため、楽観的状態を信頼する)
  // - 新規共有時のみ、share API のレスポンスに含まれる正式 approval ID で
  //   楽観的レコードを差し替える (refetch は不要)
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

    // タップフィードバック (0.4 秒だけスケールパルス)
    setPulsedConfirmDraftId(draftId);
    window.setTimeout(() => {
      setPulsedConfirmDraftId(prev => (prev === draftId ? null : prev));
    }, 400);

    // ----- 楽観的更新 -----
    setApprovals(prev => {
      const idx = prev.findIndex(a => a.draft_id === draftId);
      if (idx >= 0) {
        if (wasApproved) {
          return prev.map((a, i) => i === idx ? {
            ...a,
            i_approved: false,
            approval_count: Math.max(0, (a.approval_count || 0) - 1),
            approvers: (a.approvers || []).filter(p => p.user_id !== currentUserId),
          } : a);
        }
        return prev.map((a, i) => i === idx ? {
          ...a,
          i_approved: true,
          approval_count: (a.approval_count || 0) + 1,
          approvers: [...(a.approvers || []), myApprover],
        } : a);
      }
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

    // ----- 裏でサーバー反映 (silent refetch なし) -----
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const headers = { Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' };

      if (wasApproved && existing) {
        // 取消: API のみ。state は楽観的のまま (refetch しない)
        const r = await fetch(`${apiBase}/organizations/${organizationId}/gmail/drafts/unapprove`, {
          method: 'POST', headers,
          body: JSON.stringify({ approvalId: existing.id }),
        });
        if (!r.ok) {
          const j = await r.json().catch(() => ({}));
          throw new Error(j.error || '取消に失敗しました');
        }
      } else {
        if (!existing) {
          // 新規共有: API のレスポンスに含まれる正式 approval を取得して
          // 楽観的レコードの id だけ差し替える (他フィールドは楽観的を維持)
          const r = await fetch(`${apiBase}/organizations/${organizationId}/gmail/drafts/share`, {
            method: 'POST', headers, body: JSON.stringify({ draftId }),
          });
          if (!r.ok) {
            const j = await r.json().catch(() => ({}));
            throw new Error(j.error || '共有に失敗しました');
          }
          const j = await r.json().catch(() => ({}));
          if (j.approval?.id) {
            setApprovals(prev => prev.map(a => a.draft_id === draftId ? { ...a, id: j.approval.id } : a));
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
      // ★ refetch を行わない。楽観的状態がそのまま継続。
      //   他のユーザーの承認は次回タブ切替やリフレッシュ時にまとめて反映される。
    } catch (e: any) {
      setError(e?.message || '確認操作に失敗しました');
      // エラー時のみフルリロード
      await loadApprovals();
    }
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
                {connected
                  ? `${connectedEmail || '連携中'}${connectedByName ? ` (${connectedByName} が連携)` : ''}`
                  : '未連携'}
              </p>
            </div>
          </div>
          {connected && currentUserRole === 'admin' && (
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
          {currentUserRole === 'admin' ? (
            <>
              <p className="text-sm text-gray-600 mb-4">
                Gmail アドレスと連携すると、団体メンバー全員の Gmail 機能で受信箱・未返信・下書きを共有して利用できます。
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
                読み取り (gmail.readonly) と送信 (gmail.send) のスコープを使用します。連携・解除は管理者のみが可能です。
              </p>
            </>
          ) : (
            <>
              <p className="text-sm text-gray-600 mb-2">
                Gmail はまだ連携されていません。
              </p>
              <p className="text-xs text-gray-500">
                連携は管理者権限のメンバーのみが行えます。団体管理者に連携を依頼してください。
              </p>
            </>
          )}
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
                        // 確認ダイアログを挟む (誤タップ防止 + 団体全員から消えるので慎重に)
                        const ok = window.confirm(
                          `このメールを未返信リストから非表示にします。\n` +
                          `件名: ${m.subject || '(件名なし)'}\n\n` +
                          `※ 確認済みは団体メンバー全員に反映されます。よろしいですか?`,
                        );
                        if (!ok) return;
                        // 楽観的にリストから除去
                        setUnreplied(prev => prev.filter(x => x.threadId !== m.threadId));
                        try {
                          const { data: { session } } = await supabase.auth.getSession();
                          if (!session) return;
                          await fetch(`${apiBase}/organizations/${organizationId}/gmail/unreplied/dismiss`, {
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
            <SectionCard title="下書き" icon={FileEdit} loading={draftsLoading || approvalsLoading} onRefresh={() => { loadDrafts(); loadApprovals(); }}>
              <p className="px-4 sm:px-6 py-2 text-xs text-gray-500 bg-gray-50 border-b border-gray-100">
                下書きの一覧です。「確認済み」をタップすると、確認したメンバーの一覧に追加されます
              </p>
              {combinedDrafts.length === 0 ? (
                <Empty text="下書きはありません" />
              ) : (
                <ul className="divide-y divide-gray-100">
                  {combinedDrafts.map(d => {
                    const a = d.approval;
                    const approvalCount = a?.approval_count || 0;
                    const iApproved = a?.i_approved || false;
                    const expanded = expandedApproverDraftIds.has(d.draftId);
                    // 下書きのメッセージ ID を取得 (自分の下書きはGmail API から直接、共有された他人の下書きは approvals に保存された message_id)
                    const draftMessageId = (drafts.find(x => x.id === d.draftId)?.messageId) || a?.message_id || null;
                    return (
                      <li key={d.draftId} className="px-4 sm:px-6 py-4 space-y-2">
                        {/* タップ可能領域: 本文プレビュー (件名・宛先・スニペットの行) */}
                        <div
                          className="flex items-start gap-3 -mx-2 px-2 py-1 rounded-lg cursor-pointer hover:bg-red-50/30 active:bg-red-50 transition-colors"
                          onClick={() => {
                            if (draftMessageId) {
                              openPreview({
                                id: draftMessageId,
                                subject: d.subject,
                                from: d.ownerName,
                                to: d.to,
                                snippet: d.preview,
                              });
                            }
                          }}
                          title={draftMessageId ? '本文プレビューを開く' : ''}
                        >
                          <FileEdit className="w-5 h-5 text-gray-400 flex-shrink-0 mt-0.5" />
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-2 mb-1 flex-wrap">
                              <p className="text-sm font-bold text-gray-900 truncate">{d.subject || '(件名なし)'}</p>
                              {!d.isOwn && (
                                <span className="px-1.5 py-0.5 text-[10px] bg-gray-100 text-gray-600 rounded">{d.ownerName}</span>
                              )}
                            </div>
                            <p className="text-xs text-gray-500 truncate">宛先: {d.to || '(未指定)'}</p>
                            {d.preview && (
                              <p className="text-xs text-gray-600 line-clamp-2 mt-1">{d.preview}</p>
                            )}
                          </div>
                        </div>

                        {/* アクション: 確認済みトグル + 確認したメンバー一覧 (タップが行プレビューに伝播しないように分離) */}
                        <div
                          className="flex flex-wrap items-center gap-2 pt-1"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            onClick={() => toggleConfirmDraft(d.draftId)}
                            className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold border transition-all duration-200 active:scale-95 ${
                              iApproved
                                ? 'bg-emerald-50 text-emerald-700 border-emerald-300'
                                : 'bg-blue-50 hover:bg-blue-100 text-blue-700 border-blue-200'
                            } ${pulsedConfirmDraftId === d.draftId ? 'animate-pin-pulse' : ''}`}
                            title={iApproved ? '確認を取り消す' : '確認済みにする'}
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
                            title={approvalCount > 0 ? '確認したメンバーを表示' : 'まだ誰も確認していません'}
                          >
                            <Users className="w-3.5 h-3.5" />
                            確認 {approvalCount}人
                            {approvalCount > 0 && (expanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />)}
                          </button>
                        </div>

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
  // iframe は本文長に応じて高さを自動調整する。
  // 固定 minHeight だと長文 HTML メールが iframe 内スクロールに退化し、
  // iOS WebView で完全にスクロール不能になる現象があるため、
  // 中身の高さを測って iframe 自体を引き伸ばし、外側の overflow-auto で
  // スクロールさせる。
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [iframeHeight, setIframeHeight] = useState<number | null>(null);
  // 別のメールを開いたら高さをリセット
  useEffect(() => { setIframeHeight(null); }, [m?.id]);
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
                ref={iframeRef}
                title="email-html"
                // 重要: iframe 内部の overflow は触らない。
                // 測定が成功すれば iframe 自体が伸びて外側 overflow-auto がスクロールを担う。
                // 測定が失敗 (iOS WebKit の srcDoc+sandbox 同一オリジン制限等) しても、
                // iframe 自身の内部スクロールがフォールバックとして機能する。
                srcDoc={`<!doctype html><html><head><meta charset="utf-8"><base target="_blank"><style>body{font-family:-apple-system,BlinkMacSystemFont,'Hiragino Sans','Yu Gothic',sans-serif;font-size:14px;color:#1f2937;margin:0;padding:0;line-height:1.6;word-break:break-word;background:#fff}img{max-width:100%;height:auto}a{color:#2563eb}table{max-width:100%}</style></head><body>${html}</body></html>`}
                sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
                scrolling="yes"
                onLoad={() => {
                  const iframe = iframeRef.current;
                  if (!iframe) return;
                  const measure = () => {
                    try {
                      const doc = iframe.contentDocument;
                      if (!doc) return;
                      const h = Math.max(
                        doc.body?.scrollHeight || 0,
                        doc.documentElement?.scrollHeight || 0,
                        doc.body?.offsetHeight || 0,
                        doc.documentElement?.offsetHeight || 0,
                      );
                      // 不自然に小さい値 (空ドキュメント直後など) は捨てる
                      if (h > 32) setIframeHeight((prev) => (prev && Math.abs(prev - h) < 4 ? prev : h));
                    } catch { /* 同一オリジンでアクセス不可な環境では諦める。iframe 内部スクロールにフォールバック */ }
                  };
                  // 即時 + 画像読み込み完了を見込んだ複数回再計測
                  measure();
                  [50, 150, 400, 900, 2000, 4000].forEach((d) => setTimeout(measure, d));
                  // 動的コンテンツ (画像遅延ロード等) にも追従
                  try {
                    const doc = iframe.contentDocument;
                    if (doc?.body && typeof ResizeObserver !== 'undefined') {
                      const ro = new ResizeObserver(() => measure());
                      ro.observe(doc.body);
                      // iframe アンロード時のクリーンアップ
                      const cleanup = () => { try { ro.disconnect(); } catch {} };
                      iframe.addEventListener('beforeunload', cleanup);
                      doc.defaultView?.addEventListener?.('unload', cleanup);
                    }
                  } catch {}
                }}
                className="w-full bg-white block"
                style={{
                  // 測定成功時: 中身ぴったり (外側スクロール)
                  // 測定失敗時: 本文長から推定した高めの値で固定 (iframe 内部スクロール)
                  // どちらのフォールバックでも長文メールがスクロールできるようにする
                  height: iframeHeight
                    ? `${iframeHeight}px`
                    : `${Math.max(480, Math.min(html.length * 0.4, 8000))}px`,
                  border: 0,
                }}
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

// Gmail アプリ (なければブラウザ) を「普通に」開く。スレッド固有遷移は行わない。
//   - iOS: googlegmail:// スキームで Gmail アプリを起動。未インストールなら
//     1.2 秒の visibility 変化を見て web 版にフォールバック。
//   - Android: intent:// で Gmail パッケージを直接指定して起動。
//     未インストール時は S.browser_fallback_url の web URL に自動フォールバック。
//   - デスクトップ: web 版 Gmail を新規タブで開く。
// threadId 引数は互換性のために残しているが、現在は使用しない。
function openInGmailApp(_threadId?: string) {
  const ua = (navigator.userAgent || '').toLowerCase();
  const isAndroid = ua.includes('android');
  const isIOS = /iphone|ipad|ipod/.test(ua);
  const webUrl = 'https://mail.google.com/mail/u/0/';

  if (isAndroid) {
    const intentUrl =
      `intent://#Intent;scheme=googlegmail;package=com.google.android.gm;` +
      `S.browser_fallback_url=${encodeURIComponent(webUrl)};end`;
    window.location.href = intentUrl;
    return;
  }

  if (isIOS) {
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
