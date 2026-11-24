import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Plus, X, Trash2, Link2, Calendar, Loader2, Clock, Lock, Unlock, ChevronLeft, ChevronRight, Pencil, CheckCircle, Share2, MoreHorizontal } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId, publicAnonKey } from '../utils/supabase/info';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { usePcLayout } from '../hooks/usePcLayout';
import { PcPageHead, pcWide } from './PcPageHead';
import { PcMenuButton } from './PcMenuButton';
import {
  ScheduleResultsMatrix, ScheduleResponseForm, Candidate, PollResponse, Mark,
  loadMyEditTokens, saveMyEditToken, removeMyEditToken, loadLegacyResponseId, clearLegacyResponseId,
  WEEKDAY_JA, toDateKey, normalizeTimeText, buildCandidate,
} from './scheduleShared';

interface ScheduleAdjustmentProps {
  organizationName: string;
  organizationId: string;
  currentUserId: string;
  currentUserName?: string;
  currentUserRole?: string;
  onBack: () => void;
}

interface Poll {
  id: string;
  title: string;
  description?: string;
  candidates: Candidate[];
  public_token: string;
  status: 'active' | 'closed';
  created_by: string;
  created_by_name?: string;
  created_at: string;
  responseCount?: number;
  isOwner?: boolean;
}

// 作成中の候補（日付キー・時間帯テキストを保持し、カレンダー上のトグルに使う）
type DraftCandidate = Candidate & { date: string; time: string };

const base = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;
// 共有リンク: /s/<token>（Vercel の api/schedule-link が OGP を付与し /?schedule=<token> へ転送する。
// LINE 等のプレビューで「日程調整」のリンクだと分かる）
const shareUrl = (token: string) => `${window.location.origin}/s/${token}`;
const canNativeShare = typeof navigator !== 'undefined' && typeof (navigator as any).share === 'function';

// 画面の土台（灰色の背景・スクロール・safe-area は Dashboard 側の包みが持つ）
const rootBase: React.CSSProperties = { overflow: 'visible', minHeight: '100%', maxWidth: 672, margin: '0 auto', background: 'transparent' };
const actionbarStyle: React.CSSProperties = { position: 'sticky', bottom: 0, zIndex: 2, background: 'linear-gradient(to top, var(--kw-bg) 70%, transparent)', paddingBottom: 'calc(16px + env(safe-area-inset-bottom, 0px))' };

// 共有URLの表示。1行の input だとスマホで末尾が切れて読めないため、折り返して全体を見せる。
// タップで全選択できるようにして、コピーしやすくする。
function ShareUrlText({ url, size = '13px' }: { url: string; size?: string }) {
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
      style={{
        wordBreak: 'break-all', lineHeight: 1.5, fontSize: size,
        userSelect: 'all', WebkitUserSelect: 'all', cursor: 'text', minWidth: 0,
      }}
    >
      {url}
    </div>
  );
}

async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch {}
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.focus(); ta.select();
    const ok = document.execCommand('copy'); document.body.removeChild(ta); return ok;
  } catch { return false; }
}

