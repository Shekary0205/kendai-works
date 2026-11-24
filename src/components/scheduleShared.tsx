import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { MessageSquare, X, Pencil, Trash2, UserCheck, UserX, CalendarPlus } from 'lucide-react';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { kwToast } from '../utils/kwToast';

// 日程調整（調整さん風）の共有型・ユーティリティ・UI部品
// アプリ内 (ScheduleAdjustment) と公開リンクの回答ページ (ScheduleResponse) の両方で使う。

export type Mark = 'maru' | 'sankaku' | 'batsu';

export interface Candidate {
  id: string;
  label: string;    // 表示用（改行可）
  sortKey?: string; // 並び替え用（ISO日時など）
  date?: string;    // YYYY-MM-DD（047 以降の候補。古い候補は sortKey から読む）
  start?: string;   // HH:MM（任意）
  end?: string;     // HH:MM（任意）
}

export interface PollResponse {
  id: string;
  name: string;
  comment?: string;
  marks: Record<string, Mark>;
  createdAt?: string;
  updatedAt?: string;
  isMine?: boolean;    // サーバーがログインユーザー(user_id)一致で付与
  isMember?: boolean;  // 団体のメンバーに紐づいた回答か
  userId?: string | null; // 紐づいたメンバー（団体のメンバーが見ているときだけ）
}

export const MARKS: { key: Mark; symbol: string; label: string; color: string; bg: string }[] = [
  { key: 'maru', symbol: '○', label: '参加できる', color: 'var(--kw-ok)', bg: 'var(--kw-ok-soft)' },
  { key: 'sankaku', symbol: '△', label: '未定', color: 'var(--kw-wait)', bg: 'var(--kw-wait-soft)' },
  { key: 'batsu', symbol: '×', label: '参加できない', color: 'var(--kw-sub)', bg: 'var(--kw-fill)' },
];

export const markSymbol = (m?: Mark) =>
  m === 'maru' ? '○' : m === 'sankaku' ? '△' : m === 'batsu' ? '×' : '';
const markColor = (m?: Mark) => (m === 'maru' ? 'var(--kw-ok)' : m === 'sankaku' ? 'var(--kw-wait)' : 'var(--kw-sub)');

// ---------------------------------------------------------------
// 自分の回答の編集トークン（端末ローカル保存）
// 回答作成時にサーバーが発行する秘密トークンを { [responseId]: editToken } で保持する。
// これを持つ回答だけが「自分の回答」として編集・削除できる（ログイン中は user_id 一致でも可）。
// 保存できない環境（プライベートモード等）でも、呼び出し側の現在のマップとマージして返すので
// 同一セッション内の他のトークンを失わない。
// ---------------------------------------------------------------
const editTokenStorageKey = (pollToken: string) => `schedule_resp_tokens:${pollToken}`;
// 旧形式（この更新より前）: responseId だけを保存していたキー。本人確認には使えないが、
// 「この端末から回答したが編集できない」案内のために読み取る。
const legacyResponseIdKey = (pollToken: string) => `schedule_resp:${pollToken}`;

function sanitizeTokenMap(parsed: unknown): Record<string, string> {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof k === 'string' && typeof v === 'string' && k && v) out[k] = v;
  }
  return out;
}

export function loadMyEditTokens(pollToken: string): Record<string, string> {
  try {
    const raw = localStorage.getItem(editTokenStorageKey(pollToken));
    if (!raw) return {};
    return sanitizeTokenMap(JSON.parse(raw));
  } catch {
    return {};
  }
}

function persistTokenMap(pollToken: string, map: Record<string, string>) {
  try {
    if (Object.keys(map).length === 0) localStorage.removeItem(editTokenStorageKey(pollToken));
    else localStorage.setItem(editTokenStorageKey(pollToken), JSON.stringify(map));
  } catch {}
}

export function saveMyEditToken(pollToken: string, current: Record<string, string>, responseId: string, editToken: string): Record<string, string> {
  const next = { ...loadMyEditTokens(pollToken), ...current, [responseId]: editToken };
  persistTokenMap(pollToken, next);
  return next;
}

