import React, { useState, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { Plus, X, Trash2, Link2, Calendar, ArrowLeft, Loader2, Clock, Lock, Unlock, RefreshCw } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId, publicAnonKey } from '../utils/supabase/info';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { ScheduleResultsMatrix, ScheduleResponseForm, Candidate, PollResponse, Mark } from './scheduleShared';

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

const WD = ['日', '月', '火', '水', '木', '金', '土'];
const base = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;
const shareUrl = (token: string) => `${window.location.origin}${window.location.pathname}?schedule=${token}`;

async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch {}
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.focus(); ta.select();
    const ok = document.execCommand('copy'); document.body.removeChild(ta); return ok;
  } catch { return false; }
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
  const [draftCandidates, setDraftCandidates] = useState<Candidate[]>([]);
  const [cDate, setCDate] = useState('');
  const [cStart, setCStart] = useState('');
  const [cEnd, setCEnd] = useState('');
  const [creating, setCreating] = useState(false);

  // 結果
  const [selected, setSelected] = useState<Poll | null>(null);
  const [responses, setResponses] = useState<PollResponse[]>([]);
  const [resultsLoading, setResultsLoading] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  // 結果画面での回答（メンバー本人）
  const [showRespond, setShowRespond] = useState(false);
  const [editingResponse, setEditingResponse] = useState<PollResponse | null>(null);
  const [submittingResp, setSubmittingResp] = useState(false);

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

  const loadResults = useCallback(async (poll: Poll) => {
    setResultsLoading(true);
    try {
      const res = await fetch(`${base}/schedule-polls/by-token/${poll.public_token}`, { headers: { Authorization: `Bearer ${publicAnonKey}` } });
      const r = await res.json();
      if (res.ok && r.valid) {
        setResponses(r.responses || []);
        // candidatesは最新を反映
        setSelected({ ...poll, candidates: r.poll.candidates || poll.candidates, status: r.poll.status });
      } else {
        setResponses([]);
      }
    } catch (e) { console.error('[Schedule] results error', e); }
    finally { setResultsLoading(false); }
  }, []);

  const openResults = (poll: Poll) => {
    setSelected(poll);
    setResponses([]);
    setView('results');
    loadResults(poll);
  };

  // 候補追加
  const addCandidate = () => {
    if (!cDate) { alert('日付を選択してください'); return; }
    const d = new Date(`${cDate}T00:00:00`);
    const md = `${d.getMonth() + 1}/${d.getDate()}(${WD[d.getDay()]})`;
    const timePart = cStart ? `${cStart}${cEnd ? `〜${cEnd}` : ''}` : '';
    const label = timePart ? `${md}\n${timePart}` : md;
    const sortKey = `${cDate}T${cStart || '00:00'}`;
    const id = `c-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    setDraftCandidates(prev => [...prev, { id, label, sortKey }].sort((a, b) => (a.sortKey || '').localeCompare(b.sortKey || '')));
    setCStart(''); setCEnd('');
  };
  const removeCandidate = (id: string) => setDraftCandidates(prev => prev.filter(c => c.id !== id));

  const resetCreate = () => { setTitle(''); setDescription(''); setDraftCandidates([]); setCDate(''); setCStart(''); setCEnd(''); };

  const handleCreate = async () => {
    if (!title.trim()) { alert('タイトルを入力してください'); return; }
    if (draftCandidates.length === 0) { alert('候補日時を1つ以上追加してください'); return; }
    setCreating(true);
    try {
      const t = await token();
      const res = await fetch(`${base}/organizations/${organizationId}/schedule-polls`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: title.trim(), description: description.trim(), candidates: draftCandidates }),
      });
      const r = await res.json();
      if (res.ok && r.success) {
        setShowCreate(false);
        resetCreate();
        await fetchPolls();
        // 作成直後にリンクをコピー
        if (r.poll?.public_token) {
          const ok = await copyText(shareUrl(r.poll.public_token));
          alert(ok ? '日程調整を作成し、リンクをコピーしました！' : '日程調整を作成しました。');
        }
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
        if (selected?.id === poll.id) setSelected({ ...selected, status: next });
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
        if (selected?.id === poll.id) { setView('list'); setSelected(null); }
      } else alert(r.error || '削除に失敗しました');
    } catch (e) { console.error('[Schedule] delete error', e); alert('削除に失敗しました'); }
  };

  const submitResponse = async (data: { name: string; comment: string; marks: Record<string, Mark> }) => {
    if (!selected) return;
    setSubmittingResp(true);
    try {
      const res = await fetch(`${base}/schedule-polls/by-token/${selected.public_token}/respond`, {
        method: 'POST', headers: { Authorization: `Bearer ${publicAnonKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ responseId: editingResponse?.id || null, name: data.name, comment: data.comment, marks: data.marks }),
      });
      const r = await res.json();
      if (res.ok && r.success) {
        setShowRespond(false); setEditingResponse(null);
        await loadResults(selected);
        await fetchPolls();
      } else alert(r.error || '送信に失敗しました');
    } catch (e) { console.error('[Schedule] respond error', e); alert('送信に失敗しました'); }
    finally { setSubmittingResp(false); }
  };

  const deleteResponse = async (resp: PollResponse) => {
    if (!selected) return;
    if (!confirm(`${resp.name} さんの回答を削除しますか？`)) return;
    try {
      const res = await fetch(`${base}/schedule-polls/by-token/${selected.public_token}/responses/${resp.id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${publicAnonKey}` } });
      const r = await res.json();
      if (res.ok && r.success) { await loadResults(selected); await fetchPolls(); }
      else alert(r.error || '削除に失敗しました');
    } catch (e) { console.error('[Schedule] del resp error', e); alert('削除に失敗しました'); }
  };

  // ===== 結果ビュー =====
  if (view === 'results' && selected) {
    const canManage = selected.isOwner || selected.created_by === currentUserId || isAdmin;
    return (
      <div className="space-y-4 animate-view-enter">
        <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
          <button onClick={() => { setView('list'); setSelected(null); }} className="flex items-center gap-1 text-gray-600 hover:text-gray-900 text-sm mb-3">
            <ArrowLeft className="w-4 h-4" />一覧に戻る
          </button>
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <h2 className="text-gray-900 font-bold truncate">{selected.title}</h2>
              {selected.description && <p className="text-gray-600 text-sm mt-1 whitespace-pre-wrap">{selected.description}</p>}
              <p className="text-gray-400 text-xs mt-2">{responses.length}人が回答 ・ {selected.status === 'closed' ? '締め切り済み' : '受付中'}</p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2 mt-3">
            <button onClick={() => handleCopy(selected)} className="flex items-center gap-2 px-3 py-1.5 text-xs font-bold rounded-lg text-white" style={{ backgroundColor: 'var(--color-indigo-600)' }}>
              <Link2 className="w-3.5 h-3.5" />{copiedId === selected.id ? 'コピー済み' : 'リンクをコピー'}
            </button>
            <button onClick={() => { setEditingResponse(null); setShowRespond(v => !v); }} disabled={selected.status === 'closed'} className="flex items-center gap-2 px-3 py-1.5 text-xs font-bold rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-50 disabled:opacity-50">
              <Plus className="w-3.5 h-3.5" />自分の回答を追加
            </button>
            {canManage && (
              <>
                <button onClick={() => handleToggleStatus(selected)} className="flex items-center gap-2 px-3 py-1.5 text-xs font-bold rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-50">
                  {selected.status === 'active' ? <><Lock className="w-3.5 h-3.5" />締め切る</> : <><Unlock className="w-3.5 h-3.5" />再開する</>}
                </button>
                <button onClick={() => handleDeletePoll(selected)} className="flex items-center gap-2 px-3 py-1.5 text-xs font-bold rounded-lg border" style={{ borderColor: '#fecaca', color: '#dc2626' }}>
                  <Trash2 className="w-3.5 h-3.5" />削除
                </button>
              </>
            )}
          </div>
        </div>

        {showRespond && (
          <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
            <h3 className="font-bold text-gray-900 mb-3">{editingResponse ? '回答を編集' : '回答を追加'}</h3>
            <ScheduleResponseForm
              key={editingResponse?.id || 'new'}
              candidates={selected.candidates}
              initial={editingResponse ? { name: editingResponse.name, comment: editingResponse.comment, marks: editingResponse.marks } : (currentUserName ? { name: currentUserName, marks: {} } : null)}
              submitting={submittingResp}
              submitLabel={editingResponse ? '更新する' : '回答する'}
              onSubmit={submitResponse}
              onCancel={() => { setShowRespond(false); setEditingResponse(null); }}
            />
          </div>
        )}

        <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
          {resultsLoading ? (
            <div className="flex justify-center py-8"><Loader2 className="w-6 h-6 animate-spin text-indigo-600" /></div>
          ) : (
            <>
              <ScheduleResultsMatrix candidates={selected.candidates} responses={responses} />
              {responses.length > 0 && (
                <div className="mt-4 space-y-1.5">
                  <p className="text-xs text-gray-400">回答の編集・削除</p>
                  {responses.map(r => (
                    <div key={r.id} className="flex items-center justify-between gap-2 px-3 py-2 bg-gray-50 rounded-lg">
                      <span className="text-sm text-gray-800 truncate">{r.name}</span>
                      <div className="flex gap-2 flex-shrink-0">
                        <button onClick={() => { setEditingResponse(r); setShowRespond(true); window.scrollTo({ top: 0, behavior: 'smooth' }); }} className="text-xs text-blue-600 hover:underline">編集</button>
                        <button onClick={() => deleteResponse(r)} className="text-xs text-gray-500 hover:underline">削除</button>
                      </div>
                    </div>
                  ))}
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
              <div>
                <label className="block text-sm text-gray-700 mb-1">候補日時を追加</label>
                <div className="flex flex-wrap items-center gap-2">
                  <input type="date" value={cDate} onChange={(e) => setCDate(e.target.value)} className="px-3 py-2 border border-gray-300 rounded-lg" style={{ fontSize: '16px' }} />
                  <input type="time" value={cStart} onChange={(e) => setCStart(e.target.value)} className="px-2 py-2 border border-gray-300 rounded-lg" style={{ fontSize: '16px' }} />
                  <span className="text-gray-400">〜</span>
                  <input type="time" value={cEnd} onChange={(e) => setCEnd(e.target.value)} className="px-2 py-2 border border-gray-300 rounded-lg" style={{ fontSize: '16px' }} />
                  <button onClick={addCandidate} className="px-3 py-2 text-white rounded-lg text-sm font-bold" style={{ backgroundColor: '#16a34a' }}>追加</button>
                </div>
                <p className="text-xs text-gray-400 mt-1">時刻は任意です（日付のみでも追加できます）</p>
                {draftCandidates.length > 0 && (
                  <div className="mt-3 flex flex-wrap gap-2">
                    {draftCandidates.map(cd => (
                      <span key={cd.id} className="inline-flex items-center gap-2 px-2 py-1 rounded-lg text-xs" style={{ backgroundColor: 'var(--color-indigo-50)', color: 'var(--color-indigo-700)' }}>
                        <span className="whitespace-pre-line leading-tight">{cd.label.replace('\n', ' ')}</span>
                        <button onClick={() => removeCandidate(cd.id)}><X className="w-3.5 h-3.5" /></button>
                      </span>
                    ))}
                  </div>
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
    </div>
  );
}
