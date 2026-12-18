import React, { useCallback, useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, CalendarDays, Check, ChevronRight, ListChecks, Loader2, MessageSquare, Pencil, Plus, Send, StickyNote, Trash2, Type, X } from 'lucide-react';
import { kwToast } from '../utils/kwToast';
import { ConfirmDialog } from './ConfirmDialog';
import {
  NOTE_FIELD_TYPE_LABEL, NoteApiError, checkNoteAnswers, checkNoteInput, formatNoteAnswer, formatNoteTime, newNoteField,
  type NoteAnswers, type NoteApi, type NoteDetail, type NoteField, type NoteFieldType, type NoteInput, type NoteListItem,
} from '../utils/lineNotes';

/**
 * LINEグループのノートの画面部品。アプリ (メニューの「LINE連携」) と LIFF (LINE のトーク画面の上) で共用する。
 *  - NoteListView : ノートの一覧 (グループ名つき)
 *  - NoteEditor   : 作成・編集 (タイトル・本文・回答欄 = 日程 / テキスト / 選択)
 *  - NoteView     : 中身・回答・回答の一覧と集計・コメント
 */

const FIELD_ICON: Record<NoteFieldType, React.ReactNode> = {
  date: <CalendarDays style={{ width: 16, height: 16 }} />,
  text: <Type style={{ width: 16, height: 16 }} />,
  choice: <ListChecks style={{ width: 16, height: 16 }} />,
};

const errText = (e: unknown, fallback: string) => (e instanceof NoteApiError || e instanceof Error ? e.message : fallback) || fallback;