export function removeMyEditToken(pollToken: string, current: Record<string, string>, responseId: string): Record<string, string> {
  const next = { ...loadMyEditTokens(pollToken), ...current };
  delete next[responseId];
  persistTokenMap(pollToken, next);
  return next;
}

export function loadLegacyResponseId(pollToken: string): string | null {
  try { return localStorage.getItem(legacyResponseIdKey(pollToken)) || null; } catch { return null; }
}

export function clearLegacyResponseId(pollToken: string) {
  try { localStorage.removeItem(legacyResponseIdKey(pollToken)); } catch {}
}

// ---------------------------------------------------------------
// 候補日時
// ---------------------------------------------------------------
export const WEEKDAY_JA = ['日', '月', '火', '水', '木', '金', '土'];

// ローカル日付を YYYY-MM-DD に
export function toDateKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function parseDateKey(key: string): Date {
  const [y, m, d] = key.split('-').map((v) => parseInt(v, 10));
  return new Date(y, (m || 1) - 1, d || 1);
}

// 時間帯テキストの正規化: 全角数字/コロン→半角、時刻の間の区切り（- ~ ー 等）→「〜」、余分な空白除去。
// 区切り記号は「19:00-21:00」「19時ー21時」のように時刻トークンの間にある場合だけ変換し、
// 「Zoom-A」「ミーティング」のような語中の記号は壊さない。
// ※ iOS 16.3以前の Safari では後読み(?<=)が使えないため、キャプチャで代替している。
export function normalizeTimeText(input: string): string {
  let s = (input || '')
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/：/g, ':')
    .replace(/[〜～]/g, '〜')
    .replace(/([\d時分半])\s*[~\-−–—－ーｰ]\s*(?=[\d午前後〜]|$)/g, '$1〜')
    .replace(/^\s*[~\-−–—－]\s*(?=\d|$)/, '〜')
    .replace(/\s*〜\s*/g, '〜')
    .replace(/〜{2,}/g, '〜')
    .replace(/\s+/g, ' ')
    .trim();
  // 「19:00〜」のような末尾の〜は許容（〜のみは空扱い）
  if (s === '〜') s = '';
  return s;
}

// 時間帯テキストから並び替え用の HH:MM を抽出（無ければ 00:00）
// 開始側（最初の「〜」より前）に現れる最初の時刻を採用し、「午後/PM」は開始側にある場合だけ反映する。
// 「19:00〜21:00」「19時半〜」「午後7時〜9時」「10時〜12:30」などに対応
export function timeSortKey(timeText: string): string {
  return parseClock((timeText || '').split('〜')[0]) || '00:00';
}

// 文字列の中の最初の時刻を HH:MM で返す（無ければ ''）
function parseClock(text: string): string {
  const head = text || '';
  const hm = /(\d{1,2}):(\d{2})/.exec(head);
  const hj = /(\d{1,2})\s*時(?:\s*(\d{1,2})\s*分|\s*(半))?/.exec(head);
  let m: RegExpExecArray | null = null;
  let jp = false;
  if (hm && hj) { if (hj.index < hm.index) { m = hj; jp = true; } else { m = hm; } }
  else if (hm) { m = hm; }
  else if (hj) { m = hj; jp = true; }
  if (!m) return '';
  let h = parseInt(m[1], 10);
  let mi = jp ? (m[2] ? parseInt(m[2], 10) : (m[3] ? 30 : 0)) : parseInt(m[2], 10);
  if (Number.isNaN(h)) return '';
  if (Number.isNaN(mi)) mi = 0;
  const before = head.slice(0, m.index + m[0].length);
  if (/午後|PM|pm|ＰＭ/.test(before) && h < 12) h += 12;
  if (/午前|AM|am|ＡＭ/.test(before) && h === 12) h = 0;
  h = Math.min(23, Math.max(0, h));
  mi = Math.min(59, Math.max(0, mi));
  return `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
}

// 日付の見出し: 今年なら「12/5(土)」、別の年なら「2027/1/8(金)」
export function formatDateLabel(dateKey: string, now = new Date()): string {
  const dt = parseDateKey(dateKey);
  const md = `${dt.getMonth() + 1}/${dt.getDate()}(${WEEKDAY_JA[dt.getDay()]})`;
  return dt.getFullYear() === now.getFullYear() ? md : `${dt.getFullYear()}/${md}`;
}

export const formatTimeRange = (start?: string, end?: string) =>
  start ? `${start}〜${end || ''}` : end ? `〜${end}` : '';

// 日付キー + 開始・終了時刻 → 候補
export function buildCandidate(dateKey: string, start = '', end = '', id?: string): Candidate & { date: string } {
  const time = formatTimeRange(start, end);
  const label = time ? `${formatDateLabel(dateKey)}\n${time}` : formatDateLabel(dateKey);
  return {
    id: id || `c-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
    label,
    sortKey: `${dateKey}T${start || '00:00'} ${time}`,
    date: dateKey,
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
  };
}

