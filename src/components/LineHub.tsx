import React, { useCallback, useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, MessageCircle, Plus, StickyNote, Users } from 'lucide-react';
import { usePcLayout } from '../hooks/usePcLayout';
import { useBackButtonClose } from '../hooks/useBackButtonClose';
import { PcPageHead, pcWide } from './PcPageHead';
import { LineGroupSettings, LineLinkSettings } from './LineSettings';
import { NoteEditor, NoteListView, NoteView } from './LineNoteParts';
import { kwToast } from '../utils/kwToast';
import { appNoteApi, type NoteDetail, type NoteListItem } from '../utils/lineNotes';

/**
 * メニューの「LINE連携」。個人のLINE連携・LINEグループの結び付け・グループのノートをまとめた画面。
 * (以前は設定にあった「LINE連携」「LINEグループ」をここへ移した)
 */

export type LineHubPage = 'link' | 'groups' | 'notes';
type View =
  | { kind: 'top' } | { kind: 'link' } | { kind: 'groups' } | { kind: 'notes' }
  | { kind: 'note'; id: string } | { kind: 'new' } | { kind: 'edit'; note: NoteDetail };

const TITLES: Record<View['kind'], string> = {
  top: 'LINE連携', link: 'LINEと連携', groups: 'LINEグループ', notes: 'ノート', note: 'ノート', new: 'ノートを作る', edit: 'ノートを編集',
};

