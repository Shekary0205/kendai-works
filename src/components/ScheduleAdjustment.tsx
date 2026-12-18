import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  Plus, X, Trash2, Link2, Calendar, Loader2, Clock, Lock, Unlock, ChevronLeft, ChevronRight, Pencil, CheckCircle,
  Share2, MoreHorizontal, Search, Bell, Check, CalendarPlus, Users,
} from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId, publicAnonKey } from '../utils/supabase/info';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { useBackButtonClose } from '../hooks/useBackButtonClose';
import { usePcLayout } from '../hooks/usePcLayout';
import { PcPageHead, pcWide } from './PcPageHead';
import { PcMenuButton } from './PcMenuButton';
import { ConfirmDialog } from './ConfirmDialog';
import { MemberSearchInput, useMemberSearch } from './MemberSearchInput';
import { kwToast } from '../utils/kwToast';
import { TimeField, TimeRangeField } from './TimePicker';
import {
  ScheduleResultsMatrix, ScheduleResponseForm, ScheduleComments, ScheduleSheet, ResponseDetail, CandidateBreakdown,
  responseActionIcons, Candidate, PollResponse, Mark,
  loadMyEditTokens, saveMyEditToken, removeMyEditToken,
  WEEKDAY_JA, toDateKey, parseDateKey, buildCandidate, candidateDate, candidateTimes, candidateOneLine, sortCandidates,
  formatDeadline, formatTimeRange, tallyCandidate,
} from './scheduleShared';

interface OrgMember { id: string; name: string }

interface ScheduleAdjustmentProps {
  organizationName: string;
  organizationId: string;
  currentUserId: string;
  currentUserName?: string;
  currentUserRole?: string;
  organizationMembers?: OrgMember[];
  /** 通知から開いたときに、最初に開く日程調整の ID */
  initialPollId?: string | null;
  onInitialPollHandled?: () => void;
  onBack: () => void;
}

// 一覧の1行
interface Poll {
  id: string;
  title: string;
  description?: string;
  candidates: Candidate[];
  public_token: string;
  status: 'active' | 'closed';
  deadline?: string | null;
  target_user_ids?: string[];
  reminded_at?: string | null;
  created_by: string;
  created_by_name?: string;
  created_at: string;
  responseCount?: number;
  isOwner?: boolean;
  isOpen?: boolean;
  myResponded?: boolean;
  isTarget?: boolean;
  unansweredCount?: number;
}

// 詳細（公開トークンで取得した内容）
interface PollDetailData {
  poll: {
    id: string;
    title: string;
    description?: string;
    candidates: Candidate[];
    status: 'active' | 'closed';
    deadline?: string | null;
    isOpen: boolean;
    createdBy?: string;
    createdByName?: string;
    targetUserIds: string[];
    remindedAt?: string | null;
  };
  responses: PollResponse[];
  viewerCanManage: boolean;
  viewer: { name: string; isMember: boolean } | null;
}

type Filter = 'all' | 'todo' | 'open' | 'closed';

const base = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;
// 共有リンク: /s/<token>（Vercel の api/schedule-link が OGP を付与し /?schedule=<token> へ転送する。
// LINE 等のプレビューで「日程調整」のリンクだと分かる）
// LINE のトークで開いても、ふだんのブラウザ (アプリが入っていればアプリ) で開くよう openExternalBrowser=1 を付ける
const shareUrl = (token: string) => `${window.location.origin}/s/${token}?openExternalBrowser=1`;
const canNativeShare = typeof navigator !== 'undefined' && typeof (navigator as any).share === 'function';

// 画面の土台（灰色の背景・スクロール・safe-area は Dashboard 側の包みが持つ）
const rootBase: React.CSSProperties = { overflow: 'visible', minHeight: '100%', maxWidth: 672, margin: '0 auto', background: 'transparent' };
const actionbarStyle: React.CSSProperties = { position: 'sticky', bottom: 0, zIndex: 2, background: 'linear-gradient(to top, var(--kw-bg) 70%, transparent)', paddingBottom: 'calc(16px + env(safe-area-inset-bottom, 0px))' };
const fullActionbar: React.CSSProperties = { position: 'sticky', bottom: 0, zIndex: 2, marginTop: 'auto', background: 'linear-gradient(to top, var(--kw-bg) 70%, transparent)', paddingBottom: 'calc(16px + env(safe-area-inset-bottom, 0px))' };
// PC の窓: 下の主ボタンは右に寄せる
const pcActionbar: React.CSSProperties = { ...fullActionbar, justifyContent: 'flex-end' };
const pcActionBtn: React.CSSProperties = { flex: '0 1 260px' };
const menuRow: React.CSSProperties = { width: '100%', textAlign: 'left' };
const iconS: React.CSSProperties = { width: 20, height: 20, flex: 'none' };

async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch {}
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.focus(); ta.select();
    const ok = document.execCommand('copy'); document.body.removeChild(ta); return ok;
  } catch { return false; }
}

async function copyLink(token: string) {
  const ok = await copyText(shareUrl(token));
  if (ok) kwToast('回答リンクをコピーしました');
  else kwToast('コピーできませんでした。リンクを長押ししてコピーしてください', 'error');
}

async function shareLink(title: string, token: string) {
  try {
    await (navigator as any).share({
      title: `【日程調整】${title}`,
      text: `「${title}」の日程調整です。候補日時の参加可否を回答してください。`,
      url: shareUrl(token),
    });
  } catch { /* キャンセル */ }
}

// 共有URLの表示。折り返して全体を見せ、タップで全選択できるようにする
function ShareUrlText({ url }: { url: string }) {
  const selectAll = (el: HTMLElement) => {
    try {
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    } catch {}
  };
  return (
    <div
      onClick={(e) => selectAll(e.currentTarget)}
      style={{ wordBreak: 'break-all', lineHeight: 1.5, fontSize: 13, userSelect: 'all', WebkitUserSelect: 'all', cursor: 'text', minWidth: 0 }}
    >
      {url}
    </div>
  );
}

// 画面全体に重ねる画面（詳細・フォーム）。PC では pc.css で中央の窓になる
function FullScreen({ children, wide, z = 50, label }: { children: React.ReactNode; wide?: boolean; z?: number; label?: string }) {
  return createPortal(
    <div
      className={`kw kw-full kw-enter${wide ? ' is-wide' : ''}`}
      role="dialog"
      aria-label={label}
      style={{ position: 'fixed', inset: 0, zIndex: z, overflowX: 'hidden', overflowY: 'auto', overscrollBehavior: 'contain', paddingTop: 'env(safe-area-inset-top, 0px)' }}
    >
      <div style={{ width: '100%', maxWidth: 672, margin: '0 auto', minHeight: '100%', display: 'flex', flexDirection: 'column', flex: 1 }}>
        {children}
      </div>
    </div>,
    document.body
  );
}

// 締切などから「受付中か」を端末側でも判定（サーバーの isOpen が来る前や、時間が過ぎたとき用）
function pollOpen(p: { status: string; deadline?: string | null; isOpen?: boolean }) {
  if (p.status !== 'active') return false;
  if (p.deadline && new Date(p.deadline).getTime() <= Date.now()) return false;
  return p.isOpen !== false;
}