// ---------------------------------------------------------------- 一覧
export function NoteListView({ notes, onOpen, showGroup = true, empty }: {
  notes: NoteListItem[];
  onOpen: (id: string) => void;
  showGroup?: boolean;
  empty?: React.ReactNode;
}) {
  if (notes.length === 0) {
    return (
      <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', padding: '28px 20px', gap: 10 }}>
        <span className="kw-ic" style={{ width: 52, height: 52 }}><StickyNote style={{ width: 24, height: 24 }} /></span>
        {empty ?? <p className="kw-sub">まだノートはありません。</p>}
      </div>
    );
  }
  return (
    <div className="kw-group">
      {notes.map((n) => (
        <button key={n.id} type="button" className="kw-row" style={{ width: '100%', textAlign: 'left', alignItems: 'flex-start' }} onClick={() => onOpen(n.id)}>
          <span className="kw-row-main" style={{ gap: 3 }}>
            <b style={{ overflowWrap: 'anywhere' }}>{n.title}</b>
            {showGroup && <span className="kw-ellip" style={{ color: 'var(--kw-p)', fontWeight: 600, fontSize: 13 }}>{n.groupName}</span>}
            <span className="kw-sub" style={{ fontSize: 13, display: 'flex', flexWrap: 'wrap', gap: '2px 10px' }}>
              <span>{n.authorName}</span>
              <span className="kw-num">{formatNoteTime(n.createdAt)}</span>
              {n.hasForm && <span>回答 {n.responseCount}人{n.answered ? '(回答済み)' : ''}</span>}
              {n.commentCount > 0 && <span>コメント {n.commentCount}</span>}
            </span>
          </span>
          <ChevronRight className="kw-chev" style={{ alignSelf: 'center' }} />
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- 作成・編集
export function NoteEditor({ initial, groups, fixedGroupName, onSubmit, onCancel, submitLabel, announceToggle }: {
  initial?: NoteInput;
  /** アプリで作るとき: 投稿するグループを選ぶ */
  groups?: Array<{ id: string; name: string }>;
  /** LIFF で作るとき・編集のとき: 投稿先のグループ名 (変えられない) */
  fixedGroupName?: string;
  onSubmit: (input: NoteInput, ctx: { groupId: string; announce: boolean }) => Promise<void>;
  onCancel?: () => void;
  submitLabel: string;
  /** 「グループに知らせる」のスイッチを出す (アプリで作るとき) */
  announceToggle?: boolean;
}) {
  const [title, setTitle] = useState(initial?.title || '');
  const [body, setBody] = useState(initial?.body || '');
  const [fields, setFields] = useState<NoteField[]>(initial?.fields || []);
  const [responsesPublic, setResponsesPublic] = useState(initial?.responsesPublic ?? true);
  const [groupId, setGroupId] = useState(groups?.[0]?.id || '');
  const [announce, setAnnounce] = useState(true);
  const [saving, setSaving] = useState(false);

  const patch = (id: string, f: (x: NoteField) => NoteField) => setFields((prev) => prev.map((x) => (x.id === id ? f(x) : x)));
  const move = (i: number, d: number) => setFields((prev) => {
    const j = i + d;
    if (j < 0 || j >= prev.length) return prev;
    const next = [...prev];
    [next[i], next[j]] = [next[j], next[i]];
    return next;
  });

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const input: NoteInput = {
      title: title.trim(), body: body.trim(), responsesPublic,
      fields: fields.map((f) => ({ ...f, label: f.label.trim(), ...(f.type === 'choice' ? { options: (f.options || []).map((o) => o.trim()).filter(Boolean) } : {}) })),
    };
    const problem = checkNoteInput(input);
    if (problem) { kwToast(problem, 'error'); return; }
    if (groups && !groupId) { kwToast('投稿するLINEグループを選んでください', 'error'); return; }
    setSaving(true);
    try {
      await onSubmit(input, { groupId, announce });
    } catch (err) {
      kwToast(errText(err, 'ノートを保存できませんでした'), 'error', 5000);
    } finally {
      setSaving(false);
    }
  };

  const iconBtn = (label: string, icon: React.ReactNode, onClick: () => void, disabled = false, danger = false) => (
    <button type="button" className="kw-icon-btn is-bare" aria-label={label} title={label} disabled={disabled} onClick={onClick}
      style={{ width: 36, height: 36, opacity: disabled ? 0.35 : 1, color: danger ? 'var(--kw-ng)' : undefined }}>{icon}</button>
  );

  return (
    <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div className="kw-card" style={{ gap: 14 }}>
        {groups ? (
          <div className="kw-field">
            <label htmlFor="note-group">投稿するLINEグループ</label>
            <select id="note-group" className="kw-input" value={groupId} onChange={(e) => setGroupId(e.target.value)}>
              {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
            </select>
          </div>
        ) : fixedGroupName ? (
          <span className="kw-sub" style={{ fontSize: 13 }}>投稿先: <b style={{ color: 'var(--kw-text)' }}>{fixedGroupName}</b></span>
        ) : null}
        <div className="kw-field">
          <label htmlFor="note-title">タイトル</label>
          <input id="note-title" className="kw-input" value={title} maxLength={100} onChange={(e) => setTitle(e.target.value)} placeholder="例: 12月の飲み会について" required />
        </div>
        <div className="kw-field">
          <label htmlFor="note-body">本文 <span style={{ fontWeight: 400 }}>任意</span></label>
          <textarea id="note-body" className="kw-input is-area" value={body} maxLength={5000} rows={6} onChange={(e) => setBody(e.target.value)} placeholder="伝えたいことを書きます" />
        </div>
      </div>

      {/* 回答の欄 (簡単なフォーム) */}
      <div className="kw-sec" style={{ gap: 10 }}>
        <div className="kw-sec-h"><h2>回答の欄</h2></div>
        {fields.length === 0 && <p className="kw-sub" style={{ fontSize: 13, padding: '0 4px' }}>日程・テキスト・選択の欄を足すと、メンバーがこのノートに回答できます。足さなければ、読むだけのノートになります。</p>}
        {fields.map((f, i) => (
          <div key={f.id} className="kw-card kw-swap" style={{ gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <span className="kw-pill is-info" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>{FIELD_ICON[f.type]}{NOTE_FIELD_TYPE_LABEL[f.type]}</span>
              <span style={{ flex: 1 }} />
              {iconBtn('上へ', <ArrowUp />, () => move(i, -1), i === 0)}
              {iconBtn('下へ', <ArrowDown />, () => move(i, 1), i === fields.length - 1)}
              {iconBtn('この欄を削除', <Trash2 />, () => setFields((prev) => prev.filter((x) => x.id !== f.id)), false, true)}
            </div>
            <input className="kw-input" value={f.label} maxLength={100} aria-label="欄の名前"
              placeholder={f.type === 'date' ? '例: 参加できる日' : f.type === 'text' ? '例: ひとこと' : '例: 参加しますか？'}
              onChange={(e) => patch(f.id, (x) => ({ ...x, label: e.target.value }))} />
            {f.type === 'choice' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {(f.options || []).map((o, oi) => (
                  <div key={oi} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span className={f.multiple ? 'kw-check' : 'kw-radio'} />
                    <input className="kw-input" style={{ flex: 1, minWidth: 0, height: 46 }} value={o} maxLength={50} placeholder={`項目 ${oi + 1}`}
                      onChange={(e) => patch(f.id, (x) => ({ ...x, options: (x.options || []).map((v, k) => (k === oi ? e.target.value : v)) }))} />
                    {(f.options || []).length > 2 && (
                      <button type="button" className="kw-icon-btn is-bare" aria-label="項目を削除" onClick={() => patch(f.id, (x) => ({ ...x, options: (x.options || []).filter((_, k) => k !== oi) }))}><X /></button>
                    )}
                  </div>
                ))}
                {(f.options || []).length < 20 && (
                  <button type="button" className="kw-btn is-text is-sm" style={{ alignSelf: 'flex-start' }} onClick={() => patch(f.id, (x) => ({ ...x, options: [...(x.options || []), ''] }))}>
                    <Plus />項目を追加
                  </button>
                )}
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                  <span style={{ fontSize: 14 }}>いくつでも選べる</span>
                  <button type="button" role="switch" aria-checked={!!f.multiple} aria-label="いくつでも選べる" className={`kw-switch${f.multiple ? ' is-on' : ''}`}
                    onClick={() => patch(f.id, (x) => ({ ...x, multiple: !x.multiple }))} />
                </div>
              </div>
            )}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, borderTop: '1px solid var(--kw-line)', paddingTop: 10 }}>
              <span style={{ fontWeight: 600, fontSize: 14 }}>必ず答えてもらう</span>
              <button type="button" role="switch" aria-checked={f.required} aria-label="必ず答えてもらう" className={`kw-switch${f.required ? ' is-on' : ''}`}
                onClick={() => patch(f.id, (x) => ({ ...x, required: !x.required }))} />
            </div>
          </div>
        ))}
        {fields.length < 20 && (
          <div className="kw-chips">
            {(['date', 'text', 'choice'] as NoteFieldType[]).map((t) => (
              <button key={t} type="button" className="kw-chip" style={{ background: 'var(--kw-surface)', boxShadow: 'inset 0 0 0 1px var(--kw-line-strong)' }}
                onClick={() => setFields((prev) => [...prev, newNoteField(t)])}>
                <Plus style={{ width: 16, height: 16 }} />{NOTE_FIELD_TYPE_LABEL[t]}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="kw-form">
        {fields.length > 0 && (
          <div className="kw-form-row">
            <label style={{ width: 'auto', flex: 1 }}>回答をメンバー全員に見せる</label>
            <button type="button" role="switch" className={`kw-switch${responsesPublic ? ' is-on' : ''}`} aria-label="回答をメンバー全員に見せる" aria-checked={responsesPublic} onClick={() => setResponsesPublic(!responsesPublic)} />
          </div>
        )}
        {announceToggle && (
          <div className="kw-form-row">
            <label style={{ width: 'auto', flex: 1 }}>LINEグループに知らせる</label>
            <button type="button" role="switch" className={`kw-switch${announce ? ' is-on' : ''}`} aria-label="LINEグループに知らせる" aria-checked={announce} onClick={() => setAnnounce(!announce)} />
          </div>
        )}
      </div>
      {fields.length > 0 && !responsesPublic && <p className="kw-sub" style={{ fontSize: 13, padding: '0 4px' }}>ほかの人の回答は、作った人と管理者だけが見られます。</p>}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <button type="submit" className="kw-btn is-primary is-block" disabled={saving}>{saving ? '保存中...' : submitLabel}</button>
        {onCancel && <button type="button" className="kw-btn is-text" onClick={onCancel} disabled={saving}>やめる</button>}
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- 中身
export function NoteView({ api, noteId, onEdit, onDeleted, onLoaded }: {
  api: NoteApi;
  noteId: string;
  onEdit?: (note: NoteDetail) => void;
  onDeleted?: () => void;
  onLoaded?: (note: NoteDetail) => void;
}) {
  const [note, setNote] = useState<NoteDetail | null>(null);
  const [error, setError] = useState('');
  const [answers, setAnswers] = useState<NoteAnswers>({});
  const [editingAnswer, setEditingAnswer] = useState(false);
  const [sending, setSending] = useState(false);
  const [comment, setComment] = useState('');
  const [commenting, setCommenting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteComment, setDeleteComment] = useState<string | null>(null);

  const apply = useCallback((n: NoteDetail) => {
    setNote(n);
    setAnswers(n.myAnswers || {});
    onLoaded?.(n);
  }, [onLoaded]);

  useEffect(() => {
    let alive = true;
    setNote(null); setError('');
    api('get', { noteId })
      .then((r) => { if (alive) apply(r.note); })
      .catch((e) => { if (alive) setError(errText(e, 'ノートを読み込めませんでした')); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, noteId]);

  if (error) return <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', padding: 28 }}><p style={{ wordBreak: 'break-word' }}>{error}</p></div>;
  if (!note) return <div style={{ display: 'grid', placeItems: 'center', padding: 40, color: 'var(--kw-sub)' }}><Loader2 className="animate-spin" /></div>;

  const answered = !!note.myAnswers;
  const showForm = note.fields.length > 0 && (!answered || editingAnswer);
  const setAns = (id: string, v: string | string[]) => setAnswers((prev) => ({ ...prev, [id]: v }));

  const sendAnswer = async () => {
    const problem = checkNoteAnswers(note.fields, answers);
    if (problem) { kwToast(problem, 'error'); return; }
    setSending(true);
    try {
      const r = await api('respond', { noteId: note.id, answers });
      apply(r.note);
      setEditingAnswer(false);
      kwToast(answered ? '回答を直しました' : '回答しました');
    } catch (e) {
      kwToast(errText(e, '回答を送れませんでした'), 'error', 5000);
    } finally { setSending(false); }
  };

  const sendComment = async () => {
    const text = comment.trim();
    if (!text || commenting) return;
    setCommenting(true);
    try {
      const r = await api('comment', { noteId: note.id, body: text });
      apply(r.note);
      setComment('');
    } catch (e) {
      kwToast(errText(e, 'コメントを送れませんでした'), 'error', 5000);
    } finally { setCommenting(false); }
  };

  const optionRow = (multiple: boolean, checked: boolean, label: string, onClick: () => void) => (
    <button key={label} type="button" role={multiple ? 'checkbox' : 'radio'} aria-checked={checked} onClick={onClick} className="kw-press"
      style={{ background: 'var(--kw-soft)', display: 'flex', alignItems: 'center', gap: 12, minHeight: 50, padding: '8px 16px', borderRadius: 16, textAlign: 'left', width: '100%' }}>
      {multiple ? <span className={`kw-check${checked ? ' is-on' : ''}`}>{checked && <Check />}</span> : <span className={`kw-radio${checked ? ' is-on' : ''}`} />}
      <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-word' }}>{label}</span>
    </button>
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* 本文 */}
      <article className="kw-card" style={{ gap: 10 }}>
        <span style={{ color: 'var(--kw-p)', fontWeight: 600, fontSize: 13 }}>{note.groupName}</span>
        <h2 className="kw-title" style={{ fontSize: 20, overflowWrap: 'anywhere' }}>{note.title}</h2>
        <span className="kw-sub" style={{ fontSize: 13 }}>{note.authorName} ・ <span className="kw-num">{formatNoteTime(note.createdAt)}</span>{note.updatedAt !== note.createdAt && '(編集済み)'}</span>
        {note.body && <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', lineHeight: 1.7 }}>{note.body}</p>}
        {(note.canEdit || note.canDelete) && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', borderTop: '1px solid var(--kw-line)', paddingTop: 10 }}>
            {note.canEdit && onEdit && <button type="button" className="kw-btn is-tonal is-sm" onClick={() => onEdit(note)}><Pencil />編集</button>}
            {note.canDelete && <button type="button" className="kw-btn is-text is-sm" style={{ color: 'var(--kw-ng)' }} onClick={() => setConfirmDelete(true)}><Trash2 />削除</button>}
          </div>
        )}
      </article>

      {/* 回答 */}
      {note.fields.length > 0 && (
        <section className="kw-sec" style={{ gap: 10 }}>
          <div className="kw-sec-h"><h2>回答する</h2></div>
          {showForm ? (
            <>
              {note.fields.map((f) => (
                <div key={f.id} className="kw-card" style={{ gap: 10 }}>
                  <div style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>
                    {f.label}
                    {f.required && <span className="kw-req">必須</span>}
                    {f.type === 'choice' && f.multiple && <span className="kw-sub" style={{ fontWeight: 400, fontSize: 13, marginLeft: 6 }}>(いくつでも)</span>}
                  </div>
                  {f.type === 'date' && (
                    <input type="date" className="kw-input" value={(answers[f.id] as string) || ''} onChange={(e) => setAns(f.id, e.target.value)} aria-label={f.label} />
                  )}
                  {f.type === 'text' && (
                    <textarea className="kw-input is-area" rows={3} maxLength={1000} value={(answers[f.id] as string) || ''} onChange={(e) => setAns(f.id, e.target.value)} placeholder="回答を入力" aria-label={f.label} />
                  )}
                  {f.type === 'choice' && (
                    <div role={f.multiple ? 'group' : 'radiogroup'} aria-label={f.label} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      {(f.options || []).map((o) => {
                        const cur = Array.isArray(answers[f.id]) ? (answers[f.id] as string[]) : [];
                        const on = cur.includes(o);
                        return optionRow(!!f.multiple, on, o, () => {
                          if (f.multiple) setAns(f.id, on ? cur.filter((x) => x !== o) : [...cur, o]);
                          else setAns(f.id, on ? [] : [o]);
                        });
                      })}
                    </div>
                  )}
                </div>
              ))}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <button type="button" className="kw-btn is-primary is-block" disabled={sending} onClick={sendAnswer}>{sending ? '送信中...' : answered ? '回答を直す' : '回答する'}</button>
                {editingAnswer && <button type="button" className="kw-btn is-text" onClick={() => { setAnswers(note.myAnswers || {}); setEditingAnswer(false); }}>やめる</button>}
              </div>
            </>
          ) : (
            <div className="kw-card" style={{ gap: 8 }}>
              <b style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--kw-ok)' }}><Check style={{ width: 18, height: 18 }} />回答済み</b>
              {note.fields.map((f) => {
                const v = formatNoteAnswer(f, note.myAnswers?.[f.id]);
                return v ? <div key={f.id} style={{ fontSize: 14 }}><span className="kw-sub">{f.label}: </span><span style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{v}</span></div> : null;
              })}
              <button type="button" className="kw-btn is-tonal is-sm" style={{ alignSelf: 'flex-start' }} onClick={() => setEditingAnswer(true)}><Pencil />回答を直す</button>
            </div>
          )}
        </section>
      )}

      {/* みんなの回答 */}
      {note.fields.length > 0 && (
        <section className="kw-sec" style={{ gap: 10 }}>
          <div className="kw-sec-h"><h2>みんなの回答 <span className="kw-sub kw-num" style={{ fontSize: 14, fontWeight: 500 }}>{note.responseCount}人</span></h2></div>
          {!note.canSeeAllResponses ? (
            <p className="kw-sub" style={{ fontSize: 13, padding: '0 4px' }}>ほかの人の回答は、作った人と管理者だけが見られます。</p>
          ) : (
            <>
              {note.fields.filter((f) => f.type === 'choice').map((f) => {
                const counts = note.counts?.[f.id] || {};
                const max = Math.max(1, ...Object.values(counts));
                return (
                  <div key={f.id} className="kw-card" style={{ gap: 8 }}>
                    <b style={{ fontSize: 14, overflowWrap: 'anywhere' }}>{f.label}</b>
                    {(f.options || []).map((o) => (
                      <div key={o} style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 4, alignItems: 'center' }}>
                        <span style={{ fontSize: 14, overflowWrap: 'anywhere' }}>{o}</span>
                        <span className="kw-num" style={{ fontWeight: 700, fontSize: 14 }}>{counts[o] || 0}人</span>
                        <span style={{ gridColumn: '1 / -1', height: 6, borderRadius: 3, background: 'var(--kw-soft)', overflow: 'hidden' }}>
                          <span style={{ display: 'block', height: '100%', width: `${((counts[o] || 0) / max) * 100}%`, background: 'var(--kw-p)', borderRadius: 3 }} />
                        </span>
                      </div>
                    ))}
                  </div>
                );
              })}
              {note.responses.length > 0 && (
                <div className="kw-group">
                  {note.responses.map((r) => (
                    <div key={r.userId} className="kw-row" style={{ alignItems: 'flex-start' }}>
                      <span className="kw-row-main" style={{ gap: 4 }}>
                        <b>{r.name}{r.mine && <span className="kw-sub" style={{ fontWeight: 400, fontSize: 13 }}>(自分)</span>}</b>
                        {note.fields.map((f) => {
                          const v = formatNoteAnswer(f, r.answers[f.id]);
                          return v ? <span key={f.id} style={{ fontSize: 14, color: 'var(--kw-text)' }}><span className="kw-sub">{f.label}: </span><span style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{v}</span></span> : null;
                        })}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </section>
      )}

      {/* コメント */}
      <section className="kw-sec" style={{ gap: 10 }}>
        <div className="kw-sec-h"><h2 style={{ display: 'flex', alignItems: 'center', gap: 6 }}><MessageSquare style={{ width: 18, height: 18 }} />コメント <span className="kw-sub kw-num" style={{ fontSize: 14, fontWeight: 500 }}>{note.comments.length}</span></h2></div>
        {note.comments.length > 0 && (
          <div className="kw-group">
            {note.comments.map((cm) => (
              <div key={cm.id} className="kw-row" style={{ alignItems: 'flex-start' }}>
                <span className="kw-row-main" style={{ gap: 3 }}>
                  <span style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
                    <b style={{ fontSize: 14 }}>{cm.name}</b>
                    <span className="kw-sub kw-num" style={{ fontSize: 12 }}>{formatNoteTime(cm.createdAt)}</span>
                  </span>
                  <span style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 15, color: 'var(--kw-text)' }}>{cm.body}</span>
                </span>
                {cm.canDelete && <button type="button" className="kw-icon-btn is-bare" aria-label="コメントを削除" onClick={() => setDeleteComment(cm.id)}><Trash2 style={{ width: 18, height: 18 }} /></button>}
              </div>
            ))}
          </div>
        )}
        <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end' }}>
          <textarea className="kw-input is-area" rows={2} maxLength={1000} value={comment} onChange={(e) => setComment(e.target.value)} placeholder="コメントを書く" aria-label="コメント" style={{ flex: 1, minWidth: 0 }} />
          <button type="button" className="kw-btn is-primary" disabled={!comment.trim() || commenting} onClick={sendComment} aria-label="コメントを送る"><Send />送る</button>
        </div>
      </section>

      <ConfirmDialog
        isOpen={confirmDelete}
        title="ノートを削除しますか？"
        message="回答とコメントも消え、元に戻せません。"
        confirmText="削除"
        danger
        onConfirm={async () => {
          setConfirmDelete(false);
          try { await api('delete', { noteId: note.id }); kwToast('ノートを削除しました'); onDeleted?.(); }
          catch (e) { kwToast(errText(e, 'ノートを削除できませんでした'), 'error', 5000); }
        }}
        onCancel={() => setConfirmDelete(false)}
      />
      <ConfirmDialog
        isOpen={!!deleteComment}
        title="コメントを削除しますか？"
        message="削除すると元に戻せません。"
        confirmText="削除"
        danger
        onConfirm={async () => {
          const id = deleteComment;
          setDeleteComment(null);
          try { const r = await api('uncomment', { noteId: note.id, commentId: id }); apply(r.note); }
          catch (e) { kwToast(errText(e, 'コメントを削除できませんでした'), 'error', 5000); }
        }}
        onCancel={() => setDeleteComment(null)}
      />
    </div>
  );
}