export function LineHub({ organizationId, onBack, initialPage }: {
  organizationId: string;
  onBack: () => void;
  /** 開いたときに出すページ (ホームの「LINE連携 未連携」から開くときは link) */
  initialPage?: LineHubPage | null;
}) {
  const isPc = usePcLayout();
  // 画面の重なり: top の上に一覧、その上に中身…と積む。戻るで1つずつ下ろす
  const [stack, setStack] = useState<View[]>(() => (initialPage ? [{ kind: 'top' }, { kind: initialPage }] : [{ kind: 'top' }]));
  const view = stack[stack.length - 1];
  const push = (v: View) => setStack((s) => [...s, v]);
  const pop = useCallback(() => setStack((s) => (s.length > 1 ? s.slice(0, -1) : s)), []);
  const replaceTop = (v: View) => setStack((s) => [...s.slice(0, -1), v]);

  const [notes, setNotes] = useState<NoteListItem[] | null>(null);
  const [groups, setGroups] = useState<Array<{ id: string; name: string }>>([]);
  const [loadError, setLoadError] = useState('');

  const loadNotes = useCallback(async () => {
    try {
      const r = await appNoteApi('list', { organizationId });
      setNotes(r.notes || []);
      setGroups(r.groups || []);
      setLoadError('');
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : 'ノートを読み込めませんでした');
    }
  }, [organizationId]);

  useEffect(() => { loadNotes(); }, [loadNotes]);
  // 一覧に戻ったら取り直す (回答数・コメント数を新しくする)
  useEffect(() => { if (view.kind === 'notes' || view.kind === 'top') loadNotes(); }, [view.kind, loadNotes]);

  const rootBase: React.CSSProperties = { overflow: 'visible', minHeight: '100%', maxWidth: 672, margin: '0 auto', background: 'transparent' };
  const body: React.CSSProperties = { gap: 16, maxWidth: isPc ? 760 : 672, width: '100%', margin: isPc ? 0 : '0 auto' };
  const goBack = stack.length > 1 ? () => window.history.back() : onBack;

  const ic = { width: 20, height: 20 };
  const navRow = (icon: React.ReactNode, label: string, sub: string, onClick: () => void, value?: React.ReactNode) => (
    <button type="button" className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={onClick}>
      <span style={{ display: 'grid', placeItems: 'center', width: 24, flex: 'none', color: 'var(--kw-sub)' }}>{icon}</span>
      <span className="kw-row-main"><b>{label}</b><span>{sub}</span></span>
      {value != null && <span className="kw-sub" style={{ fontSize: 14, flex: 'none' }}>{value}</span>}
      <ChevronRight className="kw-chev" />
    </button>
  );

  let content: React.ReactNode;
  switch (view.kind) {
    case 'link':
      content = <LineLinkSettings bodyStyle={body} />;
      break;
    case 'groups':
      content = <LineGroupSettings organizationId={organizationId} bodyStyle={body} />;
      break;
    case 'notes':
      content = (
        <main className="kw-body" style={body}>
          {groups.length > 0 && <button type="button" className="kw-btn is-primary is-block" onClick={() => push({ kind: 'new' })}><Plus />ノートを作る</button>}
          {loadError ? <div className="kw-note">{loadError}</div> : notes === null ? (
            <div className="kw-sub" style={{ textAlign: 'center', padding: 24 }}>読み込み中...</div>
          ) : (
            <NoteListView
              notes={notes}
              onOpen={(id) => push({ kind: 'note', id })}
              empty={(
                <p className="kw-sub" style={{ fontSize: 14 }}>
                  {groups.length > 0
                    ? 'まだノートはありません。LINEグループで「@KENDAI WORKS ノート」と送るか、上のボタンから作れます。'
                    : 'まだノートはありません。先に「LINEグループ」で団体のLINEグループを結び付けると、グループでノートを使えます。'}
                </p>
              )}
            />
          )}
        </main>
      );
      break;
    case 'note':
      content = (
        <main className="kw-body" style={body}>
          <NoteView
            key={view.id}
            api={appNoteApi}
            noteId={view.id}
            onEdit={(n) => push({ kind: 'edit', note: n })}
            onDeleted={() => window.history.back()}
          />
        </main>
      );
      break;
    case 'new':
      content = (
        <main className="kw-body" style={body}>
          <NoteEditor
            groups={groups}
            announceToggle
            submitLabel="投稿する"
            onCancel={() => window.history.back()}
            onSubmit={async (input, ctx) => {
              const r = await appNoteApi('create', { organizationId, groupId: ctx.groupId, announce: ctx.announce, ...input });
              kwToast(ctx.announce && !r.announced ? 'ノートを投稿しました(LINEグループへの知らせは送れませんでした)' : 'ノートを投稿しました', 'info', 4000);
              replaceTop({ kind: 'note', id: r.noteId });
            }}
          />
        </main>
      );
      break;
    case 'edit': {
      const n = view.note;
      content = (
        <main className="kw-body" style={body}>
          <NoteEditor
            fixedGroupName={n.groupName}
            initial={{ title: n.title, body: n.body, fields: n.fields, responsesPublic: n.responsesPublic }}
            submitLabel="保存する"
            onCancel={() => window.history.back()}
            onSubmit={async (input) => {
              await appNoteApi('update', { noteId: n.id, ...input });
              kwToast('ノートを保存しました');
              // 編集の下にある中身を新しくする
              setStack((s) => [...s.slice(0, -2), { kind: 'note', id: n.id }]);
            }}
          />
        </main>
      );
      break;
    }
    default:
      content = (
        <main className="kw-body" style={body}>
          <section className="kw-sec">
            <div className="kw-label">ノート</div>
            <div className="kw-group">
              {navRow(<StickyNote style={ic} />, 'ノート', 'LINEグループで作ったノートの一覧', () => push({ kind: 'notes' }), notes ? `${notes.length}件` : undefined)}
            </div>
            <p className="kw-sub" style={{ fontSize: 13, padding: '0 4px' }}>
              結び付けたLINEグループで「@KENDAI WORKS ノート」と送ると、トーク画面の上でノートを作ったり見たりできます。日程・テキスト・選択の回答欄を付けると、メンバーがそのまま回答できます。
            </p>
          </section>
          <section className="kw-sec">
            <div className="kw-label">連携</div>
            <div className="kw-group">
              {navRow(<MessageCircle style={ic} />, 'LINEと連携', '予定の確認・登録、リマインド、出席', () => push({ kind: 'link' }))}
              {navRow(<Users style={ic} />, 'LINEグループ', '団体のLINEグループを結び付ける', () => push({ kind: 'groups' }))}
            </div>
          </section>
        </main>
      );
  }

  const title = TITLES[view.kind];
  return (
    <div className="kw kw-enter" style={isPc ? { ...pcWide(rootBase), margin: 0 } : rootBase}>
      {isPc ? (
        <PcPageHead title={title} backLabel={stack.length > 1 ? TITLES[stack[stack.length - 2].kind] : undefined} onBack={stack.length > 1 ? goBack : undefined} />
      ) : (
        <header className="kw-top is-sub">
          <button className="kw-icon-btn" aria-label="戻る" onClick={goBack}><ChevronLeft /></button>
          <h1>{title}</h1>
          <span className="kw-top-space" />
        </header>
      )}
      {content}
      {/* 端末の戻る操作でも1つ下ろす (重ねた数だけ履歴に積む。いちばん下のときは画面ごと閉じる = Dashboard の履歴) */}
      {stack.slice(1).map((_, i) => <BackEntry key={i} onBack={pop} />)}
    </div>
  );
}

function BackEntry({ onBack }: { onBack: () => void }) {
  useBackButtonClose(true, onBack);
  return null;
}
