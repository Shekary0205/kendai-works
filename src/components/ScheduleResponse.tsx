import React, { useState, useEffect, useCallback } from 'react';
import { Calendar, Loader2, CheckCircle, Lock } from 'lucide-react';
import { projectId, publicAnonKey } from '../utils/supabase/info';
import { ScheduleResultsMatrix, ScheduleResponseForm, Candidate, PollResponse, Mark } from './scheduleShared';

interface ScheduleResponseProps {
  token: string;
  onExit?: () => void;
}

interface PublicPoll {
  id: string;
  title: string;
  description?: string;
  candidates: Candidate[];
  status: 'active' | 'closed';
  createdByName?: string;
  organizationName?: string;
}

const base = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;
const authHeader = { Authorization: `Bearer ${publicAnonKey}` };

export function ScheduleResponse({ token, onExit }: ScheduleResponseProps) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [poll, setPoll] = useState<PublicPoll | null>(null);
  const [responses, setResponses] = useState<PollResponse[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [myResponseId, setMyResponseId] = useState<string | null>(() => {
    try { return localStorage.getItem(`schedule_resp:${token}`); } catch { return null; }
  });
  const [justSubmitted, setJustSubmitted] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`${base}/schedule-polls/by-token/${token}`, { headers: authHeader });
      const r = await res.json();
      if (res.ok && r.valid) {
        setPoll(r.poll);
        setResponses(r.responses || []);
        setError(null);
      } else {
        setError(r.error || '無効なリンクです');
      }
    } catch (e) {
      console.error('[ScheduleResponse] load error', e);
      setError('読み込みに失敗しました');
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => { load(); }, [load]);

  const myResponse = responses.find(r => r.id === myResponseId) || null;

  const submit = async (data: { name: string; comment: string; marks: Record<string, Mark> }) => {
    setSubmitting(true);
    try {
      const res = await fetch(`${base}/schedule-polls/by-token/${token}/respond`, {
        method: 'POST',
        headers: { ...authHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify({ responseId: myResponseId, name: data.name, comment: data.comment, marks: data.marks }),
      });
      const r = await res.json();
      if (res.ok && r.success) {
        if (r.responseId) {
          setMyResponseId(r.responseId);
          try { localStorage.setItem(`schedule_resp:${token}`, r.responseId); } catch {}
        }
        setJustSubmitted(true);
        await load();
      } else {
        alert(r.error || '送信に失敗しました');
      }
    } catch (e) {
      console.error('[ScheduleResponse] submit error', e);
      alert('送信に失敗しました');
    } finally {
      setSubmitting(false);
    }
  };

  const startEdit = (r: PollResponse) => {
    setMyResponseId(r.id);
    try { localStorage.setItem(`schedule_resp:${token}`, r.id); } catch {}
    setJustSubmitted(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const wrap = (children: React.ReactNode) => (
    <div className="min-h-screen w-full bg-gradient-to-br from-blue-50 via-indigo-50 to-purple-50" style={{ minHeight: '100vh' }}>
      <div className="max-w-2xl mx-auto px-4 py-8 space-y-4">{children}</div>
    </div>
  );

  if (loading) {
    return wrap(
      <div className="flex items-center justify-center" style={{ minHeight: '70vh' }}>
        <Loader2 className="w-8 h-8 animate-spin text-indigo-600" />
      </div>
    );
  }

  if (error || !poll) {
    return wrap(
      <div className="bg-white rounded-2xl shadow-lg p-8 text-center mt-10">
        <Calendar className="w-14 h-14 text-gray-300 mx-auto mb-3" />
        <p className="text-gray-700 font-bold mb-1">日程調整を開けませんでした</p>
        <p className="text-gray-500 text-sm">{error || '無効なリンクです'}</p>
        {onExit && <button onClick={onExit} className="mt-4 px-4 py-2 text-white rounded-lg text-sm" style={{ backgroundColor: 'var(--color-indigo-600)' }}>アプリを開く</button>}
      </div>
    );
  }

  const closed = poll.status === 'closed';

  return wrap(
    <div className="space-y-4">
      {/* ヘッダー */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <div className="flex items-center gap-2 mb-2">
          <div className="w-9 h-9 rounded-xl flex items-center justify-center flex-shrink-0" style={{ backgroundColor: 'var(--color-indigo-50)' }}>
            <Calendar className="w-5 h-5" style={{ color: 'var(--color-indigo-600)' }} />
          </div>
          <div className="min-w-0">
            <h1 className="text-gray-900 font-bold truncate">{poll.title}</h1>
            {poll.organizationName && <p className="text-gray-500 text-xs">{poll.organizationName}</p>}
          </div>
        </div>
        {poll.description && <p className="text-gray-700 text-sm whitespace-pre-wrap mt-2">{poll.description}</p>}
        {closed && (
          <div className="mt-3 flex items-center gap-2 text-sm" style={{ color: '#6b7280' }}>
            <Lock className="w-4 h-4" />この日程調整は締め切られました
          </div>
        )}
      </div>

      {/* 回答フォーム（受付中のみ） */}
      {!closed && (
        <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
          <div className="flex items-center justify-between mb-3">
            <h2 className="font-bold text-gray-900">{myResponse ? 'あなたの回答を編集' : '参加可否を入力'}</h2>
            {justSubmitted && (
              <span className="inline-flex items-center gap-1 text-sm" style={{ color: '#16a34a' }}>
                <CheckCircle className="w-4 h-4" />送信しました
              </span>
            )}
          </div>
          <p className="text-xs text-gray-400 mb-3">○=参加可能 / △=未定 / ×=不可</p>
          <ScheduleResponseForm
            key={myResponseId || 'new'}
            candidates={poll.candidates}
            initial={myResponse ? { name: myResponse.name, comment: myResponse.comment, marks: myResponse.marks } : null}
            submitting={submitting}
            submitLabel={myResponse ? '回答を更新' : '回答を送信'}
            onSubmit={submit}
          />
          {myResponse && (
            <button
              onClick={() => { setMyResponseId(null); try { localStorage.removeItem(`schedule_resp:${token}`); } catch {} setJustSubmitted(false); }}
              className="mt-2 text-xs text-gray-500 hover:underline"
            >
              別の人として新しく回答する
            </button>
          )}
        </div>
      )}

      {/* 集計結果 */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <h2 className="font-bold text-gray-900 mb-3">みんなの回答（{responses.length}人）</h2>
        <ScheduleResultsMatrix candidates={poll.candidates} responses={responses} />
        {responses.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-2">
            {responses.map(r => (
              <button key={r.id} onClick={() => startEdit(r)} className="text-xs px-2 py-1 rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50">
                {r.name} を編集
              </button>
            ))}
          </div>
        )}
      </div>

      {onExit && (
        <div className="text-center pb-6">
          <button onClick={onExit} className="text-sm text-gray-500 hover:underline">アプリを開く</button>
        </div>
      )}
    </div>
  );
}
