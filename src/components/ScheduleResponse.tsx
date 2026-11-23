import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Calendar, Loader2, CheckCircle } from 'lucide-react';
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

  // Dashboard の外で全画面表示されるので、自分で画面全体を持つ
  const wrap = (children: React.ReactNode) => (
    <div className="kw" style={{ minHeight: '100dvh', overflow: 'visible', paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}>
      <main className="kw-body kw-enter" style={{ gap: 16, maxWidth: 672, width: '100%', margin: '0 auto', paddingTop: 20 }}>{children}</main>
    </div>
  );

  if (loading) {
    return wrap(
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '70vh', color: 'var(--kw-p)' }}>
        <Loader2 className="animate-spin" style={{ width: 32, height: 32 }} />
      </div>
    );
  }

  if (error || !poll) {
    return wrap(
      <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', marginTop: 40, padding: 32 }}>
        <span className="kw-ic" style={{ width: 64, height: 64 }}><Calendar style={{ width: 30, height: 30 }} /></span>
        <p style={{ fontSize: 17, fontWeight: 700 }}>日程調整を開けませんでした</p>
        <p className="kw-sub">{error || '無効なリンクです'}</p>
        {onExit && <button onClick={onExit} className="kw-btn is-tonal">アプリを開く</button>}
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
    <>
      {/* 題・説明・回答人数と状態 */}
      <div style={{ padding: '0 4px', display: 'flex', flexDirection: 'column', gap: 6 }}>
        {poll.organizationName && <span className="kw-sub">{poll.organizationName}</span>}
        <h1 className="kw-title" style={{ fontSize: 22, wordBreak: 'break-word' }}>{poll.title}</h1>
        {poll.description && <p style={{ whiteSpace: 'pre-wrap', fontSize: 15, color: 'var(--kw-sub)' }}>{poll.description}</p>}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span className="kw-sub kw-num" style={{ fontSize: 14 }}>{responses.length}人が回答</span>
          <span className={`kw-pill ${closed ? '' : 'is-ok'}`}>{closed ? '締め切り済み' : '受付中'}</span>
        </div>
      </div>

      {/* この更新より前にこの端末から送信した回答への案内 */}
      {legacyResponse && !isMine(legacyResponse) && (
        <div className="kw-note">
          <span>この端末から送信した「{legacyResponse.name}」の回答は編集できません。{closed ? '' : '新しく回答するか、'}作成者に削除を依頼してください。</span>
        </div>
      )}

      {/* 回答フォーム（受付中のみ） */}
      {!closed && (
        <div className="kw-card">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <h2 style={{ fontSize: 17, fontWeight: 700 }}>{editing ? 'あなたの回答を編集' : '参加可否を入力'}</h2>
            {justSubmitted && (
              <span className="kw-pill is-ok" style={{ gap: 4 }}>
                <CheckCircle style={{ width: 14, height: 14 }} />送信しました
              </span>
            )}
          </div>
          <span className="kw-sub">○=参加可能 / △=未定 / ×=不可</span>
          <ScheduleResponseForm
            key={editing?.id || 'new'}
            candidates={poll.candidates}
            initial={editing ? { name: editing.name, comment: editing.comment, marks: editing.marks } : null}
            submitting={submitting}
            submitLabel={editing ? '回答を更新' : '回答を送信'}
            onSubmit={submit}
          />
          {editing && (
            <button onClick={startNew} className="kw-btn is-text is-sub" style={{ alignSelf: 'flex-start' }}>
              別の人として新しく回答する
            </button>
          )}
          {!editing && myResponses.length > 0 && (
            <button onClick={() => startEdit(myResponses[0])} className="kw-btn is-text is-sub" style={{ alignSelf: 'flex-start' }}>
              自分の回答（{myResponses[0].name}）を編集する
            </button>
          )}
        </div>
      )}

      {/* 集計結果 */}
      {reloadError && (
        <div className="kw-note" style={{ background: 'var(--kw-ng-soft)', color: 'var(--kw-ng)', justifyContent: 'space-between' }}>
          <span>{reloadError}</span>
          <button onClick={() => load()} className="kw-btn is-text" style={{ color: 'var(--kw-ng)', flex: 'none' }}>再読み込み</button>
        </div>
      )}
      <div className="kw-card" style={{ padding: '12px 16px' }}>
        <ScheduleResultsMatrix candidates={poll.candidates} responses={responses} mineIds={mineIds} />
      </div>

      {/* 一人ずつの回答 */}
      {responses.length > 0 && (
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
                      <button onClick={() => startEdit(r)} className="kw-btn is-text">編集</button>
                    )}
                    {(viewerCanManage || (mine && !closed)) && (
                      <button onClick={() => deleteResponse(r)} className="kw-btn is-text is-sub">削除</button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {onExit && (
        <button onClick={onExit} className="kw-btn is-white is-block">アプリを開く</button>
      )}
    </>
  );
}