// 候補の日付（047 より前の候補は sortKey の先頭から読む）
export function candidateDate(c: Candidate): string {
  if (c.date && /^\d{4}-\d{2}-\d{2}$/.test(c.date)) return c.date;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(c.sortKey || '');
  return m ? m[1] : '';
}

// 候補の開始・終了時刻（古い候補は表示の時間帯テキストから読む）
export function candidateTimes(c: Candidate): { start: string; end: string } {
  if (c.start || c.end) return { start: c.start || '', end: c.end || '' };
  const time = (c.label || '').split('\n')[1] || '';
  const [a, b] = time.split('〜');
  return { start: parseClock(a || ''), end: parseClock(b || '') };
}

export const candidateOneLine = (c: Candidate) => (c.label || '').replace('\n', ' ');

export function sortCandidates<T extends Candidate>(list: T[]): T[] {
  return [...list].sort((a, b) => (a.sortKey || '').localeCompare(b.sortKey || ''));
}

export function tallyCandidate(candidateId: string, responses: PollResponse[]) {
  let maru = 0, sankaku = 0, batsu = 0;
  for (const r of responses) {
    const m = r.marks?.[candidateId];
    if (m === 'maru') maru++;
    else if (m === 'sankaku') sankaku++;
    else if (m === 'batsu') batsu++;
  }
  return { maru, sankaku, batsu };
}

// 都合のよい候補（○を2点・△を1点として最も多いもの。同点はすべて）
export function bestCandidateIds(candidates: Candidate[], responses: PollResponse[]): Set<string> {
  const out = new Set<string>();
  if (responses.length === 0) return out;
  let best = 0;
  const scores = candidates.map((c) => {
    const t = tallyCandidate(c.id, responses);
    const s = t.maru * 2 + t.sankaku;
    if (s > best) best = s;
    return [c.id, s] as const;
  });
  if (best === 0) return out;
  for (const [id, s] of scores) if (s === best) out.add(id);
  return out;
}

// 締切の表示「12/5(土) 23:59まで」
export function formatDeadline(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return `${formatDateLabel(toDateKey(d))} ${hm}まで`;
}