// ===============================================================
// 本体
// ===============================================================
export function ScheduleAdjustment({
  organizationName, organizationId, currentUserId, currentUserName, currentUserRole,
  organizationMembers = [], initialPollId, onInitialPollHandled, onBack,
}: ScheduleAdjustmentProps) {
  void organizationName;
  const supabase = createClient();
  const isPc = usePcLayout();
  // PC は左に一覧、右に選んだ日程調整（.pc-split / .pc-pane）
  const root = isPc ? { ...pcWide(rootBase), margin: 0 } : rootBase;

  const [polls, setPolls] = useState<Poll[]>([]);
  const [isAdmin, setIsAdmin] = useState(currentUserRole === 'admin' || currentUserRole === 'attendance_manager');
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');

  // 詳細
  const [openId, setOpenId] = useState<string | null>(null);
  const [detail, setDetail] = useState<PollDetailData | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const activeIdRef = useRef<string | null>(null);
  const [myTokens, setMyTokens] = useState<Record<string, string>>({});

  // 作成・編集
  const [editor, setEditor] = useState<{ mode: 'create' } | { mode: 'edit'; poll: Poll } | null>(null);
  const [createdPoll, setCreatedPoll] = useState<Poll | null>(null);

  // 詳細の上に重ねるもの
  const [respond, setRespond] = useState<{ response: PollResponse | null; asSelf: boolean } | null>(null);
  const [submittingResp, setSubmittingResp] = useState(false);
  const [viewResp, setViewResp] = useState<PollResponse | null>(null);
  const [viewCand, setViewCand] = useState<Candidate | null>(null);
  const [linkTarget, setLinkTarget] = useState<PollResponse | null>(null);
  const [toCalendar, setToCalendar] = useState<Candidate | null>(null);
  const [showMenu, setShowMenu] = useState(false);
  const [confirm, setConfirm] = useState<{ title: string; message: string; confirmText: string; danger?: boolean; run: () => void } | null>(null);

  const memberName = useMemo(() => new Map(organizationMembers.map(m => [m.id, m.name])), [organizationMembers]);
  const openPoll = polls.find(p => p.id === openId) || null;

  const token = useCallback(async () => {
    const { data: { session } } = await supabase.auth.getSession();
    return session?.access_token || '';
  }, [supabase]);

  const api = useCallback(async (path: string, init: RequestInit = {}) => {
    const t = await token();
    const res = await fetch(`${base}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${t || publicAnonKey}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...(init.headers || {}) },
    });
    const r = await res.json().catch(() => ({}));
    return { ok: res.ok && (r.success || r.valid), status: res.status, r };
  }, [token]);

  const fetchPolls = useCallback(async () => {
    try {
      const t = await token();
      if (!t) { setLoading(false); return; }
      const { ok, r } = await api(`/organizations/${organizationId}/schedule-polls`);
      if (ok) { setPolls(r.polls || []); setIsAdmin(!!r.isAdmin); }
    } catch (e) { console.error('[Schedule] list error', e); }
    finally { setLoading(false); }
  }, [organizationId, token, api]);

  const loadDetail = useCallback(async (poll: Poll) => {
    if (activeIdRef.current !== poll.id) return;
    try {
      const { ok, r } = await api(`/schedule-polls/by-token/${poll.public_token}`);
      if (activeIdRef.current !== poll.id) return; // 別の日程調整へ移動していたら捨てる
      if (ok) setDetail({ poll: r.poll, responses: r.responses || [], viewerCanManage: !!r.viewerCanManage, viewer: r.viewer || null });
      else kwToast(r.error || '日程調整を読み込めませんでした', 'error');
    } catch (e) {
      console.error('[Schedule] detail error', e);
      kwToast('日程調整を読み込めませんでした', 'error');
    } finally {
      if (activeIdRef.current === poll.id) setDetailLoading(false);
    }
  }, [api]);

  useEffect(() => { fetchPolls(); }, [fetchPolls]);

  // 更新ボタン/プルダウン更新で再取得
  useEffect(() => {
    const onRefresh = () => {
      fetchPolls();
      if (openPoll) loadDetail(openPoll);
    };
    window.addEventListener('appRefresh', onRefresh);
    return () => window.removeEventListener('appRefresh', onRefresh);
  }, [fetchPolls, loadDetail, openPoll]);

  const openDetail = useCallback((poll: Poll) => {
    activeIdRef.current = poll.id;
    setOpenId(poll.id);
    setDetail(null);
    setDetailLoading(true);
    // PC で別の日程調整に移ったときは、前の回答フォームや窓を閉じる
    setRespond(null);
    setViewResp(null);
    setViewCand(null);
    setMyTokens(loadMyEditTokens(poll.public_token));
    loadDetail(poll);
  }, [loadDetail]);

  const closeDetailNow = useCallback(() => {
    activeIdRef.current = null;
    setOpenId(null);
    setDetail(null);
    setShowMenu(false);
    setRespond(null);
  }, []);

  // 戻るボタン（端末・ブラウザ）で詳細を閉じる。PC は右の中身を閉じて一覧だけにする
  useBackButtonClose(!!openId, closeDetailNow);
  const backToList = () => window.history.back();

  // PC の左メニューで「日程調整」をもう一度押したら一覧へ戻る
  useEffect(() => {
    const onReselect = (e: Event) => {
      if ((e as CustomEvent).detail === 'schedule' && activeIdRef.current) window.history.back();
    };
    window.addEventListener('kw-nav-reselect', onReselect);
    return () => window.removeEventListener('kw-nav-reselect', onReselect);
  }, []);

  // 通知から開いたとき
  useEffect(() => {
    if (!initialPollId || loading) return;
    const p = polls.find(x => x.id === initialPollId);
    if (p) openDetail(p);
    else kwToast('この日程調整は見つかりませんでした', 'error');
    onInitialPollHandled?.();
  }, [initialPollId, loading, polls, openDetail, onInitialPollHandled]);

  // ===== 一覧の絞り込み =====
  const todoOf = (p: Poll) => pollOpen(p) && !!p.isTarget && !p.myResponded;
  const counts = {
    todo: polls.filter(todoOf).length,
    open: polls.filter(pollOpen).length,
    closed: polls.filter(p => !pollOpen(p)).length,
  };
  const visiblePolls = useMemo(() => {
    const q = query.trim().toLowerCase();
    return polls
      .filter(p => filter === 'all' ? true : filter === 'todo' ? todoOf(p) : filter === 'open' ? pollOpen(p) : !pollOpen(p))
      .filter(p => !q || p.title.toLowerCase().includes(q) || (p.description || '').toLowerCase().includes(q))
      .sort((a, b) => Number(pollOpen(b)) - Number(pollOpen(a)) || b.created_at.localeCompare(a.created_at));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [polls, filter, query]);

  // ===== 操作 =====
  const canManagePoll = (p: Poll | null) => !!p && (p.isOwner || p.created_by === currentUserId || isAdmin || !!(detail && activeIdRef.current === p.id && detail.viewerCanManage));

  const patchPoll = async (poll: Poll, body: Record<string, unknown>, done?: string) => {
    const { ok, r } = await api(`/organizations/${organizationId}/schedule-polls/${poll.id}`, { method: 'PATCH', body: JSON.stringify(body) });
    if (!ok) { kwToast(r.error || '更新に失敗しました', 'error'); return false; }
    if (done) kwToast(done);
    await fetchPolls();
    if (activeIdRef.current === poll.id) await loadDetail(poll);
    return true;
  };

  const toggleStatus = (poll: Poll) => {
    if (pollOpen(poll)) {
      setConfirm({ title: '締め切りますか', message: '締め切ると、回答の追加や変更ができなくなります。あとで再開できます。', confirmText: '締め切る', run: () => patchPoll(poll, { status: 'closed' }, '締め切りました') });
      return;
    }
    if (poll.deadline && new Date(poll.deadline).getTime() <= Date.now()) {
      setConfirm({ title: '締切日を過ぎています', message: '締切日をなしにして、回答の受付を再開しますか。締切日を決め直すときは「編集」から変えてください。', confirmText: '再開する', run: () => patchPoll(poll, { status: 'active', deadline: null }, '受付を再開しました') });
      return;
    }
    patchPoll(poll, { status: 'active' }, '受付を再開しました');
  };

  const deletePoll = (poll: Poll) => {
    setConfirm({
      title: '日程調整を削除しますか', message: `「${poll.title}」と、すべての回答を削除します。元に戻せません。`, confirmText: '削除する', danger: true,
      run: async () => {
        const { ok, r } = await api(`/organizations/${organizationId}/schedule-polls/${poll.id}`, { method: 'DELETE' });
        if (!ok) { kwToast(r.error || '削除に失敗しました', 'error'); return; }
        kwToast('削除しました');
        setPolls(prev => prev.filter(p => p.id !== poll.id));
        if (activeIdRef.current === poll.id) backToList();
      },
    });
  };

  const remind = (poll: Poll, unanswered: number) => {
    setConfirm({
      title: '未回答の人にお知らせしますか', message: `まだ回答していない ${unanswered}人 に、回答をお願いする通知を送ります。`, confirmText: '送る',
      run: async () => {
        const { ok, r } = await api(`/organizations/${organizationId}/schedule-polls/${poll.id}/remind`, { method: 'POST', body: '{}' });
        if (!ok) { kwToast(r.error || '送れませんでした', 'error'); return; }
        kwToast(`${r.count}人にお知らせしました`);
        if (activeIdRef.current === poll.id) loadDetail(poll);
      },
    });
  };

  const isMineResp = useCallback((r: PollResponse) => !!r.isMine || !!myTokens[r.id], [myTokens]);

  const submitResponse = async (data: { name: string; comment: string; marks: Record<string, Mark> }) => {
    if (!openPoll || !respond) return;
    const poll = openPoll;
    const editing = respond.response;
    setSubmittingResp(true);
    try {
      const { ok, r } = await api(`/schedule-polls/by-token/${poll.public_token}/respond`, {
        method: 'POST',
        body: JSON.stringify({
          responseId: editing?.id || null,
          editToken: editing ? (myTokens[editing.id] || null) : null,
          name: data.name, comment: data.comment, marks: data.marks,
          asSelf: respond.asSelf,
        }),
      });
      if (!ok) { kwToast(r.error || '送信に失敗しました', 'error'); return; }
      if (r.responseId && r.editToken) {
        if (activeIdRef.current === poll.id) setMyTokens(prev => saveMyEditToken(poll.public_token, prev, r.responseId, r.editToken));
        else saveMyEditToken(poll.public_token, {}, r.responseId, r.editToken);
      }
      kwToast(editing ? '回答を更新しました' : '回答しました');
      setRespond(null);
      await loadDetail(poll);
      fetchPolls();
    } catch (e) {
      console.error('[Schedule] respond error', e);
      kwToast('送信に失敗しました', 'error');
    } finally {
      setSubmittingResp(false);
    }
  };

  const deleteResponse = (resp: PollResponse) => {
    if (!openPoll) return;
    const poll = openPoll;
    const mine = isMineResp(resp);
    setConfirm({
      title: '回答を削除しますか', message: mine ? 'あなたの回答を削除します。' : `${resp.name} さんの回答を削除します。`, confirmText: '削除する', danger: true,
      run: async () => {
        const et = myTokens[resp.id];
        // 編集トークンは URL に載せずヘッダーで送る (URL はアクセスログに残るため)
        const { ok, r } = await api(`/schedule-polls/by-token/${poll.public_token}/responses/${resp.id}`, { method: 'DELETE', headers: et ? { 'X-Edit-Token': et } : {} });
        if (!ok) { kwToast(r.error || '削除に失敗しました', 'error'); return; }
        setMyTokens(prev => removeMyEditToken(poll.public_token, prev, resp.id));
        kwToast('回答を削除しました');
        await loadDetail(poll);
        fetchPolls();
      },
    });
  };

  const linkResponse = async (resp: PollResponse, userId: string | null) => {
    if (!openPoll) return;
    const poll = openPoll;
    const { ok, r } = await api(`/schedule-polls/by-token/${poll.public_token}/responses/${resp.id}/member`, { method: 'PATCH', body: JSON.stringify({ userId }) });
    if (!ok) { kwToast(r.error || '紐づけに失敗しました', 'error'); return; }
    kwToast(userId ? `${memberName.get(userId) || 'メンバー'} さんの回答にしました` : '紐づけを外しました');
    setLinkTarget(null);
    await loadDetail(poll);
    fetchPolls();
  };

  // ===== 回答フォーム =====
  const renderRespond = (inline: boolean) => {
    if (!openPoll || !detail || !respond) return null;
    const respondingTo = respond.response;
    return (
      <RespondScreen
        inline={inline}
        title={respondingTo ? (respond.asSelf ? '自分の回答を編集' : `${respondingTo.name} さんの回答を編集`) : respond.asSelf ? '回答する' : '別の人の回答を入力'}
        pollTitle={detail.poll.title}
        candidates={sortCandidates(detail.poll.candidates)}
        initial={respondingTo ? { name: respondingTo.name, comment: respondingTo.comment, marks: respondingTo.marks } : null}
        lockedName={respond.asSelf ? (detail.viewer?.name || currentUserName || '') : null}
        submitting={submittingResp}
        submitLabel={respondingTo ? '更新する' : '回答する'}
        onSubmit={submitResponse}
        onClose={() => setRespond(null)}
        onProxy={respond.asSelf && !respondingTo ? () => setRespond({ response: null, asSelf: false }) : undefined}
      />
    );
  };

  // ===== 詳細の中身 =====
  const renderDetail = () => {
    if (!openPoll) return null;
    const d = detail;
    const p = d?.poll;
    const candidates = sortCandidates(p?.candidates || openPoll.candidates || []);
    const responses = d?.responses || [];
    const open = p ? pollOpen({ status: p.status, deadline: p.deadline, isOpen: p.isOpen }) : pollOpen(openPoll);
    const canManage = canManagePoll(openPoll);
    const myLinked = responses.find(r => r.isMine) || null;
    const mineIds = new Set(responses.filter(isMineResp).map(r => r.id));
    const answeredIds = new Set(responses.map(r => r.userId).filter(Boolean) as string[]);
    const targets = (p?.targetUserIds || openPoll.target_user_ids || []).filter(id => memberName.has(id));
    const unanswered = targets.filter(id => !answeredIds.has(id));
    const answered = targets.filter(id => answeredIds.has(id));
    const title = p?.title || openPoll.title;
    const description = p?.description ?? openPoll.description;
    const deadline = p?.deadline ?? openPoll.deadline;
    const pollRow: Poll = { ...openPoll, status: p?.status || openPoll.status, deadline };

    const menuItems = canManage ? [
      { label: '編集', icon: <Pencil />, onSelect: () => setEditor({ mode: 'edit', poll: { ...pollRow, title, description, candidates: p?.candidates || openPoll.candidates, target_user_ids: p?.targetUserIds || openPoll.target_user_ids } }) },
      { label: open ? '締め切る' : '再開する', icon: open ? <Lock /> : <Unlock />, onSelect: () => toggleStatus(pollRow) },
      ...(open && unanswered.length > 0 ? [{ label: '未回答の人にお知らせ', icon: <Bell />, onSelect: () => remind(pollRow, unanswered.length) }] : []),
      { label: '削除', icon: <Trash2 />, danger: true, onSelect: () => deletePoll(pollRow) },
    ] : [];

    const mainLabel = myLinked ? '自分の回答を編集' : '回答する';
    const openMyForm = () => setRespond({ response: myLinked, asSelf: true });

    const info = (
      <div style={{ padding: '0 4px', display: 'flex', flexDirection: 'column', gap: 8 }}>
        {!isPc && <h2 className="kw-title" style={{ fontSize: 22, wordBreak: 'break-word' }}>{title}</h2>}
        {description && <p style={{ whiteSpace: 'pre-wrap', fontSize: 15, color: 'var(--kw-sub)', overflowWrap: 'anywhere' }}>{description}</p>}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span className={`kw-pill ${open ? 'is-ok' : ''}`}>{open ? '受付中' : '締め切り'}</span>
          {deadline && <span className="kw-sub" style={{ fontSize: 14 }}>締切 {formatDeadline(deadline)}</span>}
          <span className="kw-sub kw-num" style={{ fontSize: 14 }}>{responses.length}人が回答</span>
          {(p?.createdByName || openPoll.created_by_name) && <span className="kw-sub" style={{ fontSize: 14 }}>作成 {p?.createdByName || openPoll.created_by_name}</span>}
        </div>
      </div>
    );

    const matrix = (
      <div className="kw-card" style={{ padding: '12px 16px' }}>
        {detailLoading && !d ? (
          <div style={{ display: 'flex', justifyContent: 'center', padding: '32px 0', color: 'var(--kw-p)' }}><Loader2 className="animate-spin" /></div>
        ) : (
          <ScheduleResultsMatrix candidates={candidates} responses={responses} mineIds={mineIds} onSelectResponse={setViewResp} onSelectCandidate={setViewCand} />
        )}
      </div>
    );

    const targetsSection = targets.length > 0 && (
      <section className="kw-sec">
        <div className="kw-sec-h">
          <h2>回答してほしいメンバー</h2>
          <span className="kw-sub kw-num">{answered.length}/{targets.length}人が回答</span>
        </div>
        <div className="kw-card" style={{ gap: 12 }}>
          {unanswered.length > 0 ? (
            <>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span className="kw-pill is-wait">未回答 {unanswered.length}人</span>
              </div>
              <p style={{ fontSize: 14, lineHeight: 1.7, overflowWrap: 'anywhere' }}>{unanswered.map(id => memberName.get(id)).join('、')}</p>
              {canManage && open && (
                <button type="button" className="kw-btn is-tonal is-sm" style={{ alignSelf: 'flex-start' }} onClick={() => remind(pollRow, unanswered.length)}>
                  <Bell />未回答の人にお知らせ
                </button>
              )}
            </>
          ) : (
            <span style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--kw-ok)', fontWeight: 600, fontSize: 14 }}><CheckCircle style={{ width: 18, height: 18 }} />全員が回答しました</span>
          )}
          {answered.length > 0 && unanswered.length > 0 && (
            <p className="kw-sub" style={{ fontSize: 13, lineHeight: 1.6 }}>回答済み: {answered.map(id => memberName.get(id)).join('、')}</p>
          )}
        </div>
      </section>
    );

    const linkSection = (
      <section className="kw-sec">
        <div className="kw-sec-h"><h2>回答リンク</h2></div>
        <div className="kw-card" style={{ gap: 12 }}>
          <p className="kw-sub" style={{ fontSize: 13 }}>団体の外の人にも送れます。メンバーはログインしたまま開くと、自分の回答として記録されます。</p>
          <div style={{ borderRadius: 14, background: 'var(--kw-soft)', padding: '10px 14px' }}>
            <ShareUrlText url={shareUrl(openPoll.public_token)} />
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="kw-btn is-tonal is-sm" onClick={() => copyLink(openPoll.public_token)}><Link2 />コピー</button>
            {canNativeShare && <button type="button" className="kw-btn is-tonal is-sm" onClick={() => shareLink(title, openPoll.public_token)}><Share2 />共有</button>}
          </div>
        </div>
      </section>
    );

    const comments = <ScheduleComments responses={responses} mineIds={mineIds} onSelect={setViewResp} />;

    if (isPc) {
      // 回答フォームは右の中で開く（窓を重ねない）
      if (respond && d) {
        return createPortal(
          <div className="kw pc-pane" key={`${openPoll.id}-respond`} style={{ display: 'flex', flexDirection: 'column' }}>
            {renderRespond(true)}
          </div>,
          document.body,
        );
      }
      return createPortal(
        <div className="kw pc-pane" key={openPoll.id} style={{ display: 'flex', flexDirection: 'column' }}>
          <div className="pc-pane-head pc-sched-head">
            <button type="button" className="pc-acc-back" style={{ margin: 0 }} onClick={backToList}><X />閉じる</button>
            <span style={{ flex: 1 }} />
            <button type="button" className="kw-btn is-secondary is-sm pc-sched-copy" style={{ background: 'var(--kw-surface)' }} onClick={() => copyLink(openPoll.public_token)}>
              <Link2 />回答リンクをコピー
            </button>
            {menuItems.length > 0 && (
              <PcMenuButton label="メニュー" className="kw-btn is-secondary is-sm" style={{ background: 'var(--kw-surface)' }} items={menuItems} />
            )}
            <button type="button" className="kw-btn is-primary is-sm" disabled={!open || !d} onClick={openMyForm}>
              {open ? <>{myLinked ? <Pencil /> : <Plus />}{mainLabel}</> : '締め切られました'}
            </button>
          </div>
          <main className="kw-body" style={{ gap: 16, overflowY: 'auto', overscrollBehavior: 'contain', minHeight: 0, flex: 1, paddingTop: 4 }}>
            <div className="kw-swap" style={{ display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 1040, width: '100%', margin: '0 auto' }}>
              <h2 style={{ fontSize: 22, fontWeight: 700, lineHeight: 1.4, overflowWrap: 'anywhere', padding: '0 4px' }}>{title}</h2>
              {info}
              {matrix}
              <div className="pc-sched-grid">
                {targetsSection}
                {comments}
                {linkSection}
              </div>
            </div>
          </main>
        </div>,
        document.body,
      );
    }

    return (
      <FullScreen label={title}>
        <header className="kw-top is-sub">
          <button className="kw-icon-btn" aria-label="戻る" onClick={backToList}><ChevronLeft /></button>
          <h1>日程調整</h1>
          {menuItems.length > 0 ? (
            <button className="kw-icon-btn" aria-label="この日程調整の操作" onClick={() => setShowMenu(true)}><MoreHorizontal /></button>
          ) : <span className="kw-top-space" />}
        </header>
        <main className="kw-body" style={{ gap: 16 }}>
          {info}
          {matrix}
          {targetsSection}
          {comments}
          {linkSection}
        </main>
        <div className="kw-actionbar" style={fullActionbar}>
          <button className="kw-btn is-primary" disabled={!open || !d} onClick={openMyForm}>
            {open ? <>{myLinked ? <Pencil /> : <Plus />}{mainLabel}</> : '締め切られました'}
          </button>
        </div>
        <ScheduleSheet open={showMenu} onClose={() => setShowMenu(false)} title="日程調整の操作">
          <div className="kw-group" style={{ background: 'var(--kw-soft)' }}>
            {menuItems.map(it => (
              <button key={it.label} type="button" className="kw-row" style={{ ...menuRow, color: it.danger ? 'var(--kw-ng)' : undefined }}
                onClick={() => { setShowMenu(false); setTimeout(it.onSelect, 260); }}>
                {React.cloneElement(it.icon, { style: iconS })}<span className="kw-row-main"><b>{it.label}</b></span>
              </button>
            ))}
          </div>
        </ScheduleSheet>
      </FullScreen>
    );
  };

  // 名前を押したときの操作
  const respActions = (r: PollResponse) => {
    if (!openPoll || !detail) return [];
    const open = pollOpen({ status: detail.poll.status, deadline: detail.poll.deadline, isOpen: detail.poll.isOpen });
    const canManage = canManagePoll(openPoll);
    const mine = isMineResp(r);
    const close = (fn: () => void) => () => { setViewResp(null); setTimeout(fn, 260); };
    const out: { label: string; icon?: React.ReactNode; danger?: boolean; onClick: () => void }[] = [];
    if (mine && open) out.push({ label: '編集する', icon: responseActionIcons.edit, onClick: close(() => setRespond({ response: r, asSelf: !!r.isMine })) });
    if (canManage && !r.isMember) out.push({ label: 'メンバーの回答にする', icon: responseActionIcons.link, onClick: close(() => setLinkTarget(r)) });
    if (canManage && r.isMember && !r.isMine) out.push({ label: 'メンバーとの紐づけを外す', icon: responseActionIcons.unlink, onClick: close(() => linkResponse(r, null)) });
    if ((mine && open) || canManage) out.push({ label: '回答を削除', icon: responseActionIcons.delete, danger: true, onClick: close(() => deleteResponse(r)) });
    return out;
  };

  // ===== 一覧 =====
  const openCreate = () => setEditor({ mode: 'create' });
  const filterChips: [Filter, string, number?][] = [
    ['all', 'すべて'],
    ['todo', '未回答', counts.todo],
    ['open', '受付中', counts.open],
    ['closed', '締め切り', counts.closed],
  ];

  const listView = (
    <>
      {isPc ? (
        <PcPageHead title="日程調整">
          <button onClick={openCreate} className="kw-btn is-primary"><Plus />日程調整を作成</button>
        </PcPageHead>
      ) : (
        <header className="kw-top is-sub">
          <button className="kw-icon-btn" aria-label="戻る" onClick={onBack}><ChevronLeft /></button>
          <h1>日程調整</h1>
          <span className="kw-top-space" />
        </header>
      )}
      <main className="kw-body" style={{ gap: 14 }}>
        <label className="kw-search">
          <Search />
          <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="タイトルで検索" aria-label="日程調整を検索" />
        </label>
        <div className="kw-chips is-white is-scroll" style={isPc ? undefined : { margin: '0 -16px', padding: '0 16px' }} aria-label="絞り込み">
          {filterChips.map(([key, label, n]) => (
            <button key={key} type="button" className={`kw-chip${filter === key ? ' is-on' : ''}`} aria-pressed={filter === key} onClick={() => setFilter(key)}>
              {label}{n ? <span className="kw-num" style={{ marginLeft: 2 }}>{n}</span> : null}
            </button>
          ))}
        </div>

        {loading ? (
          <div style={{ display: 'flex', justifyContent: 'center', padding: '40px 0', color: 'var(--kw-p)' }}><Loader2 className="animate-spin" /></div>
        ) : visiblePolls.length === 0 ? (
          <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', padding: '40px 20px' }}>
            <span className="kw-ic" style={{ width: 56, height: 56 }}><Calendar /></span>
            <p className="kw-sub" style={{ fontSize: 15 }}>{polls.length === 0 ? '日程調整はまだありません' : '該当する日程調整はありません'}</p>
            {polls.length === 0 && <button onClick={openCreate} className="kw-btn is-tonal is-sm">最初の日程調整を作成</button>}
          </div>
        ) : (
          <div className="kw-group kw-swap" key={filter}>
            {visiblePolls.map(poll => {
              const open = pollOpen(poll);
              const selected = isPc && poll.id === openId;
              return (
                <button key={poll.id} type="button" className="kw-row" aria-current={selected ? 'true' : undefined} onClick={() => { if (!selected) openDetail(poll); }}
                  style={{ width: '100%', textAlign: 'left', gap: 14, ...(selected ? { background: 'var(--kw-p-soft)', boxShadow: 'inset 3px 0 0 var(--kw-p)' } : {}) }}>
                  <span className="kw-ic"><Clock /></span>
                  <span className="kw-row-main">
                    <b className="kw-ellip">{poll.title}</b>
                    <span className="kw-ellip kw-num">
                      {[poll.deadline && open ? `締切 ${formatDeadline(poll.deadline).replace('まで', '')}` : null, `${poll.responseCount || 0}人が回答`].filter(Boolean).join(' ・ ')}
                    </span>
                  </span>
                  {todoOf(poll) ? <span className="kw-pill is-wait">未回答</span> : !open ? <span className="kw-pill">締め切り</span> : null}
                  {!isPc && <ChevronRight className="kw-chev" />}
                </button>
              );
            })}
          </div>
        )}
      </main>

      {!isPc && (
        <div className="kw-actionbar" style={actionbarStyle}>
          <button onClick={openCreate} className="kw-btn is-primary"><Plus />日程調整を作成</button>
        </div>
      )}
    </>
  );

  const detailForOverlay = openPoll && detail ? detail : null;

  return (
    <div className={`kw kw-enter${isPc ? ' pc-split pc-sched' : ''}`} style={root}>
      {isPc && (openPoll ? renderDetail() : createPortal(<div className="kw pc-pane is-empty">日程調整を選ぶと、ここに結果が出ます</div>, document.body))}
      {listView}
      {!isPc && openPoll && renderDetail()}

      {/* 名前を押したとき: その人の回答とコメント */}
      {detailForOverlay && (
        <ScheduleSheet open={!!viewResp} onClose={() => setViewResp(null)} title={viewResp ? `${viewResp.name} さんの回答` : ''}>
          {viewResp && <ResponseDetail response={{ ...viewResp, isMine: isMineResp(viewResp) }} candidates={sortCandidates(detailForOverlay.poll.candidates)} actions={respActions(viewResp)} />}
        </ScheduleSheet>
      )}

      {/* 候補の見出しを押したとき: 内訳とスケジュールへの登録 */}
      {detailForOverlay && (
        <ScheduleSheet open={!!viewCand} onClose={() => setViewCand(null)} title={viewCand ? candidateOneLine(viewCand) : ''}>
          {viewCand && (
            <>
              <CandidateBreakdown candidate={viewCand} responses={detailForOverlay.responses} />
              {canManagePoll(openPoll) && (
                <button type="button" className="kw-btn is-primary is-block" onClick={() => { const c = viewCand; setViewCand(null); setTimeout(() => setToCalendar(c), 260); }}>
                  <CalendarPlus />この日でスケジュールに登録
                </button>
              )}
            </>
          )}
        </ScheduleSheet>
      )}

      {/* 回答フォーム（PC は右の中で開く） */}
      {!isPc && renderRespond(false)}

      {/* 回答をメンバーにつなぐ */}
      {openPoll && detailForOverlay && (
        <MemberPickSheet
          open={!!linkTarget}
          title={linkTarget ? `「${linkTarget.name}」をどのメンバーの回答にしますか` : ''}
          organizationId={organizationId}
          members={organizationMembers.filter(m => !detailForOverlay.responses.some(r => r.userId === m.id))}
          suggestName={linkTarget?.name || ''}
          onClose={() => setLinkTarget(null)}
          onPick={(id) => linkTarget && linkResponse(linkTarget, id)}
        />
      )}

      {/* スケジュールに登録 */}
      {openPoll && detailForOverlay && toCalendar && (
        <AddToCalendarScreen
          organizationId={organizationId}
          pollTitle={detailForOverlay.poll.title}
          pollDescription={detailForOverlay.poll.description || ''}
          candidate={toCalendar}
          responses={detailForOverlay.responses}
          memberName={memberName}
          token={token}
          onClose={() => setToCalendar(null)}
        />
      )}

      {/* 作成・編集 */}
      {editor && (
        <PollEditor
          mode={editor.mode}
          initial={editor.mode === 'edit' ? editor.poll : null}
          responses={editor.mode === 'edit' && detail ? detail.responses : []}
          organizationId={organizationId}
          members={organizationMembers}
          currentUserId={currentUserId}
          api={api}
          onClose={() => setEditor(null)}
          onSaved={async (saved) => {
            const wasCreate = editor.mode === 'create';
            setEditor(null);
            await fetchPolls();
            if (wasCreate && saved) {
              const row: Poll = { ...saved, isOwner: true, responseCount: 0 };
              setPolls(prev => prev.some(p => p.id === row.id) ? prev : [row, ...prev]);
              openDetail(row);
              setTimeout(() => setCreatedPoll(row), 300);
            } else if (openPoll) {
              loadDetail(openPoll);
            }
          }}
        />
      )}

      {/* 作成直後: 回答リンクを見せる */}
      <ScheduleSheet open={!!createdPoll} onClose={() => setCreatedPoll(null)} title="日程調整を作成しました" zIndex={70}>
        {createdPoll && (
          <>
            <p className="kw-sub" style={{ fontSize: 14 }}>
              {(createdPoll.target_user_ids?.length || 0) > 0 ? `選んだ ${createdPoll.target_user_ids!.length}人 に通知しました。` : ''}団体の外の人には、このリンクを送ってください。
            </p>
            <div style={{ borderRadius: 16, background: 'var(--kw-soft)', padding: '12px 16px' }}>
              <ShareUrlText url={shareUrl(createdPoll.public_token)} />
            </div>
            <div style={{ display: 'flex', gap: 10 }}>
              <button onClick={() => copyLink(createdPoll.public_token)} className="kw-btn is-primary" style={{ flex: 1 }}><Link2 />リンクをコピー</button>
              {canNativeShare && <button onClick={() => shareLink(createdPoll.title, createdPoll.public_token)} className="kw-btn is-secondary" style={{ flex: 1 }}><Share2 />共有</button>}
            </div>
          </>
        )}
      </ScheduleSheet>

      <ConfirmDialog
        isOpen={!!confirm}
        title={confirm?.title || ''}
        message={confirm?.message || ''}
        confirmText={confirm?.confirmText}
        danger={confirm?.danger}
        onCancel={() => setConfirm(null)}
        onConfirm={() => { const c = confirm; setConfirm(null); c?.run(); }}
      />
    </div>
  );
}

// ===============================================================
// 回答フォーム（全画面）
// ===============================================================
function RespondScreen({ inline, title, pollTitle, candidates, initial, lockedName, submitting, submitLabel, onSubmit, onClose, onProxy }: {
  /** PC: 右の中にそのまま出す（窓にしない） */
  inline?: boolean;
  title: string;
  pollTitle: string;
  candidates: Candidate[];
  initial: { name: string; comment?: string; marks: Record<string, Mark> } | null;
  lockedName: string | null;
  submitting: boolean;
  submitLabel: string;
  onSubmit: (d: { name: string; comment: string; marks: Record<string, Mark> }) => void;
  onClose: () => void;
  onProxy?: () => void;
}) {
  useBackButtonClose(true, onClose);
  const close = () => window.history.back();
  const form = (
        <ScheduleResponseForm
          key={`${lockedName ? 'self' : 'proxy'}-${initial?.name || ''}`}
          candidates={candidates}
          initial={initial}
          lockedName={lockedName}
          submitting={submitting}
          submitLabel={submitLabel}
          onSubmit={onSubmit}
          onCancel={close}
          footer={onProxy ? (
            <button type="button" className="kw-btn is-text is-sub" style={{ alignSelf: 'flex-start' }} onClick={onProxy}>
              <Users />自分ではなく、別の人の分を入力する
            </button>
          ) : undefined}
        />
  );
  if (inline) {
    return (
      <>
        <div className="pc-pane-head">
          <button type="button" className="pc-acc-back" style={{ margin: 0 }} onClick={close}><ChevronLeft />結果に戻る</button>
        </div>
        <main className="kw-body" style={{ gap: 16, overflowY: 'auto', overscrollBehavior: 'contain', minHeight: 0, flex: 1, paddingTop: 4, paddingBottom: 24 }}>
          <div className="kw-swap" style={{ display: 'flex', flexDirection: 'column', gap: 12, maxWidth: 720, width: '100%', margin: '0 auto' }}>
            <div style={{ padding: '0 4px' }}>
              <h2 style={{ fontSize: 22, fontWeight: 700, lineHeight: 1.4, overflowWrap: 'anywhere' }}>{title}</h2>
              <p className="kw-sub" style={{ fontSize: 14, overflowWrap: 'anywhere' }}>{pollTitle}</p>
            </div>
            <div className="kw-card" style={{ padding: '20px 20px' }}>{form}</div>
          </div>
        </main>
      </>
    );
  }
  return (
    <FullScreen z={55} label={title}>
      <header className="kw-top is-sub">
        <button type="button" className="kw-icon-btn" aria-label="閉じる" onClick={close}><X /></button>
        <h1>{title}</h1>
        <span className="kw-top-space" />
      </header>
      <main className="kw-body" style={{ gap: 16, paddingBottom: 24 }}>
        {form}
      </main>
    </FullScreen>
  );
}

// ===============================================================
// メンバーを1人選ぶ窓（回答の紐づけ）
// ===============================================================
function MemberPickSheet({ open, title, organizationId, members, suggestName, onClose, onPick }: {
  open: boolean;
  title: string;
  organizationId: string;
  members: OrgMember[];
  suggestName: string;
  onClose: () => void;
  onPick: (id: string) => void;
}) {
  const search = useMemberSearch(organizationId);
  const norm = (s: string) => s.replace(/\s+/g, '');
  const list = members.filter(search.matches)
    .sort((a, b) => Number(norm(b.name) === norm(suggestName)) - Number(norm(a.name) === norm(suggestName)));
  return (
    <ScheduleSheet open={open} onClose={onClose} title={title} zIndex={65}>
      <MemberSearchInput value={search.query} onChange={search.setQuery} />
      <div className="kw-group" style={{ background: 'var(--kw-soft)' }}>
        {list.length === 0 ? (
          <div className="kw-row"><span className="kw-row-main"><span>選べるメンバーがいません</span></span></div>
        ) : list.map(m => (
          <button key={m.id} type="button" className="kw-row" style={menuRow} onClick={() => onPick(m.id)}>
            <span className="kw-row-main"><b>{m.name}</b></span>
            {norm(m.name) === norm(suggestName) && <span className="kw-pill is-info">名前が一致</span>}
          </button>
        ))}
      </div>
      <p className="kw-hint">すでに回答があるメンバーは出ていません。</p>
    </ScheduleSheet>
  );
}

// ===============================================================
// 候補日時のカレンダー: 時刻を選んでから日付を押すと候補に追加/解除
// ===============================================================
function CandidateCalendar({ month, onMonthChange, timesByDate, current, onPick }: {
  month: Date;
  onMonthChange: (next: Date) => void;
  timesByDate: Record<string, string[]>; // 日付キー → その日の候補の時間帯
  current: string;                      // 今の時間帯（formatTimeRange の結果）
  onPick: (dateKey: string) => void;
}) {
  const year = month.getFullYear();
  const m = month.getMonth();
  const todayKey = toDateKey(new Date());
  const cells = useMemo(() => {
    const first = new Date(year, m, 1);
    const daysInMonth = new Date(year, m + 1, 0).getDate();
    const out: (Date | null)[] = [];
    for (let i = 0; i < first.getDay(); i++) out.push(null);
    for (let d = 1; d <= daysInMonth; d++) out.push(new Date(year, m, d));
    while (out.length % 7 !== 0) out.push(null);
    return out;
  }, [year, m]);
  const thisMonth = new Date(); thisMonth.setDate(1); thisMonth.setHours(0, 0, 0, 0);

  return (
    <div className="kw-card" style={{ padding: 12, gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <button type="button" onClick={() => onMonthChange(new Date(year, m - 1, 1))} disabled={month <= thisMonth} className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="前の月">
          <ChevronLeft />
        </button>
        <span style={{ fontWeight: 700, fontSize: 16 }}>{year}年{m + 1}月</span>
        <button type="button" onClick={() => onMonthChange(new Date(year, m + 1, 1))} className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="次の月">
          <ChevronRight />
        </button>
      </div>
      <div className="kw-cal">
        {WEEKDAY_JA.map((w, i) => (
          <span key={w} className="is-head" style={{ color: i === 0 ? 'var(--kw-ng)' : i === 6 ? 'var(--kw-p)' : undefined }}>{w}</span>
        ))}
        {cells.map((d, i) => {
          if (!d) return <span key={`e-${i}`} />;
          const key = toDateKey(d);
          const times = timesByDate[key] || [];
          const matches = times.includes(current);
          const hasOther = times.length > 0 && !matches;
          const isPast = key < todayKey;
          const isToday = key === todayKey;
          const dow = d.getDay();
          const label = times.map(t => t || '時間なし').join('、');
          return (
            <button
              key={key}
              type="button"
              onClick={() => onPick(key)}
              disabled={isPast}
              aria-pressed={matches}
              aria-label={`${m + 1}月${d.getDate()}日${times.length ? `（候補: ${label}）` : ''}`}
              title={times.length ? `候補: ${label}` : undefined}
              style={{
                WebkitTapHighlightColor: 'transparent',
                fontWeight: times.length || isToday ? 700 : 400,
                color: isPast ? 'var(--kw-mute)' : matches ? 'var(--kw-on-p, #fff)' : hasOther ? 'var(--kw-p)' : dow === 0 ? 'var(--kw-ng)' : dow === 6 ? 'var(--kw-p)' : undefined,
                background: matches ? 'var(--kw-p)' : hasOther ? 'var(--kw-p-soft)' : undefined,
                boxShadow: isToday && !matches ? 'inset 0 0 0 1.5px var(--kw-line-strong)' : undefined,
              }}
            >
              {d.getDate()}
              {times.length > 1 && <span style={{ position: 'absolute', top: 3, right: 6, width: 'auto', height: 'auto', fontSize: 10, lineHeight: 1 }}>{times.length}</span>}
            </button>
          );
        })}
      </div>
    </div>
  );
}

// 端末の時刻で「YYYY-MM-DD」「HH:MM」を ISO に
const localToIso = (date: string, time: string) => {
  const [y, mo, d] = date.split('-').map(Number);
  const [h, mi] = (time || '23:59').split(':').map(Number);
  return new Date(y, mo - 1, d, h, mi).toISOString();
};
const isoToLocal = (iso?: string | null) => {
  if (!iso) return { date: '', time: '23:59' };
  const d = new Date(iso);
  return { date: toDateKey(d), time: `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` };
};

// ===============================================================
// 作成・編集フォーム（全画面）
// ===============================================================
type DraftCandidate = Candidate & { date: string };

function PollEditor({ mode, initial, responses, organizationId, members, currentUserId, api, onClose, onSaved }: {
  mode: 'create' | 'edit';
  initial: Poll | null;
  responses: PollResponse[];
  organizationId: string;
  members: OrgMember[];
  currentUserId: string;
  api: (path: string, init?: RequestInit) => Promise<{ ok: boolean; status: number; r: any }>;
  onClose: () => void;
  onSaved: (poll: Poll | null) => void;
}) {
  const [title, setTitle] = useState(initial?.title || '');
  const [description, setDescription] = useState(initial?.description || '');
  const [cands, setCands] = useState<DraftCandidate[]>(() => (initial?.candidates || []).map(c => ({ ...c, date: candidateDate(c) })));
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [calMonth, setCalMonth] = useState<Date>(() => {
    const first = (initial?.candidates || []).map(candidateDate).filter(Boolean).sort()[0];
    const n = first && first >= toDateKey(new Date()) ? parseDateKey(first) : new Date();
    return new Date(n.getFullYear(), n.getMonth(), 1);
  });
  const dl0 = isoToLocal(initial?.deadline);
  const [useDeadline, setUseDeadline] = useState(!!initial?.deadline);
  const [dlDate, setDlDate] = useState(dl0.date);
  const [dlTime, setDlTime] = useState(dl0.time);
  const [targets, setTargets] = useState<string[]>(initial?.target_user_ids || []);
  const [pickTargets, setPickTargets] = useState((initial?.target_user_ids || []).length > 0);
  const [saving, setSaving] = useState(false);
  const [confirm, setConfirm] = useState<{ title: string; message: string; confirmText: string; run: () => void } | null>(null);
  const search = useMemberSearch(organizationId);
  const isPc = usePcLayout();

  const current = formatTimeRange(start, end);
  const timesByDate = useMemo(() => {
    const out: Record<string, string[]> = {};
    for (const c of cands) if (c.date) (out[c.date] ||= []).push(formatTimeRange(candidateTimes(c).start, candidateTimes(c).end));
    return out;
  }, [cands]);

  const pickDate = (dateKey: string) => {
    if (start && end && end <= start) { kwToast('終わりの時刻は始まりより後にしてください', 'error'); return; }
    setCands(prev => {
      const hit = prev.find(c => c.date === dateKey && formatTimeRange(candidateTimes(c).start, candidateTimes(c).end) === current);
      if (hit) return prev.filter(c => c.id !== hit.id);
      if (prev.length >= 60) { kwToast('候補日時は60件までです', 'error'); return prev; }
      return sortCandidates([...prev, buildCandidate(dateKey, start, end)]);
    });
  };
  const answeredCount = (cid: string) => responses.filter(r => r.marks?.[cid]).length;
  const removeCand = (c: DraftCandidate) => {
    const n = answeredCount(c.id);
    if (mode === 'edit' && n > 0) {
      setConfirm({ title: 'この候補を消しますか', message: `「${candidateOneLine(c)}」には ${n}人 が回答しています。消すと、この候補への回答も見えなくなります。`, confirmText: '消す', run: () => setCands(prev => prev.filter(x => x.id !== c.id)) });
      return;
    }
    setCands(prev => prev.filter(x => x.id !== c.id));
  };

  const initialKey = useRef(JSON.stringify({ title: initial?.title || '', description: initial?.description || '', c: (initial?.candidates || []).map(c => c.id), t: initial?.target_user_ids || [], d: initial?.deadline || null }));
  const dirty = () => JSON.stringify({ title, description, c: cands.map(c => c.id), t: pickTargets ? targets : [], d: useDeadline && dlDate ? localToIso(dlDate, dlTime) : null }) !== initialKey.current;

  // 戻るボタンで閉じる。入力があれば確認する
  // 戻るで履歴の目印が消えたあと「キャンセル」で続けるときは、armed を戻して目印を積み直す
  const [armed, setArmed] = useState(true);
  const closeRef = useRef<() => void>(() => {});
  useBackButtonClose(armed, () => { setArmed(false); closeRef.current(); });
  closeRef.current = () => {
    if (!saving && dirty()) {
      setConfirm({ title: '入力した内容を破棄しますか', message: mode === 'create' ? '作成中の日程調整は保存されません。' : '変更は保存されません。', confirmText: '破棄する', run: onClose });
      return;
    }
    onClose();
  };
  const requestClose = () => closeRef.current();

  const save = async () => {
    if (!title.trim()) { kwToast('タイトルを入力してください', 'error'); return; }
    if (cands.length === 0) { kwToast('候補日時を1つ以上追加してください', 'error'); return; }
    if (useDeadline && !dlDate) { kwToast('締切日を選んでください', 'error'); return; }
    const deadline = useDeadline && dlDate ? localToIso(dlDate, dlTime) : null;
    if (deadline && new Date(deadline).getTime() <= Date.now() && deadline !== (initial?.deadline || null)) { kwToast('締切日は今より後にしてください', 'error'); return; }
    if (pickTargets && targets.length === 0) { kwToast('回答してほしいメンバーを選んでください', 'error'); return; }
    const body = {
      title: title.trim(),
      description: description.trim(),
      candidates: cands.map(({ id, label, sortKey, date, start: s, end: e }) => ({ id, label, sortKey, date, start: s, end: e })),
      deadline,
      targetUserIds: pickTargets ? targets : [],
    };
    setSaving(true);
    try {
      const { ok, r } = mode === 'create'
        ? await api(`/organizations/${organizationId}/schedule-polls`, { method: 'POST', body: JSON.stringify(body) })
        : await api(`/organizations/${organizationId}/schedule-polls/${initial!.id}`, { method: 'PATCH', body: JSON.stringify(body) });
      if (!ok) { kwToast(r.error || '保存に失敗しました', 'error'); return; }
      if (mode === 'edit') kwToast('保存しました');
      onSaved(r.poll || null);
    } catch (e) {
      console.error('[Schedule] save error', e);
      kwToast('保存に失敗しました', 'error');
    } finally {
      setSaving(false);
    }
  };

  const shownMembers = members.filter(search.matches);
  const allShownOn = shownMembers.length > 0 && shownMembers.every(m => targets.includes(m.id));
  const before = new Set(initial?.target_user_ids || []);
  const newlyAdded = targets.filter(id => !before.has(id) && id !== currentUserId).length;

  const titleDescBlock = (
    <>
        <div className="kw-field">
          <div className="kw-label">タイトル<span className="kw-req">*</span></div>
          <input type="text" className="kw-input" value={title} maxLength={100} onChange={(e) => setTitle(e.target.value)} placeholder="例：12月の定例会" aria-label="タイトル" />
        </div>
        <div className="kw-field">
          <div className="kw-label">説明（任意）</div>
          <textarea className="kw-input" value={description} maxLength={2000} onChange={(e) => setDescription(e.target.value)} rows={2} placeholder="場所や補足など" aria-label="説明" style={{ height: 96, padding: '14px 18px' }} />
        </div>
    </>
  );
  const candPickBlock = (
        <div className="kw-field">
          <div className="kw-label">候補日時<span className="kw-req">*</span></div>
          <div className="kw-card" style={{ gap: 10, padding: '14px 16px' }}>
            <span className="kw-sub" style={{ fontSize: 13 }}>時刻を決めてから、カレンダーの日付を押します（時刻は空でもかまいません）</span>
            <TimeRangeField start={start} end={end} onChange={(s, e) => { setStart(s); setEnd(e); }} clearable placeholder="なし" />
          </div>
          <CandidateCalendar month={calMonth} onMonthChange={setCalMonth} timesByDate={timesByDate} current={current} onPick={pickDate} />
        </div>
  );
  const candListBlock = cands.length > 0 && (
          <div className="kw-field">
            <div className="kw-label">追加した候補（{cands.length}件）</div>
            <div className="kw-group">
              {sortCandidates(cands).map(c => {
                const n = mode === 'edit' ? answeredCount(c.id) : 0;
                return (
                  <div key={c.id} className="kw-row" style={{ minHeight: 52 }}>
                    <span className="kw-row-main">
                      <b style={{ fontWeight: 600 }}>{candidateOneLine(c)}</b>
                      {n > 0 && <span>{n}人が回答</span>}
                    </span>
                    <button type="button" className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="候補を消す" onClick={() => removeCand(c)}><X /></button>
                  </div>
                );
              })}
            </div>
          </div>
        );
  const deadlineBlock = (
        <div className="kw-field">
          <div className="kw-group">
            <div className="kw-row" style={{ minHeight: 60 }}>
              <span className="kw-row-main"><b>締切日を決める</b><span>過ぎると回答できなくなります</span></span>
              <button type="button" role="switch" aria-checked={useDeadline} aria-label="締切日を決める" className={`kw-switch${useDeadline ? ' is-on' : ''}`}
                onClick={() => { const v = !useDeadline; setUseDeadline(v); if (v && !dlDate) { const firstC = sortCandidates(cands)[0]; const d = new Date(); d.setDate(d.getDate() + 7); setDlDate(firstC?.date && firstC.date > toDateKey(new Date()) ? toDateKey(new Date(parseDateKey(firstC.date).getTime() - 864e5)) : toDateKey(d)); } }} />
            </div>
          </div>
          {useDeadline && (
            <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
              <input type="date" className="kw-input" value={dlDate} min={toDateKey(new Date())} onChange={(e) => setDlDate(e.target.value)} aria-label="締切日" style={{ flex: 3, minWidth: 0 }} />
              <TimeField value={dlTime} onChange={(v) => setDlTime(v || '23:59')} label="締切の時刻" style={{ flex: 2, minWidth: 0 }} />
            </div>
          )}
        </div>
  );
  const membersBlock = (
        <div className="kw-field">
          <div className="kw-label">回答してほしいメンバー</div>
          <div className="kw-seg">
            <button type="button" className={!pickTargets ? 'is-on' : ''} onClick={() => setPickTargets(false)}>指定しない</button>
            <button type="button" className={pickTargets ? 'is-on' : ''} onClick={() => setPickTargets(true)}>メンバーを選ぶ</button>
          </div>
          <span className="kw-hint" style={{ marginTop: 6 }}>
            {pickTargets ? '選んだ人に通知が届き、未回答の人がひと目でわかります。' : '通知は送りません。回答リンクを共有して集めます。'}
          </span>
          {pickTargets && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <MemberSearchInput value={search.query} onChange={search.setQuery} style={{ flex: 1 }} />
                <button type="button" className="kw-btn is-tonal is-sm" style={{ flex: 'none' }}
                  onClick={() => setTargets(prev => allShownOn ? prev.filter(id => !shownMembers.some(m => m.id === id)) : Array.from(new Set([...prev, ...shownMembers.map(m => m.id)])))}>
                  {allShownOn ? '外す' : search.isActive ? '表示中を選ぶ' : '全員を選ぶ'}
                </button>
              </div>
              <div className="kw-group kw-scroll" style={{ maxHeight: '18rem', margin: 0, padding: 0, gap: 0 }}>
                {shownMembers.length === 0 ? (
                  <div className="kw-row"><span className="kw-row-main"><span>該当するメンバーがいません</span></span></div>
                ) : shownMembers.map(m => {
                  const checked = targets.includes(m.id);
                  return (
                    <button key={m.id} type="button" role="checkbox" aria-checked={checked} className="kw-row" style={menuRow}
                      onClick={() => setTargets(prev => checked ? prev.filter(id => id !== m.id) : [...prev, m.id])}>
                      <span className={`kw-check${checked ? ' is-on' : ''}`}>{checked && <Check />}</span>
                      <span className="kw-row-main"><b>{m.name}</b>{m.id === currentUserId && <span>あなた</span>}</span>
                    </button>
                  );
                })}
              </div>
              <span className="kw-hint">
                {targets.length}人を選択中{mode === 'edit' && newlyAdded > 0 ? `（新しく選んだ ${newlyAdded}人 に通知します）` : ''}
              </span>
            </div>
          )}
        </div>
  );

  return (
    <FullScreen z={56} wide={isPc} label={mode === 'create' ? '日程調整を作成' : '日程調整を編集'}>
      <header className="kw-top is-sub">
        <button type="button" className="kw-icon-btn" aria-label="キャンセル" onClick={requestClose}><X /></button>
        <h1>{mode === 'create' ? '日程調整を作成' : '日程調整を編集'}</h1>
        <span className="kw-top-space" />
      </header>
      <main className="kw-body" style={{ gap: 18, paddingBottom: 24 }}>
        {isPc ? (
          // PC: 左にタイトル・締切・メンバー、右に候補日時（カレンダーと追加した候補）
          <div className="kw-cols is-even">
            <div style={{ gap: 18 }}>{titleDescBlock}{deadlineBlock}{membersBlock}</div>
            <div style={{ gap: 18 }}>{candPickBlock}{candListBlock}</div>
          </div>
        ) : (
          <>{titleDescBlock}{candPickBlock}{candListBlock}{deadlineBlock}{membersBlock}</>
        )}
      </main>
      <div className="kw-actionbar" style={isPc ? pcActionbar : fullActionbar}>
        <button onClick={save} disabled={saving || !title.trim() || cands.length === 0} style={isPc ? pcActionBtn : undefined} className="kw-btn is-primary">
          {saving ? <Loader2 className="animate-spin" /> : mode === 'create' ? <Plus /> : <Check />}{mode === 'create' ? '作成する' : '保存する'}
        </button>
      </div>
      <ConfirmDialog
        isOpen={!!confirm}
        title={confirm?.title || ''}
        message={confirm?.message || ''}
        confirmText={confirm?.confirmText}
        danger
        onCancel={() => { setConfirm(null); setArmed(true); }}
        onConfirm={() => { const c = confirm; setConfirm(null); c?.run(); }}
      />
    </FullScreen>
  );
}

// ===============================================================
// 候補をスケジュールに登録（全画面）
// ===============================================================
function AddToCalendarScreen({ organizationId, pollTitle, pollDescription, candidate, responses, memberName, token, onClose }: {
  organizationId: string;
  pollTitle: string;
  pollDescription: string;
  candidate: Candidate;
  responses: PollResponse[];
  memberName: Map<string, string>;
  token: () => Promise<string>;
  onClose: () => void;
}) {
  useBackButtonClose(true, onClose);
  const close = () => window.history.back();
  const isPc = usePcLayout();
  const times = candidateTimes(candidate);
  const [title, setTitle] = useState(pollTitle);
  const [date, setDate] = useState(candidateDate(candidate));
  const [start, setStart] = useState(times.start);
  const [end, setEnd] = useState(times.end);
  const [location, setLocation] = useState('');
  const [description, setDescription] = useState(pollDescription);
  const [withMaru, setWithMaru] = useState(true);
  const [withSankaku, setWithSankaku] = useState(false);
  const [notify, setNotify] = useState(true);
  const [saving, setSaving] = useState(false);

  // 参加者にできるのは、メンバーに紐づいた回答だけ
  const pick = (mark: Mark) => responses.filter(r => r.userId && memberName.has(r.userId) && r.marks?.[candidate.id] === mark).map(r => r.userId as string);
  const maruIds = pick('maru');
  const sankakuIds = pick('sankaku');
  const participants = Array.from(new Set([...(withMaru ? maruIds : []), ...(withSankaku ? sankakuIds : [])]));
  const t = tallyCandidate(candidate.id, responses);

  const save = async () => {
    if (!title.trim()) { kwToast('タイトルを入力してください', 'error'); return; }
    if (!date) { kwToast('日付を選んでください', 'error'); return; }
    if (!start || !end) { kwToast('始まりと終わりの時刻を入れてください', 'error'); return; }
    if (start === end) { kwToast('始まりと終わりの時刻が同じです', 'error'); return; }
    setSaving(true);
    try {
      const tk = await token();
      const res = await fetch(`${base}/events/${organizationId}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tk}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: title.trim(), date, startTime: start, endTime: end, location: location.trim(), description: description.trim(),
          color: 'bg-blue-500', participantIds: participants, sendNotification: notify,
        }),
      });
      const r = await res.json().catch(() => ({}));
      if (!res.ok || !r.success) { kwToast(r.error || 'スケジュールに登録できませんでした', 'error'); return; }
      kwToast('スケジュールに登録しました');
      close();
    } catch (e) {
      console.error('[Schedule] add event error', e);
      kwToast('スケジュールに登録できませんでした', 'error');
    } finally {
      setSaving(false);
    }
  };

  const switchRow = (label: string, sub: string, on: boolean, set: (v: boolean) => void, disabled?: boolean) => (
    <div className="kw-row" style={{ minHeight: 60, opacity: disabled ? .5 : 1 }}>
      <span className="kw-row-main"><b>{label}</b><span>{sub}</span></span>
      <button type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled} className={`kw-switch${on ? ' is-on' : ''}`} onClick={() => set(!on)} />
    </div>
  );

  return (
    <FullScreen z={57} wide={isPc} label="スケジュールに登録">
      <header className="kw-top is-sub">
        <button type="button" className="kw-icon-btn" aria-label="キャンセル" onClick={close}><X /></button>
        <h1>スケジュールに登録</h1>
        <span className="kw-top-space" />
      </header>
      <main className="kw-body" style={{ gap: 16, paddingBottom: 24 }}>
        <div className="kw-note is-info"><span>「{candidateOneLine(candidate)}」 ○{t.maru} △{t.sankaku} ×{t.batsu}</span></div>
        {/* PC: 左に予定の中身、右に参加者と通知 */}
        <div className="kw-cols">
        <div>
        <div className="kw-field">
          <div className="kw-label">タイトル<span className="kw-req">*</span></div>
          <input className="kw-input" value={title} maxLength={100} onChange={(e) => setTitle(e.target.value)} aria-label="タイトル" />
        </div>
        <div className="kw-field">
          <div className="kw-label">日時<span className="kw-req">*</span></div>
          <input type="date" className="kw-input" value={date} onChange={(e) => setDate(e.target.value)} aria-label="日付" />
          <div style={{ display: 'flex', marginTop: 8 }}>
            <TimeRangeField start={start} end={end} onChange={(s, e) => { setStart(s); setEnd(e); }} surface="surface" />
          </div>
        </div>
        <div className="kw-field">
          <div className="kw-label">場所（任意）</div>
          <input className="kw-input" value={location} onChange={(e) => setLocation(e.target.value)} placeholder="例：部室" aria-label="場所" />
        </div>
        <div className="kw-field">
          <div className="kw-label">説明（任意）</div>
          <textarea className="kw-input" value={description} onChange={(e) => setDescription(e.target.value)} rows={2} aria-label="説明" style={{ height: 96, padding: '14px 18px' }} />
        </div>
        </div>
        <div>
        <div className="kw-field">
          <div className="kw-label">参加者</div>
          <div className="kw-group">
            {switchRow('○の人を参加者にする', `メンバー ${maruIds.length}人`, withMaru, setWithMaru, maruIds.length === 0)}
            {switchRow('△の人も参加者にする', `メンバー ${sankakuIds.length}人`, withSankaku, setWithSankaku, sankakuIds.length === 0)}
            {switchRow('参加者に通知する', '新しいスケジュールのお知らせを送ります', notify, setNotify, participants.length === 0)}
          </div>
          <span className="kw-hint" style={{ marginTop: 6 }}>名前だけで回答した人（メンバーに紐づいていない回答）は参加者に入りません。</span>
        </div>
        </div>
        </div>
      </main>
      <div className="kw-actionbar" style={isPc ? pcActionbar : fullActionbar}>
        <button className="kw-btn is-primary" disabled={saving} onClick={save} style={isPc ? pcActionBtn : undefined}>
          {saving ? <Loader2 className="animate-spin" /> : <CalendarPlus />}登録する
        </button>
      </div>
    </FullScreen>
  );
}
