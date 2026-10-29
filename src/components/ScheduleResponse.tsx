import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Calendar, Loader2, CheckCircle, Lock, Pencil, Trash2, AlertCircle } from 'lucide-react';
import { projectId, publicAnonKey } from '../utils/supabase/info';
import { createClient } from '../utils/supabase/client';
import {
  ScheduleResultsMatrix, ScheduleResponseForm, Candidate, PollResponse, Mark,
  loadMyEditTokens, saveMyEditToken, removeMyEditToken, loadLegacyResponseId, clearLegacyResponseId,
} from './scheduleShared';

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

// ログイン中ならユーザーのアクセストークン、未ログインなら anon キーを Authorization に使う。
// （ログイン中は回答に user_id が紐付き、別端末からでも自分の回答を編集できる）
async function buildAuthHeader(): Promise<{ Authorization: string }> {
  try {
    const { data: { session } } = await createClient().auth.getSession();
    return { Authorization: `Bearer ${session?.access_token || publicAnonKey}` };
  } catch {
    return { Authorization: `Bearer ${publicAnonKey}` };
  }
}

// 'auto' = 自分の回答があればそれを編集、無ければ新規 / 'new' = 明示的に新規 / それ以外 = 編集中の回答ID
type FormMode = 'auto' | 'new' | string;

// 編集・削除の小さなテキストボタン（タップ領域を40px確保）
const rowButtonStyle: React.CSSProperties = { minHeight: '40px', textDecoration: 'underline' };

