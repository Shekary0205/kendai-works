import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Calendar, Loader2, CheckCircle, LogIn, Users } from 'lucide-react';
import { projectId, publicAnonKey } from '../utils/supabase/info';
import { createClient } from '../utils/supabase/client';
import { ConfirmDialog } from './ConfirmDialog';
import { kwToast } from '../utils/kwToast';
import {
  ScheduleResultsMatrix, ScheduleResponseForm, ScheduleComments, ScheduleSheet, ResponseDetail, CandidateBreakdown,
  responseActionIcons, Candidate, PollResponse, Mark,
  loadMyEditTokens, saveMyEditToken, removeMyEditToken, sortCandidates, candidateOneLine, formatDeadline,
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
  deadline?: string | null;
  isOpen?: boolean;
  createdByName?: string;
  organizationName?: string;
}

const base = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;
// ログインしてから回答し直すときに、ログイン後にこのページへ戻るための目印 (Dashboard が読む)
export const SCHEDULE_RETURN_KEY = 'kw_schedule_return_token';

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

// 'self' = 自分の回答（あれば編集）/ 'new' = 名前を入れて新しく / それ以外 = 編集中の回答ID
type FormMode = 'self' | 'new' | string;

export function ScheduleResponse({ token, onExit }: ScheduleResponseProps) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const [poll, setPoll] = useState<PublicPoll | null>(null);
  const [responses, setResponses] = useState<PollResponse[]>([]);
  const [viewerCanManage, setViewerCanManage] = useState(false);
  const [viewer, setViewer] = useState<{ name: string; isMember: boolean } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // 自分の回答の編集トークン（端末ローカル）
  const [myTokens, setMyTokens] = useState<Record<string, string>>(() => loadMyEditTokens(token));
  const [mode, setMode] = useState<FormMode>('self');
  const [justSubmitted, setJustSubmitted] = useState(false);
  const [viewResp, setViewResp] = useState<PollResponse | null>(null);
  const [viewCand, setViewCand] = useState<Candidate | null>(null);
  const [toDelete, setToDelete] = useState<PollResponse | null>(null);
  const formRef = useRef<HTMLDivElement>(null);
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
        setViewer(r.viewer || null);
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
  const mineIds = new Set<string>(responses.filter(isMine).map(r => r.id));
  const linkedMine = responses.find(r => r.isMine) || null;
  // ログインしていない人が以前この端末で答えた回答（名前で答えた分）
  const tokenMine = responses.filter(r => !r.isMine && myTokens[r.id]);

  // フォームで編集中の回答（無ければ新規）
  const editing: PollResponse | null =
    mode === 'self' ? (viewer ? linkedMine : (tokenMine[0] || null))
    : mode === 'new' ? null
    : (responses.find(r => r.id === mode && isMine(r)) || null);
  // ログイン中で自分の回答を入れるときは、名前を固定する
  const asSelf = !!viewer && (mode === 'self' || (!!editing && !!editing.isMine));
  const lockedName = asSelf ? viewer!.name : null;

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
          asSelf,
        }),
      });
      const r = await res.json();
      if (res.ok && r.success) {
        if (r.responseId && r.editToken) setMyTokens(prev => saveMyEditToken(token, prev, r.responseId, r.editToken));
        setMode(r.responseId || 'self');
        setJustSubmitted(true);
        kwToast(editing ? '回答を更新しました' : '回答しました');
        await load();
      } else {
        kwToast(r.error || '送信に失敗しました', 'error');
      }
    } catch (e) {
      console.error('[ScheduleResponse] submit error', e);
      kwToast('送信に失敗しました', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const startEdit = (r: PollResponse) => {
    if (!isMine(r)) return;
    setMode(r.id);
    setJustSubmitted(false);
    setTimeout(() => formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 280);
  };

  const doDelete = async (r: PollResponse) => {
    try {
      const et = myTokens[r.id];
      // 編集トークンは URL に載せずヘッダーで送る (URL はアクセスログに残るため)
      const headers: Record<string, string> = { ...(await buildAuthHeader()), ...(et ? { 'X-Edit-Token': et } : {}) };
      const res = await fetch(`${base}/schedule-polls/by-token/${token}/responses/${r.id}`, { method: 'DELETE', headers });
      const rr = await res.json();
      if (res.ok && rr.success) {
        setMyTokens(prev => removeMyEditToken(token, prev, r.id));
        if (mode === r.id) setMode('self');
        setJustSubmitted(false);
        kwToast('回答を削除しました');
        await load();
      } else {
        kwToast(rr.error || '削除に失敗しました', 'error');
      }
    } catch (e) {
      console.error('[ScheduleResponse] delete error', e);
      kwToast('削除に失敗しました', 'error');
    }
  };

  const goLogin = () => {
    try { sessionStorage.setItem(SCHEDULE_RETURN_KEY, token); } catch {}
    window.location.href = '/';
  };

  // Dashboard の外で全画面表示されるので、自分で画面全体を持つ
  const wrap = (children: React.ReactNode) => (
    <div className="kw" style={{ minHeight: '100dvh', overflow: 'visible', paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}>
      <header className="kw-top is-sub" style={{ maxWidth: 1000, width: '100%', margin: '0 auto' }}>
        <span className="kw-top-space" />
        <h1>日程調整</h1>
        <span className="kw-top-space" />
      </header>
      <main className="kw-body kw-enter" style={{ gap: 16, maxWidth: 1000, width: '100%', margin: '0 auto' }}>{children}</main>
    </div>
  );

  if (loading) {
    return wrap(
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '60vh', color: 'var(--kw-p)' }}>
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

  const open = poll.isOpen !== false && poll.status === 'active' && !(poll.deadline && new Date(poll.deadline).getTime() <= Date.now());
  const candidates = sortCandidates(poll.candidates);

  const respActions = (r: PollResponse) => {
    const mine = isMine(r);
    const close = (fn: () => void) => () => { setViewResp(null); setTimeout(fn, 260); };
    const out: { label: string; icon?: React.ReactNode; danger?: boolean; onClick: () => void }[] = [];
    if (mine && open) out.push({ label: '編集する', icon: responseActionIcons.edit, onClick: close(() => startEdit(r)) });
    if ((mine && open) || viewerCanManage) out.push({ label: '回答を削除', icon: responseActionIcons.delete, danger: true, onClick: close(() => setToDelete(r)) });
    return out;
  };

  const formCard = open && (
    <div ref={formRef} className="kw-card" style={{ scrollMarginTop: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <h2 style={{ fontSize: 17, fontWeight: 700 }}>
          {editing ? (asSelf ? 'あなたの回答を編集' : `${editing.name} さんの回答を編集`) : '参加できるかを入力'}
        </h2>
        {justSubmitted && (
          <span className="kw-pill is-ok" style={{ gap: 4 }}><CheckCircle style={{ width: 14, height: 14 }} />送信しました</span>
        )}
      </div>
      {!viewer && (
        <div className="kw-note is-info" style={{ flexWrap: 'wrap' }}>
          <span style={{ flex: 1, minWidth: 200 }}>{poll.organizationName || '団体'}のメンバーの方は、ログインしてから回答すると自分の回答として記録されます。</span>
          <button type="button" className="kw-btn is-tonal is-sm" onClick={goLogin}><LogIn />ログイン</button>
        </div>
      )}
      <ScheduleResponseForm
        key={`${editing?.id || 'new'}-${asSelf ? 'self' : 'name'}`}
        candidates={candidates}
        initial={editing ? { name: editing.name, comment: editing.comment, marks: editing.marks } : null}
        lockedName={lockedName}
        submitting={submitting}
        submitLabel={editing ? '回答を更新' : '回答を送信'}
        onSubmit={submit}
        footer={
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 4 }}>
            {(asSelf || editing) && (
              <button onClick={() => { setMode('new'); setJustSubmitted(false); }} className="kw-btn is-text is-sub is-sm">
                <Users />{viewer ? '自分ではなく、別の人の分を入力する' : '別の人として新しく回答する'}
              </button>
            )}
            {mode === 'new' && (viewer || tokenMine.length > 0) && (
              <button onClick={() => { setMode('self'); setJustSubmitted(false); }} className="kw-btn is-text is-sub is-sm">
                {viewer ? '自分の回答に戻る' : `自分の回答（${tokenMine[0].name}）を編集する`}
              </button>
            )}
          </div>
        }
      />
    </div>
  );

  return wrap(
    <>
      {/* 題・説明・回答人数と状態 */}
      <div style={{ padding: '0 4px', display: 'flex', flexDirection: 'column', gap: 8 }}>
        {poll.organizationName && <span className="kw-sub">{poll.organizationName}{poll.createdByName ? `・${poll.createdByName}` : ''}</span>}
        <h2 className="kw-title" style={{ fontSize: 22, wordBreak: 'break-word' }}>{poll.title}</h2>
        {poll.description && <p style={{ whiteSpace: 'pre-wrap', fontSize: 15, color: 'var(--kw-sub)', overflowWrap: 'anywhere' }}>{poll.description}</p>}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span className={`kw-pill ${open ? 'is-ok' : ''}`}>{open ? '受付中' : '締め切り'}</span>
          {poll.deadline && <span className="kw-sub" style={{ fontSize: 14 }}>締切 {formatDeadline(poll.deadline)}</span>}
          <span className="kw-sub kw-num" style={{ fontSize: 14 }}>{responses.length}人が回答</span>
        </div>
      </div>

      {formCard}

      {reloadError && (
        <div className="kw-note" style={{ background: 'var(--kw-ng-soft)', color: 'var(--kw-ng)', justifyContent: 'space-between' }}>
          <span>{reloadError}</span>
          <button onClick={() => load()} className="kw-btn is-text" style={{ color: 'var(--kw-ng)', flex: 'none' }}>再読み込み</button>
        </div>
      )}
      <section className="kw-sec">
        <div className="kw-sec-h"><h2>みんなの回答</h2></div>
        <div className="kw-card" style={{ padding: '12px 16px' }}>
          <ScheduleResultsMatrix candidates={candidates} responses={responses} mineIds={mineIds} onSelectResponse={setViewResp} onSelectCandidate={setViewCand} />
        </div>
      </section>

      <ScheduleComments responses={responses} mineIds={mineIds} onSelect={setViewResp} />

      {onExit && (
        <button onClick={onExit} className="kw-btn is-white is-block">KENDAI WORKS を開く</button>
      )}

      <ScheduleSheet open={!!viewResp} onClose={() => setViewResp(null)} title={viewResp ? `${viewResp.name} さんの回答` : ''}>
        {viewResp && <ResponseDetail response={{ ...viewResp, isMine: isMine(viewResp) }} candidates={candidates} actions={respActions(viewResp)} />}
      </ScheduleSheet>
      <ScheduleSheet open={!!viewCand} onClose={() => setViewCand(null)} title={viewCand ? candidateOneLine(viewCand) : ''}>
        {viewCand && <CandidateBreakdown candidate={viewCand} responses={responses} />}
      </ScheduleSheet>
      <ConfirmDialog
        isOpen={!!toDelete}
        title="回答を削除しますか"
        message={toDelete ? (isMine(toDelete) ? 'あなたの回答を削除します。' : `${toDelete.name} さんの回答を削除します。`) : ''}
        confirmText="削除する"
        danger
        onCancel={() => setToDelete(null)}
        onConfirm={() => { const r = toDelete; setToDelete(null); if (r) doDelete(r); }}
      />
    </>
  );
}