export function formatShortDateTime(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// このファイルの部品は .kw の外 (公開回答ページなど) からも使われるため、
// 一番外側を透明な .kw で包み、どこから使っても同じ見た目にする。
const kwWrap: React.CSSProperties = { background: 'transparent', overflow: 'visible' };

// ---------------------------------------------------------------
// 結果の表（横スクロール・名前列は固定）
//   - 名前を押すとその人の回答とコメントを開く (onSelectResponse)
//   - 候補の見出しを押すとその候補の内訳を開く (onSelectCandidate)
//   - mineIds に含まれる回答は「自分の回答」として行を強調表示する
// ---------------------------------------------------------------
export function ScheduleResultsMatrix({ candidates, responses, mineIds, onSelectResponse, onSelectCandidate }: {
  candidates: Candidate[];
  responses: PollResponse[];
  mineIds?: Set<string>;
  onSelectResponse?: (r: PollResponse) => void;
  onSelectCandidate?: (c: Candidate) => void;
}) {
  const best = bestCandidateIds(candidates, responses);
  const stickyName: React.CSSProperties = { position: 'sticky', left: 0, zIndex: 1 };
  const rowLine = '1px solid var(--kw-line)';

  return (
    <div className="kw" style={kwWrap}>
      <div style={{ overflowX: 'auto' }}>
        <table className="kw-sched-tbl" style={{ borderCollapse: 'collapse', fontSize: 15, minWidth: '100%' }}>
          <thead>
            <tr>
              <th style={{ ...stickyName, background: 'var(--kw-surface)', minWidth: 96, maxWidth: 140, padding: '12px 10px 12px 4px', textAlign: 'left', borderBottom: rowLine, verticalAlign: 'bottom' }}>
                <span className="kw-sub" style={{ fontWeight: 600 }}>名前</span>
              </th>
              {candidates.map(cand => {
                const t = tallyCandidate(cand.id, responses);
                const isBest = best.has(cand.id);
                const inner = (
                  <>
                    <div style={{ whiteSpace: 'pre-line', fontSize: 12, lineHeight: 1.3, fontWeight: 700 }}>{cand.label}</div>
                    <div className="kw-num" style={{ marginTop: 6, fontSize: 12, lineHeight: 1.35 }}>
                      <div style={{ color: 'var(--kw-ok)', fontWeight: 700 }}>○{t.maru}</div>
                      <div style={{ color: 'var(--kw-wait)' }}>△{t.sankaku}</div>
                      <div style={{ color: 'var(--kw-sub)' }}>×{t.batsu}</div>
                    </div>
                  </>
                );
                return (
                  <th key={cand.id} style={{ minWidth: 76, padding: 0, textAlign: 'center', verticalAlign: 'bottom', background: isBest ? 'var(--kw-ok-soft)' : 'var(--kw-surface)', borderBottom: rowLine }}>
                    {onSelectCandidate ? (
                      <button type="button" onClick={() => onSelectCandidate(cand)} aria-label={`${candidateOneLine(cand)} の内訳`} style={{ width: '100%', padding: '12px 6px', color: 'inherit' }}>{inner}</button>
                    ) : <div style={{ padding: '12px 6px' }}>{inner}</div>}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {responses.length === 0 ? (
              <tr>
                <td colSpan={candidates.length + 1} className="kw-sub" style={{ padding: '32px 12px', textAlign: 'center' }}>
                  まだ回答がありません
                </td>
              </tr>
            ) : responses.map(r => {
              const mine = !!mineIds?.has(r.id);
              const bg = mine ? 'var(--kw-p-soft)' : 'var(--kw-surface)';
              const nameInner = (
                <span style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
                  <span className="kw-ellip" style={{ minWidth: 0 }}>{r.name}</span>
                  {r.comment && <MessageSquare aria-label="コメントあり" style={{ width: 14, height: 14, flex: 'none', color: 'var(--kw-p)' }} />}
                </span>
              );
              return (
                <tr key={r.id}>
                  <td style={{ ...stickyName, background: bg, maxWidth: 140, padding: 0, fontWeight: mine ? 700 : 500, borderBottom: rowLine }}>
                    {onSelectResponse ? (
                      <button type="button" onClick={() => onSelectResponse(r)} style={{ width: '100%', textAlign: 'left', padding: '12px 10px 12px 4px', color: 'inherit', font: 'inherit' }} aria-label={`${r.name} の回答${r.comment ? '（コメントあり）' : ''}`}>
                        {nameInner}
                      </button>
                    ) : <div style={{ padding: '12px 10px 12px 4px' }}>{nameInner}</div>}
                  </td>
                  {candidates.map(cand => {
                    const m = r.marks?.[cand.id];
                    return (
                      <td key={cand.id} style={{ padding: '12px 6px', textAlign: 'center', background: mine ? 'var(--kw-p-soft)' : best.has(cand.id) ? 'var(--kw-ok-soft)' : undefined, color: markColor(m), fontWeight: m === 'maru' ? 700 : 500, fontSize: 17, borderBottom: rowLine }}>
                        {markSymbol(m) || <span style={{ color: 'var(--kw-line-strong)' }}>-</span>}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {responses.length > 0 && (
        <p className="kw-hint" style={{ marginTop: 10 }}>
          緑の列は都合のよい人が多い候補です。{onSelectResponse ? '名前を押すと回答とコメントを見られます。' : ''}
        </p>
      )}
    </div>
  );
}

// コメントの一覧（コメントを書いた人だけ）
export function ScheduleComments({ responses, mineIds, onSelect }: { responses: PollResponse[]; mineIds?: Set<string>; onSelect?: (r: PollResponse) => void }) {
  const withComment = responses.filter(r => (r.comment || '').trim());
  if (withComment.length === 0) return null;
  return (
    <section className="kw-sec">
      <div className="kw-sec-h"><h2>コメント</h2><span className="kw-sub kw-num">{withComment.length}件</span></div>
      <div className="kw-group">
        {withComment.map(r => {
          const inner = (
            <span className="kw-row-main" style={{ gap: 4 }}>
              <b className="kw-ellip">{r.name}{mineIds?.has(r.id) && <span className="kw-sub" style={{ fontSize: 12, marginLeft: 6, fontWeight: 600 }}>あなた</span>}</b>
              <span style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', color: 'var(--kw-text)', fontSize: 14, lineHeight: 1.5 }}>{r.comment}</span>
            </span>
          );
          return onSelect ? (
            <button key={r.id} type="button" className="kw-row" style={{ width: '100%', textAlign: 'left', alignItems: 'flex-start' }} onClick={() => onSelect(r)}>
              <span className="kw-ic"><MessageSquare /></span>{inner}
            </button>
          ) : (
            <div key={r.id} className="kw-row" style={{ alignItems: 'flex-start' }}><span className="kw-ic"><MessageSquare /></span>{inner}</div>
          );
        })}
      </div>
    </section>
  );
}

// 下から出る窓（.kw-sheet）。PC では pc.css で中央に出る
export function ScheduleSheet({ open, onClose, title, children, zIndex = 60 }: { open: boolean; onClose: () => void; title: string; children: React.ReactNode; zIndex?: number }) {
  const modal = useAnimatedModal(open, onClose);
  if (!modal.render) return null;
  return createPortal(
    <div className={`kw${modal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex, background: 'transparent' }}>
      <button className="kw-scrim" aria-label="閉じる" onClick={modal.requestClose} />
      <div className="kw-sheet" role="dialog" aria-label={title} style={{ gap: 16, maxHeight: '90%', paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
        <span className="kw-grab" />
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <h2 style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{title}</h2>
          <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={modal.requestClose}><X /></button>
        </div>
        <div className="kw-scroll" style={{ gap: 16 }}>
          {children}
        </div>
      </div>
    </div>,
    document.body
  );
}

// 1人の回答（○△×とコメント）。名前を押したときの窓の中身
export function ResponseDetail({ response, candidates, actions }: {
  response: PollResponse;
  candidates: Candidate[];
  actions?: { label: string; icon?: React.ReactNode; danger?: boolean; onClick: () => void }[];
}) {
  return (
    <>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        {response.isMine && <span className="kw-pill is-info">あなたの回答</span>}
        {response.isMember && <span className="kw-pill">メンバー</span>}
        {response.updatedAt && <span className="kw-sub" style={{ fontSize: 13 }}>{formatShortDateTime(response.updatedAt)} 更新</span>}
      </div>
      {(response.comment || '').trim() && (
        <div style={{ borderRadius: 16, background: 'var(--kw-soft)', padding: '12px 16px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 15, lineHeight: 1.6 }}>
          {response.comment}
        </div>
      )}
      <div className="kw-group" style={{ background: 'var(--kw-soft)' }}>
        {candidates.map(c => {
          const m = response.marks?.[c.id];
          return (
            <div key={c.id} className="kw-row" style={{ minHeight: 52 }}>
              <span className="kw-row-main"><b style={{ fontWeight: 600 }}>{candidateOneLine(c)}</b></span>
              <span style={{ fontSize: 18, fontWeight: 700, color: markColor(m), width: 28, textAlign: 'center' }}>{markSymbol(m) || '-'}</span>
            </div>
          );
        })}
      </div>
      {actions && actions.length > 0 && (
        <div className="kw-group" style={{ background: 'var(--kw-soft)' }}>
          {actions.map(a => (
            <button key={a.label} type="button" className="kw-row" style={{ width: '100%', textAlign: 'left', color: a.danger ? 'var(--kw-ng)' : undefined }} onClick={a.onClick}>
              {a.icon}<span className="kw-row-main"><b>{a.label}</b></span>
            </button>
          ))}
        </div>
      )}
    </>
  );
}

export const responseActionIcons = {
  edit: <Pencil style={{ width: 20, height: 20, flex: 'none' }} />,
  delete: <Trash2 style={{ width: 20, height: 20, flex: 'none' }} />,
  link: <UserCheck style={{ width: 20, height: 20, flex: 'none' }} />,
  unlink: <UserX style={{ width: 20, height: 20, flex: 'none' }} />,
  calendar: <CalendarPlus style={{ width: 20, height: 20, flex: 'none' }} />,
};

// 1つの候補の内訳（○△×ごとの名前）
export function CandidateBreakdown({ candidate, responses }: { candidate: Candidate; responses: PollResponse[] }) {
  const groups = MARKS.map(mk => ({ mk, names: responses.filter(r => r.marks?.[candidate.id] === mk.key).map(r => r.name) }));
  const none = responses.filter(r => !r.marks?.[candidate.id]).map(r => r.name);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {groups.map(({ mk, names }) => (
        <div key={mk.key} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ width: 28, height: 28, borderRadius: '50%', display: 'grid', placeItems: 'center', background: mk.bg, color: mk.color, fontWeight: 700 }}>{mk.symbol}</span>
            <b style={{ fontSize: 15 }}>{mk.label}</b>
            <span className="kw-sub kw-num">{names.length}人</span>
          </div>
          {names.length > 0 && <p style={{ fontSize: 14, lineHeight: 1.6, paddingLeft: 36, overflowWrap: 'anywhere' }}>{names.join('、')}</p>}
        </div>
      ))}
      {none.length > 0 && <p className="kw-hint">未入力: {none.join('、')}</p>}
    </div>
  );
}

// ---------------------------------------------------------------
// 回答フォーム（名前・候補ごとの○△×・コメント）
//   lockedName を渡すと名前の欄を出さず「◯◯として回答」と表示する（ログイン中の本人の回答）
// ---------------------------------------------------------------
export function ScheduleResponseForm({
  candidates,
  initial,
  lockedName,
  submitting,
  onSubmit,
  onCancel,
  submitLabel = '回答を送信',
  footer,
}: {
  candidates: Candidate[];
  initial?: { name: string; comment?: string; marks: Record<string, Mark> } | null;
  lockedName?: string | null;
  submitting?: boolean;
  onSubmit: (data: { name: string; comment: string; marks: Record<string, Mark> }) => void;
  onCancel?: () => void;
  submitLabel?: string;
  footer?: React.ReactNode;
}) {
  const [name, setName] = useState(initial?.name || '');
  const [comment, setComment] = useState(initial?.comment || '');
  const [marks, setMarks] = useState<Record<string, Mark>>(initial?.marks || {});

  const setMark = (cid: string, m: Mark) => {
    setMarks(prev => {
      const next = { ...prev };
      if (next[cid] === m) delete next[cid];
      else next[cid] = m;
      return next;
    });
  };
  const fillEmpty = (m: Mark) => setMarks(prev => {
    const next = { ...prev };
    for (const c of candidates) if (!next[c.id]) next[c.id] = m;
    return next;
  });

  const finalName = (lockedName || name).trim();
  const unanswered = candidates.filter(c => !marks[c.id]).length;
  const submit = () => {
    if (!finalName) { kwToast('名前を入力してください', 'error'); return; }
    if (comment.length > 500) { kwToast('コメントは500文字までです', 'error'); return; }
    onSubmit({ name: finalName, comment: comment.trim(), marks });
  };

  // 白い面の上でも見えるよう、入力欄は常にうすい灰色にする
  const soft: React.CSSProperties = { background: 'var(--kw-soft)' };

  return (
    <div className="kw" style={{ ...kwWrap, gap: 20 }}>
      {lockedName ? (
        <div className="kw-note is-info"><span><b>{lockedName}</b> さんとして回答します</span></div>
      ) : (
        <div className="kw-field">
          <div className="kw-label">名前<span className="kw-req">*</span></div>
          <input
            type="text"
            className="kw-input"
            value={name}
            maxLength={50}
            onChange={(e) => setName(e.target.value)}
            placeholder="あなたの名前"
            aria-label="名前"
            style={soft}
          />
        </div>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '0 4px' }}>
          <span className="kw-sub" style={{ fontSize: 13 }}>○ 参加できる / △ 未定 / × 参加できない</span>
          {unanswered > 0 && unanswered < candidates.length && (
            <button type="button" className="kw-btn is-text is-sm" onClick={() => fillEmpty('batsu')} style={{ flex: 'none' }}>残りを×にする</button>
          )}
        </div>
        {candidates.map(cand => (
          <div key={cand.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '10px 10px 10px 16px', borderRadius: 16, background: 'var(--kw-soft)' }}>
            <span style={{ flex: 1, minWidth: 0, whiteSpace: 'pre-line', lineHeight: 1.35, fontSize: 15, fontWeight: 600 }}>{cand.label}</span>
            <div style={{ display: 'flex', gap: 8, flex: 'none' }} role="radiogroup" aria-label={candidateOneLine(cand)}>
              {MARKS.map(mk => {
                const active = marks[cand.id] === mk.key;
                return (
                  <button
                    key={mk.key}
                    type="button"
                    role="radio"
                    onClick={() => setMark(cand.id, mk.key)}
                    aria-checked={active}
                    aria-label={mk.label}
                    className="kw-mark-btn"
                    style={{
                      width: 44, height: 44, borderRadius: '50%', fontSize: 18, fontWeight: 700,
                      display: 'grid', placeItems: 'center',
                      ...(active
                        ? { background: mk.bg, color: mk.color, boxShadow: `inset 0 0 0 2px ${mk.color}` }
                        : { background: 'var(--kw-surface)', color: 'var(--kw-ph)' }),
                    }}
                  >
                    {mk.symbol}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      <div className="kw-field">
        <div className="kw-label">コメント（任意）</div>
        <textarea
          className="kw-input"
          value={comment}
          maxLength={500}
          onChange={(e) => setComment(e.target.value)}
          placeholder="例：18時以降なら参加できます"
          aria-label="コメント"
          rows={2}
          style={{ ...soft, height: 96, padding: '14px 18px' }}
        />
      </div>

      {footer}

      <div style={{ display: 'flex', gap: 10 }}>
        {onCancel && (
          <button type="button" onClick={onCancel} className="kw-btn is-secondary" style={{ flex: 1 }}>
            キャンセル
          </button>
        )}
        <button
          type="button"
          onClick={submit}
          disabled={submitting || !finalName}
          className="kw-btn is-primary"
          style={{ flex: 1 }}
        >
          {submitting ? '送信中...' : submitLabel}
        </button>
      </div>
    </div>
  );
}