export function ScheduleResponse({ token, onExit }: ScheduleResponseProps) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const [poll, setPoll] = useState<PublicPoll | null>(null);
  const [responses, setResponses] = useState<PollResponse[]>([]);
  const [viewerCanManage, setViewerCanManage] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  // 自分の回答の編集トークン（端末ローカル）
  const [myTokens, setMyTokens] = useState<Record<string, string>>(() => loadMyEditTokens(token));
  // この更新より前にこの端末から送信した回答のID（本人確認はできないので案内のみ）
  const [legacyResponseId, setLegacyResponseId] = useState<string | null>(() => loadLegacyResponseId(token));
  const [mode, setMode] = useState<FormMode>('auto');
  const [justSubmitted, setJustSubmitted] = useState(false);
  // 初回読み込みが成功した後の再取得失敗は致命的エラーにしない
  const hasPollRef = useRef(false);

  const load = useCallback(async () => {
    try {
      const headers = await buildAuthHeader();
      const res = await fetch(`${base}/schedule-polls/by-token/${token}`, { headers });
      const r = await res.json();
      if (res.ok && r.valid) {
        hasPollRef.current = true;
        setPoll(r.poll);
        setResponses(r.responses || []);
        setViewerCanManage(!!r.viewerCanManage);
        setError(null);
        setReloadError(null);
      } else if (hasPollRef.current) {
        setReloadError(r.error || '最新の回答の取得に失敗しました');
      } else {
        setError(r.error || '無効なリンクです');
      }
    } catch (e) {
      console.error('[ScheduleResponse] load error', e);
      if (hasPollRef.current) setReloadError('最新の回答の取得に失敗しました。ページを再読み込みしてください');
      else setError('読み込みに失敗しました');
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => { load(); }, [load]);

  // ブラウザのタブ/履歴でも日程調整だと分かるタイトルにする
  useEffect(() => {
    if (!poll) return;
    const prev = document.title;
    document.title = `【日程調整】${poll.title}`;
    return () => { document.title = prev; };
  }, [poll?.title]);

  // 自分の回答か（ログインユーザー一致 or 端末に編集トークンあり）
  const isMine = useCallback((r: PollResponse) => !!r.isMine || !!myTokens[r.id], [myTokens]);
  const myResponses = responses.filter(isMine);
  const mineIds = new Set<string>(myResponses.map(r => r.id));

  // 旧形式で記録された回答: 既に無い／自分の回答として確認できたなら記録を消す
  const legacyResponse = legacyResponseId ? (responses.find(r => r.id === legacyResponseId) || null) : null;
  useEffect(() => {
    // 読み込みに成功した後だけ判定する（初回読み込み失敗時に記録を消さない）
    if (!legacyResponseId || loading || !poll) return;
    if (!legacyResponse || isMine(legacyResponse)) {
      clearLegacyResponseId(token);
      setLegacyResponseId(null);
    }
  }, [legacyResponseId, legacyResponse, isMine, loading, poll, token]);

  // 現在フォームで編集中の自分の回答（無ければ新規入力）
  const editing: PollResponse | null =
    mode === 'new' ? null
    : mode === 'auto' ? (myResponses[0] || null)
    : (myResponses.find(r => r.id === mode) || null);

  const submit = async (data: { name: string; comment: string; marks: Record<string, Mark> }) => {
    setSubmitting(true);
    try {
      const headers = await buildAuthHeader();
      const res = await fetch(`${base}/schedule-polls/by-token/${token}/respond`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          responseId: editing?.id || null,
          editToken: editing ? (myTokens[editing.id] || null) : null,
          name: data.name,
          comment: data.comment,
          marks: data.marks,
        }),
      });
      const r = await res.json();
      if (res.ok && r.success) {
        if (r.responseId) {
          if (r.editToken) setMyTokens(prev => saveMyEditToken(token, prev, r.responseId, r.editToken));
          // 再取得に失敗しても「自分の回答」として扱えるよう、送信内容をローカルにも反映しておく
          const wasEditing = editing;
          setResponses(prev => wasEditing
            ? prev.map(x => x.id === r.responseId ? { ...x, name: data.name, comment: data.comment, marks: data.marks } : x)
            : [...prev.filter(x => x.id !== r.responseId), { id: r.responseId, name: data.name, comment: data.comment, marks: data.marks }]);
          setMode(r.responseId);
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
    if (!isMine(r)) return;
    setMode(r.id);
    setJustSubmitted(false);
    // このページはアプリのルート直下に描画されるので window のスクロールで先頭に戻れる
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const startNew = () => {
    setMode('new');
    setJustSubmitted(false);
  };

  const deleteResponse = async (r: PollResponse) => {
    const mine = isMine(r);
    if (!mine && !viewerCanManage) return;
    if (!confirm(mine ? 'あなたの回答を削除しますか？' : `${r.name} さんの回答を削除しますか？`)) return;
    try {
      const et = myTokens[r.id];
      // 編集トークンは URL に載せずヘッダーで送る (URL はアクセスログに残るため)
      const headers: Record<string, string> = { ...(await buildAuthHeader()), ...(et ? { 'X-Edit-Token': et } : {}) };
      const url = `${base}/schedule-polls/by-token/${token}/responses/${r.id}`;
      const res = await fetch(url, { method: 'DELETE', headers });
      const rr = await res.json();
      if (res.ok && rr.success) {
        setMyTokens(prev => removeMyEditToken(token, prev, r.id));
        if (mode === r.id) setMode('auto');
        setJustSubmitted(false);
        await load();
      } else {
        alert(rr.error || '削除に失敗しました');
      }
    } catch (e) {
      console.error('[ScheduleResponse] delete error', e);
      alert('削除に失敗しました');
    }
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
  // 編集・削除ボタンを表示する回答: 自分の回答（受付中のみ）、または作成者/管理者なら全回答（削除のみ）
  const manageableResponses = responses.filter(r => viewerCanManage || (isMine(r) && !closed));
  const manageHint = manageableResponses.length > 0
    ? (viewerCanManage ? '' : '自分の回答の編集・削除')
    : closed
      ? '締め切られたため回答の編集・削除はできません'
      : '回答の編集・削除は、回答した本人のみ行えます';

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

      {/* この更新より前にこの端末から送信した回答への案内 */}
      {legacyResponse && !isMine(legacyResponse) && (
        <div className="rounded-2xl p-4 flex items-start gap-2 text-sm" style={{ backgroundColor: '#fffbeb', color: '#92400e', border: '1px solid #fde68a' }}>
          <AlertCircle className="w-4 h-4 flex-shrink-0" style={{ marginTop: '2px' }} />
          <span>この端末から送信した「{legacyResponse.name}」の回答は、仕様変更により本人確認ができないため編集できません。{closed ? '' : '内容を変えたい場合は新しく回答するか、'}作成者に古い回答の削除を依頼してください。</span>
        </div>
      )}

      {/* 回答フォーム（受付中のみ） */}
      {!closed && (
        <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-gray-900" style={{ fontWeight: 700 }}>{editing ? 'あなたの回答を編集' : '参加可否を入力'}</h2>
            {justSubmitted && (
              <span className="inline-flex items-center gap-1 text-sm" style={{ color: '#16a34a' }}>
                <CheckCircle className="w-4 h-4" />送信しました
              </span>
            )}
          </div>
          <p className="text-xs text-gray-400 mb-3">○=参加可能 / △=未定 / ×=不可</p>
          <ScheduleResponseForm
            key={editing?.id || 'new'}
            candidates={poll.candidates}
            initial={editing ? { name: editing.name, comment: editing.comment, marks: editing.marks } : null}
            submitting={submitting}
            submitLabel={editing ? '回答を更新' : '回答を送信'}
            onSubmit={submit}
          />
          {editing && (
            <button onClick={startNew} className="mt-2 text-xs text-gray-500" style={rowButtonStyle}>
              別の人として新しく回答する
            </button>
          )}
          {!editing && myResponses.length > 0 && (
            <button onClick={() => startEdit(myResponses[0])} className="mt-2 text-xs text-gray-500" style={rowButtonStyle}>
              自分の回答（{myResponses[0].name}）を編集する
            </button>
          )}
        </div>
      )}

      {/* 集計結果 */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <h2 className="text-gray-900 mb-3" style={{ fontWeight: 700 }}>みんなの回答（{responses.length}人）</h2>
        {reloadError && (
          <div className="mb-3 flex items-center justify-between gap-2 text-xs rounded-lg px-3 py-2" style={{ backgroundColor: '#fef2f2', color: '#b91c1c' }}>
            <span>{reloadError}</span>
            <button onClick={() => load()} className="flex-shrink-0 px-2" style={rowButtonStyle}>再読み込み</button>
          </div>
        )}
        <ScheduleResultsMatrix candidates={poll.candidates} responses={responses} mineIds={mineIds} />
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
                      <button onClick={() => startEdit(r)} className="inline-flex items-center gap-1 px-2 py-2 text-xs text-blue-600" style={rowButtonStyle}>
                        <Pencil className="w-3 h-3" />編集
                      </button>
                    )}
                    {(viewerCanManage || (mine && !closed)) && (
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
      </div>

      {onExit && (
        <div className="text-center pb-6">
          <button onClick={onExit} className="text-sm text-gray-500" style={rowButtonStyle}>アプリを開く</button>
        </div>
      )}
    </div>
  );
}
