import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Plus, X, Trash2, Link2, Calendar, ArrowLeft, Loader2, Clock, Lock, Unlock, ChevronLeft, ChevronRight, Pencil, AlertCircle, CheckCircle, Share2 } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId, publicAnonKey } from '../utils/supabase/info';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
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

// 編集・削除の小さなテキストボタン（タップ領域を40px確保）
const rowButtonStyle: React.CSSProperties = { minHeight: '40px', textDecoration: 'underline' };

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
      className="text-gray-900"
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
    <div className="border border-gray-200 rounded-xl" style={{ padding: '10px' }}>
      <div className="flex items-center justify-between mb-2">
        <button type="button" onClick={() => onMonthChange(new Date(year, m - 1, 1))} className="rounded-lg hover:bg-gray-100 text-gray-600 flex items-center justify-center" style={{ width: '40px', height: '40px' }} aria-label="前の月">
          <ChevronLeft className="w-5 h-5" />
        </button>
        <span className="text-sm text-gray-800" style={{ fontWeight: 700 }}>{year}年{m + 1}月</span>
        <button type="button" onClick={() => onMonthChange(new Date(year, m + 1, 1))} className="rounded-lg hover:bg-gray-100 text-gray-600 flex items-center justify-center" style={{ width: '40px', height: '40px' }} aria-label="次の月">
          <ChevronRight className="w-5 h-5" />
        </button>
      </div>
      <div className="grid grid-cols-7 gap-1 mb-1">
        {WEEKDAY_JA.map((w, i) => (
          <div key={w} className="text-center py-1" style={{ fontSize: '11px', fontWeight: 600, color: i === 0 ? '#dc2626' : i === 6 ? '#2563eb' : '#6b7280' }}>{w}</div>
        ))}
      </div>
      <div className="grid grid-cols-7 gap-1">
        {cells.map((d, i) => {
          if (!d) return <div key={`e-${i}`} className="h-10" />;
          const key = toDateKey(d);
          const times = timesByDate[key] || [];
          const count = times.length;
          const matchesCurrent = times.includes(currentTime);   // 今の時間帯で既に候補あり → タップで解除
          const hasOther = count > 0 && !matchesCurrent;        // 別の時間帯の候補のみ → タップで追加
          const isToday = key === todayKey;
          const isPast = key < todayKey;
          const dow = d.getDay();
          const timesLabel = times.map(t => t || '終日').join('、');
          return (
            <button
              key={key}
              type="button"
              onClick={() => onPick(key)}
              className="h-10 rounded-lg text-sm relative transition-colors"
              style={{
                backgroundColor: matchesCurrent ? 'var(--color-indigo-600)' : hasOther ? 'var(--color-indigo-50, #e0e7ff)' : '#fff',
                color: matchesCurrent ? '#fff' : hasOther ? 'var(--color-indigo-700, #3730a3)' : isPast ? '#9ca3af' : dow === 0 ? '#dc2626' : dow === 6 ? '#2563eb' : '#1f2937',
                fontWeight: count > 0 || isToday ? 700 : 400,
                border: matchesCurrent ? '1px solid var(--color-indigo-600)' : hasOther ? '1px solid var(--color-indigo-300, #a5b4fc)' : isToday ? '2px solid var(--color-indigo-500, #6366f1)' : '1px solid #e5e7eb',
                WebkitTapHighlightColor: 'transparent',
              }}
              aria-pressed={matchesCurrent}
              aria-label={`${m + 1}月${d.getDate()}日${count > 0 ? `（候補: ${timesLabel}）` : ''}`}
              title={count > 0 ? `候補: ${timesLabel}` : undefined}
            >
              {d.getDate()}
              {count > 1 && (
                <span className="absolute" style={{ top: '2px', right: '4px', fontSize: '9px', lineHeight: 1 }}>{count}</span>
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
      <div className="space-y-4 animate-view-enter">
        <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
          <button onClick={backToList} className="flex items-center gap-1 text-gray-600 hover:text-gray-900 text-sm mb-3">
            <ArrowLeft className="w-4 h-4" />一覧に戻る
          </button>
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <h2 className="text-gray-900 font-bold truncate">{selected.title}</h2>
              {selected.description && <p className="text-gray-600 text-sm mt-1 whitespace-pre-wrap">{selected.description}</p>}
              <p className="text-gray-400 text-xs mt-2">{responses.length}人が回答 ・ {closed ? '締め切り済み' : '受付中'}</p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2 mt-3">
            <button onClick={() => handleCopy(selected)} className="flex items-center gap-2 px-3 py-1.5 text-xs font-bold rounded-lg text-white" style={{ backgroundColor: 'var(--color-indigo-600)' }}>
              <Link2 className="w-4 h-4" />{copiedId === selected.id ? 'コピー済み' : 'リンクをコピー'}
            </button>
            <button onClick={openMyResponse} disabled={closed} className="flex items-center gap-2 px-3 py-1.5 text-xs rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-50 disabled:opacity-50" style={{ fontWeight: 700 }}>
              {myResponses.length > 0 ? <><Pencil className="w-4 h-4" />自分の回答を編集</> : <><Plus className="w-4 h-4" />自分の回答を追加</>}
            </button>
            {canManage && (
              <>
                <button onClick={() => handleToggleStatus(selected)} className="flex items-center gap-2 px-3 py-1.5 text-xs font-bold rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-50">
                  {selected.status === 'active' ? <><Lock className="w-4 h-4" />締め切る</> : <><Unlock className="w-4 h-4" />再開する</>}
                </button>
                <button onClick={() => handleDeletePoll(selected)} className="flex items-center gap-2 px-3 py-1.5 text-xs font-bold rounded-lg border" style={{ borderColor: '#fecaca', color: '#dc2626' }}>
                  <Trash2 className="w-4 h-4" />削除
                </button>
              </>
            )}
          </div>
          {/* 共有URL（タップで全選択） */}
          <div className="flex items-center gap-2 rounded-lg px-3 py-2" style={{ marginTop: '12px', backgroundColor: '#f9fafb', border: '1px solid #e5e7eb' }}>
            <Link2 className="w-4 h-4 flex-shrink-0" style={{ color: '#9ca3af' }} />
            <div className="w-full" style={{ minWidth: 0 }}>
              <ShareUrlText url={shareUrl(selected.public_token)} size="12px" />
            </div>
            {canNativeShare && (
              <button onClick={() => shareLink(selected)} aria-label="共有" className="flex-shrink-0 rounded-lg flex items-center justify-center text-gray-600" style={{ width: '36px', height: '36px' }}>
                <Share2 className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>

        {/* この更新より前に公開リンクからこの端末で送信した回答への案内 */}
        {legacyResponse && !isMine(legacyResponse) && (
          <div className="rounded-2xl p-4 flex items-start gap-2 text-sm" style={{ backgroundColor: '#fffbeb', color: '#92400e', border: '1px solid #fde68a' }}>
            <AlertCircle className="w-4 h-4 flex-shrink-0" style={{ marginTop: '2px' }} />
            <span>この端末から送信した「{legacyResponse.name}」の回答は、仕様変更により本人確認ができないため編集できません。{canManage ? '不要なら下の一覧から削除して、新しく回答し直してください。' : '内容を変えたい場合は新しく回答するか、作成者に古い回答の削除を依頼してください。'}</span>
          </div>
        )}

        {showRespond && (
          <div ref={respondFormRef} className="bg-white rounded-2xl shadow-lg p-4 sm:p-6" style={{ scrollMarginTop: '12px' }}>
            <h3 className="text-gray-900 mb-3" style={{ fontWeight: 700 }}>{editingResponse ? '自分の回答を編集' : '回答を追加'}</h3>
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
              <button onClick={() => { setEditingResponse(null); setShowRespond(true); }} className="mt-2 text-xs text-gray-500" style={rowButtonStyle}>
                別の回答として新しく追加する
              </button>
            )}
          </div>
        )}

        <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
          {resultsLoading ? (
            <div className="flex justify-center py-8"><Loader2 className="w-6 h-6 animate-spin text-indigo-600" /></div>
          ) : (
            <>
              <ScheduleResultsMatrix candidates={selected.candidates} responses={responses} mineIds={mineIds} />
              {responses.length > 0 && (
                <div className="mt-4" style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  {manageHint && <p className="text-xs text-gray-400">{manageHint}</p>}
                  {manageableResponses.map(r => {
                    const mine = isMine(r);
                    return (
                      <div key={r.id} className="flex items-center justify-between gap-2 px-3 py-1 rounded-lg" style={{ backgroundColor: mine ? '#eef2ff' : '#f9fafb' }}>
                        <span className="text-sm text-gray-800 truncate">
                          {r.name}{mine && <span style={{ fontSize: '10px', marginLeft: '4px', color: '#4f46e5' }}>(あなた)</span>}
                        </span>
                        <div className="flex gap-2 flex-shrink-0">
                          {mine && !closed && (
                            <button onClick={() => { setEditingResponse(r); setShowRespond(true); }} className="inline-flex items-center gap-1 px-2 py-2 text-xs text-blue-600" style={rowButtonStyle}>
                              <Pencil className="w-3 h-3" />編集
                            </button>
                          )}
                          {(canManage || (mine && !closed)) && (
                            <button onClick={() => deleteResponse(r)} className="inline-flex items-center gap-1 px-2 py-2 text-xs text-gray-500" style={rowButtonStyle}>
                              <Trash2 className="w-3 h-3" />削除
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    );
  }

  // ===== 一覧ビュー =====
  return (
    <div className="space-y-4 animate-view-enter">
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-gray-900 font-bold">日程調整</h2>
            <p className="text-gray-600 mt-1 text-sm">候補日時を作成し、リンクで参加可否を集めます</p>
          </div>
          <button onClick={() => { resetCreate(); setShowCreate(true); }} className="flex items-center gap-2 px-4 py-2 text-white rounded-lg shadow-md" style={{ backgroundColor: 'var(--color-indigo-600)' }}>
            <Plus className="w-5 h-5" /><span className="hidden sm:inline">作成</span>
          </button>
        </div>
      </div>

      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        {loading ? (
          <div className="flex justify-center py-10"><Loader2 className="w-6 h-6 animate-spin text-indigo-600" /></div>
        ) : polls.length === 0 ? (
          <div className="text-center py-12">
            <Calendar className="w-14 h-14 text-gray-300 mx-auto mb-3" />
            <p className="text-gray-500 text-sm">日程調整はまだありません</p>
            <button onClick={() => { resetCreate(); setShowCreate(true); }} className="mt-4 px-4 py-2 text-white rounded-lg text-sm" style={{ backgroundColor: 'var(--color-indigo-600)' }}>最初の日程調整を作成</button>
          </div>
        ) : (
          <div className="space-y-3">
            {polls.map(poll => (
              <div key={poll.id} className="border border-gray-200 rounded-xl p-4 hover:border-indigo-300 transition-colors">
                <div className="flex items-start justify-between gap-2">
                  <button onClick={() => openResults(poll)} className="flex-1 min-w-0 text-left">
                    <div className="flex items-center gap-2">
                      <h3 className="text-gray-900 font-medium truncate">{poll.title}</h3>
                      {poll.status === 'closed' && <span className="text-[10px] px-1.5 py-0.5 rounded-full flex-shrink-0" style={{ backgroundColor: '#f3f4f6', color: '#6b7280' }}>締切</span>}
                    </div>
                    <p className="text-gray-500 text-xs mt-1 flex items-center gap-2 flex-wrap">
                      <span className="inline-flex items-center gap-1"><Clock className="w-3 h-3" />{poll.candidates?.length || 0}候補</span>
                      <span>・ {poll.responseCount || 0}人回答</span>
                    </p>
                  </button>
                  <div className="flex items-center gap-1 flex-shrink-0">
                    <button onClick={() => handleCopy(poll)} title="リンクをコピー" className="p-2 text-gray-500 hover:text-indigo-600 hover:bg-indigo-50 rounded-lg">
                      <Link2 className="w-4 h-4" />
                    </button>
                    {(poll.isOwner || poll.created_by === currentUserId || isAdmin) && (
                      <button onClick={() => handleDeletePoll(poll)} title="削除" className="p-2 text-gray-500 hover:text-red-600 hover:bg-red-50 rounded-lg">
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                </div>
                {copiedId === poll.id && <p className="text-xs mt-2" style={{ color: '#16a34a' }}>リンクをコピーしました</p>}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 作成モーダル */}
      {createModal.render && createPortal(
        <div
          className={`fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4 bg-black/50 ${createModal.closing ? 'animate-modal-fade-out' : 'animate-modal-fade-in'}`}
          style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)', backdropFilter: 'blur(8px)', WebkitBackdropFilter: 'blur(8px)' }}
          onClick={() => createModal.requestClose()}
        >
          <div
            className={`bg-white w-full sm:w-[560px] sm:rounded-2xl rounded-t-2xl flex flex-col overflow-hidden h-[92vh] sm:h-auto sm:max-h-[90vh] ${createModal.closing ? 'animate-modal-slide-down' : 'animate-modal-slide-up'}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between p-4 border-b flex-shrink-0">
              <h3 className="font-bold text-gray-900">日程調整を作成</h3>
              <button onClick={() => createModal.requestClose()} className="p-1 hover:bg-gray-100 rounded"><X className="w-5 h-5 text-gray-500" /></button>
            </div>
            <div className="flex-1 overflow-y-auto p-4 space-y-4">
              <div>
                <label className="block text-sm text-gray-700 mb-1">タイトル <span style={{ color: '#ef4444' }}>*</span></label>
                <input type="text" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="例：6月定例会議" className="w-full px-3 py-2 border border-gray-300 rounded-lg" style={{ fontSize: '16px' }} />
              </div>
              <div>
                <label className="block text-sm text-gray-700 mb-1">説明（任意）</label>
                <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} placeholder="補足事項など" className="w-full px-3 py-2 border border-gray-300 rounded-lg" style={{ fontSize: '16px' }} />
              </div>

              {/* 候補日時（調整さん風）: 時間帯を入力 → カレンダーの日付をタップで追加 */}
              <div>
                <label className="block text-sm text-gray-700 mb-1">時間帯（任意）</label>
                <input
                  type="text"
                  value={timeText}
                  onChange={(e) => setTimeText(e.target.value)}
                  onBlur={() => setTimeText(normalizeTimeText(timeText))}
                  placeholder="例：19:00〜21:00"
                  className="w-full px-3 py-2 border border-gray-300 rounded-lg"
                  style={{ fontSize: '16px' }}
                />
                <p className="text-xs text-gray-400 mt-1">開始〜終了を1つの欄に入力します（空欄なら日付のみ）。下のカレンダーで日付をタップすると、この時間帯で候補に追加されます。同じ時間帯のままもう一度タップすると解除できます。</p>
              </div>
              <div>
                <label className="block text-sm text-gray-700 mb-1">候補日時 <span style={{ color: '#ef4444' }}>*</span></label>
                <CandidateCalendar month={calMonth} onMonthChange={setCalMonth} timesByDate={timesByDate} currentTime={currentTime} onPick={pickDate} />
                {draftCandidates.length > 0 ? (
                  <div style={{ marginTop: '12px' }}>
                    <p className="text-xs text-gray-500 mb-1">追加済みの候補（{draftCandidates.length}件）</p>
                    <div className="flex flex-wrap gap-2">
                      {draftCandidates.map(cd => (
                        <span key={cd.id} className="inline-flex items-center gap-1 rounded-lg text-xs" style={{ backgroundColor: 'var(--color-indigo-50)', color: 'var(--color-indigo-700)', paddingLeft: '8px' }}>
                          <span style={{ lineHeight: 1.25 }}>{cd.label.replace('\n', ' ')}</span>
                          <button type="button" onClick={() => removeCandidate(cd.id)} aria-label="候補を削除" className="flex items-center justify-center" style={{ width: '28px', height: '28px' }}>
                            <X style={{ width: '14px', height: '14px' }} />
                          </button>
                        </span>
                      ))}
                    </div>
                  </div>
                ) : (
                  <p className="text-xs text-gray-400 mt-2">まだ候補がありません。カレンダーの日付をタップして追加してください。</p>
                )}
              </div>
            </div>
            <div className="p-4 border-t flex-shrink-0 flex gap-2">
              <button onClick={() => createModal.requestClose()} className="flex-1 py-2 border border-gray-300 text-gray-700 rounded-lg text-sm font-medium hover:bg-gray-50">キャンセル</button>
              <button onClick={handleCreate} disabled={creating || !title.trim() || draftCandidates.length === 0} className="flex-1 py-2 text-white rounded-lg text-sm font-bold disabled:opacity-50 flex items-center justify-center gap-2" style={{ backgroundColor: 'var(--color-indigo-600)' }}>
                {creating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}作成する
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* 作成完了モーダル: 共有URLを見やすく表示 */}
      {doneModal.render && createdPoll && createPortal(
        <div
          className={`fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4 bg-black/50 ${doneModal.closing ? 'animate-modal-fade-out' : 'animate-modal-fade-in'}`}
          style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)', backdropFilter: 'blur(8px)', WebkitBackdropFilter: 'blur(8px)' }}
          onClick={() => doneModal.requestClose()}
        >
          <div
            className={`bg-white w-full sm:rounded-2xl rounded-t-2xl overflow-hidden ${doneModal.closing ? 'animate-modal-slide-down' : 'animate-modal-slide-up'}`}
            style={{ maxWidth: '480px' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-4">
              <div className="flex items-center gap-2 mb-3">
                <div className="rounded-xl flex items-center justify-center flex-shrink-0" style={{ width: '36px', height: '36px', backgroundColor: '#dcfce7' }}>
                  <CheckCircle className="w-5 h-5" style={{ color: '#16a34a' }} />
                </div>
                <div className="min-w-0">
                  <h3 className="text-gray-900" style={{ fontWeight: 700 }}>日程調整を作成しました</h3>
                  <p className="text-xs text-gray-500 truncate">{createdPoll.title}</p>
                </div>
              </div>
              <p className="text-sm text-gray-700 mb-2">このリンクを共有して参加可否を集めてください</p>
              <div className="rounded-xl border border-gray-300 px-3 py-2" style={{ backgroundColor: '#f9fafb' }}>
                <ShareUrlText url={shareUrl(createdPoll.public_token)} />
              </div>
              <p className="text-xs mt-1" style={{ color: doneCopied ? '#16a34a' : '#9ca3af', minHeight: '16px' }}>
                {doneCopied ? 'リンクをコピーしました' : 'URLをタップすると全選択できます'}
              </p>
              <div className="flex gap-2 mt-4">
                <button
                  onClick={async () => {
                    const ok = await copyText(shareUrl(createdPoll.public_token));
                    setDoneCopied(ok);
                    if (!ok) alert('コピーに失敗しました。URLを長押しして選択・コピーしてください');
                  }}
                  className="flex-1 py-3 text-white rounded-xl text-sm flex items-center justify-center gap-2"
                  style={{ backgroundColor: 'var(--color-indigo-600)', fontWeight: 700 }}
                >
                  <Link2 className="w-4 h-4" />リンクをコピー
                </button>
                {canNativeShare && (
                  <button onClick={() => shareLink(createdPoll)} className="flex-1 py-3 rounded-xl text-sm border border-gray-300 text-gray-700 flex items-center justify-center gap-2" style={{ fontWeight: 700 }}>
                    <Share2 className="w-4 h-4" />共有
                  </button>
                )}
              </div>
              <button onClick={() => doneModal.requestClose()} className="w-full mt-2 py-3 text-sm text-gray-600" style={{ minHeight: '44px' }}>閉じる</button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}