// ---------------------------------------------------------------
// 候補日時カレンダー（調整さん風）: 日付をタップすると「その日付 × 現在の時間帯」を候補に追加/解除
// ---------------------------------------------------------------
function CandidateCalendar({
  month, onMonthChange, timesByDate, currentTime, onPick,
}: {
  month: Date;                              // 表示中の月（1日）
  onMonthChange: (next: Date) => void;
  timesByDate: Record<string, string[]>;    // 日付キー → その日の候補の時間帯一覧
  currentTime: string;                      // 現在入力中の時間帯（正規化済み）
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

  return (
    <div className="kw-card" style={{ padding: 12, gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <button type="button" onClick={() => onMonthChange(new Date(year, m - 1, 1))} className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="前の月">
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
          const count = times.length;
          const matchesCurrent = times.includes(currentTime);   // 今の時間帯で既に候補あり → タップで解除
          const hasOther = count > 0 && !matchesCurrent;        // 別の時間帯の候補のみ → タップで追加
          const isToday = key === todayKey;
          const isPast = key < todayKey;
          const dow = d.getDay();
          const timesLabel = times.map(t => t || '終日').join('、');
          const cls = [isPast ? 'is-out' : dow === 0 ? 'is-sun' : dow === 6 ? 'is-sat' : '', hasOther ? 'is-sel' : '', isToday && !matchesCurrent ? 'is-today' : ''].filter(Boolean).join(' ');
          return (
            <button
              key={key}
              type="button"
              onClick={() => onPick(key)}
              className={cls}
              style={matchesCurrent
                ? { background: 'var(--kw-p)', color: '#fff', fontWeight: 700, WebkitTapHighlightColor: 'transparent' }
                : { fontWeight: count > 0 || isToday ? 700 : 400, WebkitTapHighlightColor: 'transparent' }}
              aria-pressed={matchesCurrent}
              aria-label={`${m + 1}月${d.getDate()}日${count > 0 ? `（候補: ${timesLabel}）` : ''}`}
              title={count > 0 ? `候補: ${timesLabel}` : undefined}
            >
              {d.getDate()}
              {count > 1 && (
                <span style={{ position: 'absolute', top: 3, right: 6, width: 'auto', height: 'auto', fontSize: 10, lineHeight: 1 }}>{count}</span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function ScheduleAdjustment({ organizationName, organizationId, currentUserId, currentUserName, currentUserRole, onBack }: ScheduleAdjustmentProps) {
  const supabase = createClient();
  const isPc = usePcLayout();
  const root = isPc ? pcWide(rootBase) : rootBase;
  const [view, setView] = useState<'list' | 'results'>('list');
  const [polls, setPolls] = useState<Poll[]>([]);
  const [isAdmin, setIsAdmin] = useState(currentUserRole === 'admin' || currentUserRole === 'attendance_manager');
  const [loading, setLoading] = useState(true);

  // 作成フォーム
  const [showCreate, setShowCreate] = useState(false);
  const createModal = useAnimatedModal(showCreate, () => setShowCreate(false));
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [draftCandidates, setDraftCandidates] = useState<DraftCandidate[]>([]);
  const [timeText, setTimeText] = useState('');
  const [calMonth, setCalMonth] = useState<Date>(() => { const n = new Date(); return new Date(n.getFullYear(), n.getMonth(), 1); });
  const [creating, setCreating] = useState(false);
  // 作成完了モーダル（共有URLを見やすく表示）
  const [createdPoll, setCreatedPoll] = useState<Poll | null>(null);
  const doneModal = useAnimatedModal(!!createdPoll, () => setCreatedPoll(null));
  const [doneCopied, setDoneCopied] = useState(false);
  // 結果画面の「…」操作シート
  const [showMenu, setShowMenu] = useState(false);
  const menuModal = useAnimatedModal(showMenu, () => setShowMenu(false));

  // 結果
  const [selected, setSelected] = useState<Poll | null>(null);
  const [responses, setResponses] = useState<PollResponse[]>([]);
  const [viewerCanManage, setViewerCanManage] = useState(false);
  const [resultsLoading, setResultsLoading] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  // 表示中の日程調整ID。別の日程調整に切り替えた後に届いた古い応答を捨てるために使う
  const activePollIdRef = useRef<string | null>(null);
  // 結果画面での回答（メンバー本人）
  const [showRespond, setShowRespond] = useState(false);
  const [editingResponse, setEditingResponse] = useState<PollResponse | null>(null);
  const [submittingResp, setSubmittingResp] = useState(false);
  const respondFormRef = useRef<HTMLDivElement>(null);
  // 自分の回答の編集トークン（端末ローカル。公開リンクから回答した分もここで本人判定できる）
  const [myTokens, setMyTokens] = useState<Record<string, string>>({});
  // この更新より前に公開リンクからこの端末で送信した回答のID（本人確認はできないので案内のみ）
  const [legacyResponseId, setLegacyResponseId] = useState<string | null>(null);

  const token = useCallback(async () => {
    const { data: { session } } = await supabase.auth.getSession();
    return session?.access_token || '';
  }, [supabase]);

  const fetchPolls = useCallback(async () => {
    try {
      const t = await token();
      if (!t) { setLoading(false); return; }
      const res = await fetch(`${base}/organizations/${organizationId}/schedule-polls`, { headers: { Authorization: `Bearer ${t}` } });
      const r = await res.json();
      if (res.ok && r.success) { setPolls(r.polls || []); setIsAdmin(!!r.isAdmin); }
    } catch (e) { console.error('[Schedule] list error', e); }
    finally { setLoading(false); }
  }, [organizationId, token]);

  useEffect(() => { fetchPolls(); }, [fetchPolls]);

  // 更新ボタン/プルダウン更新で再取得
  useEffect(() => {
    const onRefresh = () => fetchPolls();
    window.addEventListener('appRefresh', onRefresh);
    return () => window.removeEventListener('appRefresh', onRefresh);
  }, [fetchPolls]);

  // 回答フォームを開いたら、Dashboard の固定オーバーレイ内でもフォームが見えるようスクロール
  // （window.scrollTo は overflow-y-auto の親コンテナには効かないため scrollIntoView を使う）
  useEffect(() => {
    if (showRespond) respondFormRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [showRespond, editingResponse?.id]);

  const loadResults = useCallback(async (poll: Poll) => {
    if (activePollIdRef.current !== poll.id) return; // 既に別の日程調整へ移動していたら何もしない
    setResultsLoading(true);
    try {
      // ログイントークンで取得すると、各回答に isMine（自分の回答か）が付く
      const t = await token();
      const res = await fetch(`${base}/schedule-polls/by-token/${poll.public_token}`, { headers: { Authorization: `Bearer ${t || publicAnonKey}` } });
      const r = await res.json();
      if (activePollIdRef.current !== poll.id) return; // 既に別の日程調整へ移動していたら破棄
      if (res.ok && r.valid) {
        setResponses(r.responses || []);
        setViewerCanManage(!!r.viewerCanManage);
        // candidatesは最新を反映
        setSelected({ ...poll, candidates: r.poll.candidates || poll.candidates, status: r.poll.status });
      } else {
        setResponses([]);
      }
    } catch (e) { console.error('[Schedule] results error', e); }
    finally { if (activePollIdRef.current === poll.id) setResultsLoading(false); }
  }, [token]);

  const openResults = (poll: Poll) => {
    activePollIdRef.current = poll.id;
    setSelected(poll);
    setResponses([]);
    setViewerCanManage(false);
    setMyTokens(loadMyEditTokens(poll.public_token));
    setLegacyResponseId(loadLegacyResponseId(poll.public_token));
    setShowRespond(false);
    setEditingResponse(null);
    setView('results');
    loadResults(poll);
  };

  const backToList = () => {
    activePollIdRef.current = null;
    setView('list');
    setSelected(null);
    setShowMenu(false);
    setShowRespond(false);
    setEditingResponse(null);
  };

  // ===== 候補日時（調整さん風）=====
  const currentTime = normalizeTimeText(timeText);
  // 日付タップ: 「その日付 × 現在の時間帯」の候補があれば解除、無ければ追加
  const pickDate = (dateKey: string) => {
    const time = currentTime;
    setDraftCandidates(prev => {
      const exists = prev.find(c => c.date === dateKey && c.time === time);
      if (exists) return prev.filter(c => c.id !== exists.id);
      return [...prev, buildCandidate(dateKey, time)].sort((a, b) => (a.sortKey || '').localeCompare(b.sortKey || ''));
    });
  };
  const removeCandidate = (id: string) => setDraftCandidates(prev => prev.filter(c => c.id !== id));
  const timesByDate = useMemo(() => {
    const out: Record<string, string[]> = {};
    for (const c of draftCandidates) (out[c.date] ||= []).push(c.time);
    return out;
  }, [draftCandidates]);

  const resetCreate = () => {
    setTitle(''); setDescription(''); setDraftCandidates([]); setTimeText('');
    const n = new Date(); setCalMonth(new Date(n.getFullYear(), n.getMonth(), 1));
  };

  const handleCreate = async () => {
    if (!title.trim()) { alert('タイトルを入力してください'); return; }
    if (draftCandidates.length === 0) { alert('候補日時を1つ以上追加してください'); return; }
    setCreating(true);
    try {
      const t = await token();
      const candidates: Candidate[] = draftCandidates.map(({ id, label, sortKey }) => ({ id, label, sortKey }));
      const res = await fetch(`${base}/organizations/${organizationId}/schedule-polls`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: title.trim(), description: description.trim(), candidates }),
      });
      const r = await res.json();
      if (res.ok && r.success) {
        setShowCreate(false);
        resetCreate();
        // 作成完了: 共有URLを見やすく表示（コピーも試みる）
        if (r.poll?.public_token) {
          const ok = await copyText(shareUrl(r.poll.public_token));
          setDoneCopied(ok);
          setCreatedPoll(r.poll);
        } else {
          alert('日程調整を作成しました。');
        }
        await fetchPolls();
      } else {
        alert(r.error || '作成に失敗しました');
      }
    } catch (e) { console.error('[Schedule] create error', e); alert('作成に失敗しました'); }
    finally { setCreating(false); }
  };

  const handleCopy = async (poll: Poll) => {
    const ok = await copyText(shareUrl(poll.public_token));
    if (ok) { setCopiedId(poll.id); setTimeout(() => setCopiedId(null), 2000); }
    else alert('コピーに失敗しました。リンク: ' + shareUrl(poll.public_token));
  };

  const shareLink = async (poll: Poll) => {
    try {
      await (navigator as any).share({
        title: `【日程調整】${poll.title}`,
        text: `「${poll.title}」の日程調整です。候補日時の参加可否を回答してください。`,
        url: shareUrl(poll.public_token),
      });
    } catch { /* ユーザーがキャンセル */ }
  };

  const handleToggleStatus = async (poll: Poll) => {
    const next = poll.status === 'active' ? 'closed' : 'active';
    try {
      const t = await token();
      const res = await fetch(`${base}/organizations/${organizationId}/schedule-polls/${poll.id}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: next }),
      });
      const r = await res.json();
      if (res.ok && r.success) {
        setPolls(prev => prev.map(p => p.id === poll.id ? { ...p, status: next } : p));
        setSelected(prev => (prev && prev.id === poll.id) ? { ...prev, status: next } : prev);
        // 締め切ったら開いている回答フォームは閉じる
        if (next === 'closed' && activePollIdRef.current === poll.id) { setShowRespond(false); setEditingResponse(null); }
      } else alert(r.error || '更新に失敗しました');
    } catch (e) { console.error('[Schedule] status error', e); alert('更新に失敗しました'); }
  };

  const handleDeletePoll = async (poll: Poll) => {
    if (!confirm(`「${poll.title}」を削除しますか？回答もすべて削除されます。`)) return;
    try {
      const t = await token();
      const res = await fetch(`${base}/organizations/${organizationId}/schedule-polls/${poll.id}`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${t}` },
      });
      const r = await res.json();
      if (res.ok && r.success) {
        setPolls(prev => prev.filter(p => p.id !== poll.id));
        if (activePollIdRef.current === poll.id) backToList();
      } else alert(r.error || '削除に失敗しました');
    } catch (e) { console.error('[Schedule] delete error', e); alert('削除に失敗しました'); }
  };

  // 自分の回答か（ログインユーザー一致 or 端末に編集トークンあり）
  const isMine = useCallback((r: PollResponse) => !!r.isMine || !!myTokens[r.id], [myTokens]);

  const submitResponse = async (data: { name: string; comment: string; marks: Record<string, Mark> }) => {
    if (!selected) return;
    const poll = selected;
    setSubmittingResp(true);
    try {
      const t = await token();
      const res = await fetch(`${base}/schedule-polls/by-token/${poll.public_token}/respond`, {
        method: 'POST', headers: { Authorization: `Bearer ${t || publicAnonKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          responseId: editingResponse?.id || null,
          editToken: editingResponse ? (myTokens[editingResponse.id] || null) : null,
          name: data.name, comment: data.comment, marks: data.marks,
        }),
      });
      const r = await res.json();
      if (res.ok && r.success) {
        const stillHere = activePollIdRef.current === poll.id;
        if (r.responseId && r.editToken) {
          if (stillHere) setMyTokens(prev => saveMyEditToken(poll.public_token, prev, r.responseId, r.editToken));
          else saveMyEditToken(poll.public_token, {}, r.responseId, r.editToken); // 別の日程調整へ移動済み: 保存のみ
        }
        if (!stillHere) { await fetchPolls(); return; }
        setShowRespond(false); setEditingResponse(null);
        await loadResults(poll);
        await fetchPolls();
      } else alert(r.error || '送信に失敗しました');
    } catch (e) { console.error('[Schedule] respond error', e); alert('送信に失敗しました'); }
    finally { setSubmittingResp(false); }
  };

  const deleteResponse = async (resp: PollResponse) => {
    if (!selected) return;
    const poll = selected;
    const mine = isMine(resp);
    if (!confirm(mine ? 'あなたの回答を削除しますか？' : `${resp.name} さんの回答を削除しますか？`)) return;
    try {
      const t = await token();
      const et = myTokens[resp.id];
      // 編集トークンは URL に載せずヘッダーで送る (URL はアクセスログに残るため)
      const url = `${base}/schedule-polls/by-token/${poll.public_token}/responses/${resp.id}`;
      const headers: Record<string, string> = { Authorization: `Bearer ${t || publicAnonKey}`, ...(et ? { 'X-Edit-Token': et } : {}) };
      const res = await fetch(url, { method: 'DELETE', headers });
      const r = await res.json();
      if (res.ok && r.success) {
        const stillHere = activePollIdRef.current === poll.id;
        if (stillHere) setMyTokens(prev => removeMyEditToken(poll.public_token, prev, resp.id));
        else removeMyEditToken(poll.public_token, {}, resp.id); // 別の日程調整へ移動済み: 保存のみ
        if (legacyResponseId === resp.id) { clearLegacyResponseId(poll.public_token); if (stillHere) setLegacyResponseId(null); }
        if (!stillHere) { await fetchPolls(); return; }
        if (editingResponse?.id === resp.id) { setShowRespond(false); setEditingResponse(null); }
        await loadResults(poll); await fetchPolls();
      }
      else alert(r.error || '削除に失敗しました');
    } catch (e) { console.error('[Schedule] del resp error', e); alert('削除に失敗しました'); }
  };

  // ===== 結果ビュー =====
  if (view === 'results' && selected) {
    const closed = selected.status === 'closed';
    const canManage = selected.isOwner || selected.created_by === currentUserId || isAdmin || viewerCanManage;
    const myResponses = responses.filter(isMine);
    const mineIds = new Set<string>(myResponses.map(r => r.id));
    // 編集・削除ボタンを表示する回答: 自分の回答（受付中のみ）、または作成者/管理者なら全回答（削除のみ）
    const manageableResponses = responses.filter(r => canManage || (isMine(r) && !closed));
    const legacyResponse = legacyResponseId ? (responses.find(r => r.id === legacyResponseId) || null) : null;
    const manageHint = manageableResponses.length > 0
      ? (canManage ? '' : '自分の回答の編集・削除')
      : closed
        ? '締め切られたため回答の編集・削除はできません'
        : '回答の編集・削除は、回答した本人のみ行えます';
    const openMyResponse = () => {
      if (myResponses.length > 0) { setEditingResponse(myResponses[0]); setShowRespond(true); }
      else { setEditingResponse(null); setShowRespond(v => !v); }
    };
    return (
      <div className="kw kw-enter" style={root}>
        {isPc ? (
          <PcPageHead title={selected.title} backLabel="日程調整" onBack={backToList}>
            {canManage && (
              <PcMenuButton
                label="メニュー"
                className="kw-btn is-tonal"
                items={[
                  { label: selected.status === 'active' ? '締め切る' : '再開する', icon: selected.status === 'active' ? <Lock /> : <Unlock />, onSelect: () => handleToggleStatus(selected) },
                  { label: '削除', icon: <Trash2 />, danger: true, onSelect: () => handleDeletePoll(selected) },
                ]}
              />
            )}
            <button onClick={() => handleCopy(selected)} className="kw-btn is-primary">
              <Link2 />{copiedId === selected.id ? 'コピー済み' : '回答リンクをコピー'}
            </button>
          </PcPageHead>
        ) : (
        <header className="kw-top is-sub">
          <button className="kw-icon-btn" aria-label="戻る" onClick={backToList}><ChevronLeft /></button>
          <h1 />
          {canManage ? (
            <button className="kw-icon-btn" aria-label="この日程調整の操作" onClick={() => setShowMenu(true)}><MoreHorizontal /></button>
          ) : <span className="kw-top-space" />}
        </header>
        )}
        <main className="kw-body" style={{ gap: 16 }}>
          <div style={{ padding: '0 4px', display: 'flex', flexDirection: 'column', gap: 6 }}>
            {!isPc && <h2 className="kw-title" style={{ fontSize: 22, wordBreak: 'break-word' }}>{selected.title}</h2>}
            {selected.description && <p style={{ whiteSpace: 'pre-wrap', fontSize: 15, color: 'var(--kw-sub)' }}>{selected.description}</p>}
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="kw-sub kw-num" style={{ fontSize: 14 }}>{responses.length}人が回答</span>
              <span className={`kw-pill ${closed ? '' : 'is-ok'}`}>{closed ? '締め切り済み' : '受付中'}</span>
            </div>
          </div>

          {/* この更新より前に公開リンクからこの端末で送信した回答への案内 */}
          {legacyResponse && !isMine(legacyResponse) && (
            <div className="kw-note">
              <span>この端末から送信した「{legacyResponse.name}」の回答は編集できません。{canManage ? '下の一覧から削除して回答し直してください。' : '作成者に削除を依頼してください。'}</span>
            </div>
          )}

          {showRespond && (
            <div ref={respondFormRef} className="kw-card" style={{ scrollMarginTop: 12 }}>
              <h2 style={{ fontSize: 17, fontWeight: 700 }}>{editingResponse ? '自分の回答を編集' : '回答を追加'}</h2>
              <ScheduleResponseForm
                key={editingResponse?.id || 'new'}
                candidates={selected.candidates}
                initial={editingResponse ? { name: editingResponse.name, comment: editingResponse.comment, marks: editingResponse.marks } : (currentUserName ? { name: currentUserName, marks: {} } : null)}
                submitting={submittingResp}
                submitLabel={editingResponse ? '更新する' : '回答する'}
                onSubmit={submitResponse}
                onCancel={() => { setShowRespond(false); setEditingResponse(null); }}
              />
              {editingResponse && (
                <button onClick={() => { setEditingResponse(null); setShowRespond(true); }} className="kw-btn is-text is-sub" style={{ alignSelf: 'flex-start' }}>
                  別の回答として新しく追加する
                </button>
              )}
            </div>
          )}

          <div className="kw-card" style={{ padding: '12px 16px' }}>
            {resultsLoading ? (
              <div style={{ display: 'flex', justifyContent: 'center', padding: '32px 0', color: 'var(--kw-p)' }}><Loader2 className="animate-spin" /></div>
            ) : (
              <ScheduleResultsMatrix candidates={selected.candidates} responses={responses} mineIds={mineIds} />
            )}
          </div>

          {!showRespond && (
            <button onClick={openMyResponse} disabled={closed} className="kw-btn is-white is-block" style={isPc ? { alignSelf: 'flex-start', width: 'auto', padding: '0 28px' } : undefined}>
              {myResponses.length > 0 ? <><Pencil />自分の回答を編集</> : <><Plus />自分の回答を追加</>}
            </button>
          )}

          {!resultsLoading && responses.length > 0 && (
            <section className="kw-sec">
              <div className="kw-sec-h"><h2>一人ずつの回答</h2></div>
              {manageHint && <span className="kw-sub" style={{ padding: '0 4px' }}>{manageHint}</span>}
              {manageableResponses.length > 0 && (
                <div className="kw-group">
                  {manageableResponses.map(r => {
                    const mine = isMine(r);
                    return (
                      <div key={r.id} className="kw-row" style={{ minHeight: 56, background: mine ? 'var(--kw-p-soft)' : undefined }}>
                        <span className="kw-row-main">
                          <b className="kw-ellip">{r.name}{mine && <span style={{ fontSize: 12, marginLeft: 6, color: 'var(--kw-p)', fontWeight: 600 }}>(あなた)</span>}</b>
                        </span>
                        {mine && !closed && (
                          <button onClick={() => { setEditingResponse(r); setShowRespond(true); }} className="kw-btn is-text">
                            編集
                          </button>
                        )}
                        {(canManage || (mine && !closed)) && (
                          <button onClick={() => deleteResponse(r)} className="kw-btn is-text is-sub">
                            削除
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {/* 共有URL（タップで全選択） */}
          <div className="kw-group">
            <div className="kw-row" style={{ minHeight: 56 }}>
              <span className="kw-ic"><Link2 /></span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <ShareUrlText url={shareUrl(selected.public_token)} size="13px" />
              </div>
              {canNativeShare && (
                <button onClick={() => shareLink(selected)} aria-label="共有" className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }}>
                  <Share2 />
                </button>
              )}
            </div>
          </div>
        </main>

        {!showRespond && !isPc && (
          <div className="kw-actionbar" style={actionbarStyle}>
            <button onClick={() => handleCopy(selected)} className="kw-btn is-primary">
              <Link2 />{copiedId === selected.id ? 'コピー済み' : '回答リンクをコピー'}
            </button>
          </div>
        )}

        {/* 「…」の操作シート */}
        {menuModal.render && createPortal(
          <div className={`kw${menuModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'transparent' }}>
            <button className="kw-scrim" aria-label="閉じる" onClick={menuModal.requestClose} />
            <div className="kw-sheet" style={{ gap: 16, maxHeight: '90%', paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
              <span className="kw-grab" />
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <h2 style={{ flex: 1 }}>日程調整の操作</h2>
                <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={menuModal.requestClose}><X /></button>
              </div>
              <div className="kw-group">
                <button className="kw-row" onClick={() => { menuModal.requestClose(); handleToggleStatus(selected); }}>
                  <span className="kw-ic is-plain" style={{ background: 'var(--kw-surface)' }}>{selected.status === 'active' ? <Lock /> : <Unlock />}</span>
                  <span className="kw-row-main"><b>{selected.status === 'active' ? '締め切る' : '再開する'}</b></span>
                </button>
                <button className="kw-row" style={{ color: 'var(--kw-ng)' }} onClick={() => { menuModal.requestClose(); handleDeletePoll(selected); }}>
                  <span className="kw-ic is-ng"><Trash2 /></span>
                  <span className="kw-row-main"><b>削除</b></span>
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
      </div>
    );
  }

  // ===== 一覧ビュー =====
  const openCreate = () => { resetCreate(); setShowCreate(true); };
  return (
    <div className="kw kw-enter" style={root}>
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
        {loading ? (
          <div style={{ display: 'flex', justifyContent: 'center', padding: '40px 0', color: 'var(--kw-p)' }}><Loader2 className="animate-spin" /></div>
        ) : polls.length === 0 ? (
          <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', padding: '40px 20px' }}>
            <span className="kw-ic" style={{ width: 56, height: 56 }}><Calendar /></span>
            <p className="kw-sub" style={{ fontSize: 15 }}>日程調整はまだありません</p>
            <button onClick={openCreate} className="kw-btn is-tonal">最初の日程調整を作成</button>
          </div>
        ) : isPc ? (
          <div className="kw-card" style={{ padding: 0, overflow: 'hidden' }}>
            <table className="pc-tbl">
              <thead>
                <tr><th style={{ width: '40%' }}>件名</th><th className="is-num">候補</th><th className="is-num">回答</th><th>状態</th><th /></tr>
              </thead>
              <tbody>
                {polls.map(poll => (
                  <tr key={poll.id} onClick={() => openResults(poll)}>
                    <td><b style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>{poll.title}</b></td>
                    <td className="is-num">{poll.candidates?.length || 0}件</td>
                    <td className="is-num">{poll.responseCount || 0}人</td>
                    <td><span className={`kw-pill ${poll.status === 'closed' ? '' : 'is-ok'}`}>{poll.status === 'closed' ? '締め切り済み' : '受付中'}</span></td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <span style={{ display: 'inline-flex', gap: 8 }}>
                        <button onClick={(e) => { e.stopPropagation(); handleCopy(poll); }} className="kw-btn is-tonal is-sm">
                          <Link2 />{copiedId === poll.id ? 'コピー済み' : 'リンクをコピー'}
                        </button>
                        {(poll.isOwner || poll.created_by === currentUserId || isAdmin) && (
                          <button onClick={(e) => { e.stopPropagation(); handleDeletePoll(poll); }} className="kw-btn is-text is-sm" style={{ color: 'var(--kw-ng)' }}>
                            削除
                          </button>
                        )}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="kw-group">
            {polls.map(poll => (
              <div key={poll.id}>
                <div className="kw-row">
                  <button onClick={() => openResults(poll)} className="kw-row-main" style={{ textAlign: 'left', flexDirection: 'row', alignItems: 'center', gap: 14 }}>
                    <span className="kw-ic"><Clock /></span>
                    <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
                      <b className="kw-ellip" style={{ fontSize: 15, fontWeight: 600 }}>{poll.title}</b>
                      <span className="kw-sub kw-num">候補 {poll.candidates?.length || 0}件 ・ {poll.responseCount || 0}人が回答</span>
                    </span>
                    {poll.status === 'closed' && <span className="kw-pill">締切</span>}
                  </button>
                  <button onClick={() => handleCopy(poll)} title="リンクをコピー" aria-label="リンクをコピー" className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }}>
                    <Link2 />
                  </button>
                  {(poll.isOwner || poll.created_by === currentUserId || isAdmin) && (
                    <button onClick={() => handleDeletePoll(poll)} title="削除" aria-label="削除" className="kw-icon-btn" style={{ background: 'var(--kw-soft)', color: 'var(--kw-ng)' }}>
                      <Trash2 />
                    </button>
                  )}
                </div>
                {copiedId === poll.id && <p className="kw-sub" style={{ padding: '0 18px 12px', color: 'var(--kw-ok)', fontWeight: 600 }}>リンクをコピーしました</p>}
              </div>
            ))}
          </div>
        )}
      </main>

      {polls.length > 0 && !isPc && (
        <div className="kw-actionbar" style={actionbarStyle}>
          <button onClick={openCreate} className="kw-btn is-primary"><Plus />作成</button>
        </div>
      )}

      {/* 作成の全画面フォーム */}
      {createModal.render && createPortal(
        <div
          className={`kw kw-full${createModal.closing ? ' is-closing' : ''} kw-enter`}
          style={{ position: 'fixed', inset: 0, zIndex: 50, paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)', opacity: createModal.closing ? 0 : undefined, transition: 'opacity .2s ease' }}
        >
          <header className="kw-top is-sub" style={{ flex: 'none', maxWidth: 672, width: '100%', margin: '0 auto' }}>
            <button type="button" className="kw-icon-btn" aria-label="キャンセル" onClick={() => createModal.requestClose()}><X /></button>
            <h1>日程調整を作成</h1>
            <span className="kw-top-space" />
          </header>
          <main className="kw-body" style={{ gap: 16, overflowY: 'auto', overscrollBehavior: 'contain', minHeight: 0, maxWidth: 672, width: '100%', margin: '0 auto' }}>
            <div className="kw-field">
              <div className="kw-label">タイトル<span className="kw-req">*</span></div>
              <input type="text" className="kw-input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="例：6月定例会議" aria-label="タイトル" />
            </div>
            <div className="kw-field">
              <div className="kw-label">説明（任意）</div>
              <textarea className="kw-input" value={description} onChange={(e) => setDescription(e.target.value)} rows={2} placeholder="補足事項など" aria-label="説明" style={{ height: 96, padding: '14px 18px' }} />
            </div>

            {/* 候補日時（調整さん風）: 時間帯を入力 → カレンダーの日付をタップで追加 */}
            <div className="kw-form">
              <div className="kw-form-row">
                <label>時間帯</label>
                <input
                  type="text"
                  value={timeText}
                  onChange={(e) => setTimeText(e.target.value)}
                  onBlur={() => setTimeText(normalizeTimeText(timeText))}
                  placeholder="例：19:00〜21:00（任意）"
                  aria-label="時間帯"
                />
              </div>
            </div>
            <div className="kw-field">
              <div className="kw-label">候補日時<span className="kw-req">*</span></div>
              <CandidateCalendar month={calMonth} onMonthChange={setCalMonth} timesByDate={timesByDate} currentTime={currentTime} onPick={pickDate} />
            </div>
            {draftCandidates.length > 0 ? (
              <div className="kw-field">
                <div className="kw-label">追加済みの候補（{draftCandidates.length}件）</div>
                <div className="kw-form">
                  {draftCandidates.map(cd => (
                    <div key={cd.id} className="kw-form-row">
                      <span className="kw-val">
                        <span style={{ lineHeight: 1.3 }}>{cd.label.replace('\n', ' ')}</span>
                        <button type="button" onClick={() => removeCandidate(cd.id)} aria-label="候補を削除" style={{ color: '#A3A9B5', display: 'inline-flex', width: 44, height: 44, alignItems: 'center', justifyContent: 'center', margin: '0 -10px 0 0' }}>
                          <X style={{ width: 18, height: 18 }} />
                        </button>
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <span className="kw-sub" style={{ padding: '0 4px' }}>カレンダーの日付をタップして候補を追加</span>
            )}
          </main>
          <div className="kw-actionbar" style={{ flex: 'none', marginTop: 0, paddingBottom: 16, maxWidth: 672, width: '100%', marginLeft: 'auto', marginRight: 'auto' }}>
            <button onClick={handleCreate} disabled={creating || !title.trim() || draftCandidates.length === 0} className="kw-btn is-primary">
              {creating ? <Loader2 className="animate-spin" /> : <Plus />}作成する
            </button>
          </div>
        </div>,
        document.body
      )}

      {/* 作成完了シート: 共有URLを見やすく表示 */}
      {doneModal.render && createdPoll && createPortal(
        <div className={`kw${doneModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={doneModal.requestClose} />
          <div className="kw-sheet" style={{ gap: 16, maxHeight: '90%', paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <span className="kw-ic is-ok"><CheckCircle /></span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <h2>日程調整を作成しました</h2>
                <p className="kw-sub kw-ellip">{createdPoll.title}</p>
              </div>
              <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={doneModal.requestClose}><X /></button>
            </div>
            <div className="kw-scroll" style={{ gap: 8 }}>
              <div style={{ borderRadius: 16, background: 'var(--kw-soft)', padding: '12px 16px' }}>
                <ShareUrlText url={shareUrl(createdPoll.public_token)} />
              </div>
              <span className="kw-sub" style={{ padding: '0 4px', minHeight: 20, color: doneCopied ? 'var(--kw-ok)' : undefined, fontWeight: doneCopied ? 600 : undefined }}>
                {doneCopied ? 'リンクをコピーしました' : 'URLをタップすると全選択できます'}
              </span>
            </div>
            <div style={{ display: 'flex', gap: 10 }}>
              <button
                onClick={async () => {
                  const ok = await copyText(shareUrl(createdPoll.public_token));
                  setDoneCopied(ok);
                  if (!ok) alert('コピーに失敗しました。URLを長押しして選択・コピーしてください');
                }}
                className="kw-btn is-primary"
                style={{ flex: 1 }}
              >
                <Link2 />リンクをコピー
              </button>
              {canNativeShare && (
                <button onClick={() => shareLink(createdPoll)} className="kw-btn is-secondary" style={{ flex: 1 }}>
                  <Share2 />共有
                </button>
              )}
            </div>
            <button onClick={() => doneModal.requestClose()} className="kw-btn is-text is-sub is-block">閉じる</button>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}
