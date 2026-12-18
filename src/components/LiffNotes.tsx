import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronLeft, Plus, UserCheck } from 'lucide-react';
import { NoteEditor, NoteListView, NoteView } from './LineNoteParts';
import { kwToast } from '../utils/kwToast';
import { NoteApiError, buildNoteAnnounceMessage, liffNoteApi, type NoteDetail, type NoteListItem } from '../utils/lineNotes';

/**
 * LINE のトーク画面の上に開くノート (LIFF)。予定の登録フォームと同じ LIFF アプリで、URL の a= で切り替える。
 *  - ?a=notes&g=グループID    : そのグループのノート一覧
 *  - ?a=note-new&g=グループID : ノートを作る (作ったら、本人のトークとしてグループに知らせを送る)
 *  - ?a=note&n=ノートID       : ノートを開く (グループの知らせのボタン)
 */

export type LiffForNotes = {
  getIDToken: () => string | null;
  isInClient: () => boolean;
  getContext?: () => { type?: string } | null;
  sendMessages?: (messages: unknown[]) => Promise<void>;
};

type View = { kind: 'list' } | { kind: 'new' } | { kind: 'note'; id: string } | { kind: 'edit'; note: NoteDetail };

export function LiffNotes({ liff, liffId, start, onClose, onOpenApp }: {
  liff: LiffForNotes;
  liffId: string;
  start: { a: string; g: string; n: string };
  onClose: () => void;
  onOpenApp: () => void;
}) {
  const api = useMemo(() => liffNoteApi(() => liff.getIDToken()), [liff]);
  const [groupId, setGroupId] = useState(start.g);
  const [groupName, setGroupName] = useState('');
  const [notes, setNotes] = useState<NoteListItem[] | null>(null);
  const [view, setView] = useState<View>(() => (start.a === 'note' && start.n ? { kind: 'note', id: start.n } : start.a === 'note-new' ? { kind: 'new' } : { kind: 'list' }));
  const [problem, setProblem] = useState<'' | 'notLinked' | string>('');

  const handleError = useCallback((e: unknown) => {
    if (e instanceof NoteApiError && e.code === 'not_linked') { setProblem('notLinked'); return; }
    setProblem(e instanceof Error ? e.message : '読み込めませんでした');
  }, []);

  const loadList = useCallback(async (g: string) => {
    if (!g) return;
    try {
      const r = await api('list', { groupId: g });
      setGroupName(r.group?.name || '');
      setNotes(r.notes || []);
    } catch (e) { handleError(e); }
  }, [api, handleError]);

  useEffect(() => {
    document.title = 'ノート | KENDAI WORKS';
    if (start.g) loadList(start.g);
    else if (start.a !== 'note') setProblem('グループのトークで「@KENDAI WORKS ノート」と送って、出てきたボタンから開いてください。');
  }, [start, loadList]);

  // グループに「ノートを投稿しました」を知らせる。まず本人のトークとして送り (送信数に数えない)、
  // 送れなかったとき (LINE の外で開いた・権限がない など) は公式アカウントから送る
  const announce = async (noteId: string, title: string, hasForm: boolean) => {
    const url = `https://liff.line.me/${liffId}?a=note&n=${noteId}`;
    try {
      const ctx = liff.getContext?.();
      if (liff.isInClient() && ctx?.type === 'group' && liff.sendMessages) {
        await liff.sendMessages([buildNoteAnnounceMessage('', title, hasForm, url)]);
        return;
      }
    } catch (e) {
      console.warn('LIFF sendMessages failed, falling back to push:', e);
    }
    try { await api('announce', { noteId }); } catch { /* 知らせが届かなくても、ノートは一覧から見られる */ }
  };

  const head = (title: string, onBack?: () => void) => (
    <header className="kw-top is-sub" style={{ padding: '0 0 6px' }}>
      {onBack ? <button className="kw-icon-btn" aria-label="戻る" onClick={onBack}><ChevronLeft /></button> : <span className="kw-top-space" />}
      <h1>{title}</h1>
      <span className="kw-top-space" />
    </header>
  );

  const backToList = (g?: string) => {
    const gid = g || groupId;
    if (gid) { setGroupId(gid); setView({ kind: 'list' }); loadList(gid); } else onClose();
  };

  let content: React.ReactNode;
  if (problem === 'notLinked') {
    content = (
      <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', padding: 32 }}>
        <span className="kw-ic" style={{ width: 56, height: 56 }}><UserCheck style={{ width: 26, height: 26 }} /></span>
        <h2 className="kw-title" style={{ fontSize: 20 }}>登録が必要です</h2>
        <p style={{ wordBreak: 'break-word', textAlign: 'left' }}>ノートを見たり回答したりするには、次の2つを済ませてください。</p>
        <ol style={{ textAlign: 'left', margin: 0, paddingLeft: 22, listStyle: 'decimal', display: 'flex', flexDirection: 'column', gap: 6 }}>
          <li>KENDAI WORKS に登録して、団体に参加する</li>
          <li>アプリのメニューの「LINE連携」で、LINEと連携する</li>
        </ol>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, width: '100%' }}>
          <button type="button" className="kw-btn is-primary is-block" onClick={onOpenApp}>KENDAI WORKS を開く</button>
          <button type="button" className="kw-btn is-text" onClick={onClose}>閉じる</button>
        </div>
      </div>
    );
  } else if (problem) {
    content = (
      <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', padding: 32 }}>
        <p style={{ wordBreak: 'break-word' }}>{problem}</p>
        <button type="button" className="kw-btn is-tonal" onClick={onClose}>閉じる</button>
      </div>
    );
  } else if (view.kind === 'new') {
    content = (
      <>
        {head('ノートを作る', start.a === 'note-new' ? undefined : () => setView({ kind: 'list' }))}
        <NoteEditor
          fixedGroupName={groupName}
          submitLabel="投稿する"
          onCancel={start.a === 'note-new' ? onClose : () => setView({ kind: 'list' })}
          onSubmit={async (input) => {
            const r = await api('create', { groupId, ...input });
            await announce(r.noteId, input.title, input.fields.length > 0);
            kwToast('ノートを投稿しました');
            setView({ kind: 'note', id: r.noteId });
          }}
        />
      </>
    );
  } else if (view.kind === 'edit') {
    const n = view.note;
    content = (
      <>
        {head('ノートを編集', () => setView({ kind: 'note', id: n.id }))}
        <NoteEditor
          fixedGroupName={n.groupName}
          initial={{ title: n.title, body: n.body, fields: n.fields, responsesPublic: n.responsesPublic }}
          submitLabel="保存する"
          onCancel={() => setView({ kind: 'note', id: n.id })}
          onSubmit={async (input) => {
            await api('update', { noteId: n.id, ...input });
            kwToast('ノートを保存しました');
            setView({ kind: 'note', id: n.id });
          }}
        />
      </>
    );
  } else if (view.kind === 'note') {
    content = (
      <>
        {head('ノート', () => backToList())}
        <NoteView
          key={view.id}
          api={api}
          noteId={view.id}
          onLoaded={(n) => { if (!groupId) setGroupId(n.groupId); }}
          onEdit={(n) => setView({ kind: 'edit', note: n })}
          onDeleted={() => backToList()}
        />
      </>
    );
  } else {
    content = (
      <>
        {head('ノート')}
        {groupName && <p className="kw-sub kw-ellip" style={{ padding: '0 4px', marginTop: -8 }}>{groupName}</p>}
        <button type="button" className="kw-btn is-primary is-block" onClick={() => setView({ kind: 'new' })}><Plus />ノートを作る</button>
        {notes === null
          ? <div className="kw-sub" style={{ textAlign: 'center', padding: 24 }}>読み込み中...</div>
          : <NoteListView notes={notes} showGroup={false} onOpen={(id) => setView({ kind: 'note', id })} empty={<p className="kw-sub">このグループのノートはまだありません。</p>} />}
      </>
    );
  }

  return (
    <div className="kw" data-app-shell="liff" style={{ minHeight: '100dvh', overflow: 'visible', paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}>
      <main className="kw-body kw-enter" style={{ gap: 16, maxWidth: 560, width: '100%', margin: '0 auto', paddingTop: 12, paddingBottom: 32 }}>
        {content}
      </main>
    </div>
  );
}
