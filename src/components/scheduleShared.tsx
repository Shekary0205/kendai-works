import React, { useState } from 'react';

// 日程調整（調整さん風）の共有型・ユーティリティ・UI部品

export type Mark = 'maru' | 'sankaku' | 'batsu';

export interface Candidate {
  id: string;
  label: string;   // 表示用（改行可）
  sortKey?: string; // 並び替え用（ISO日時など）
}

export interface PollResponse {
  id: string;
  name: string;
  comment?: string;
  marks: Record<string, Mark>;
  createdAt?: string;
  isMine?: boolean; // サーバーがログインユーザー(user_id)一致で付与
}

export const MARKS: { key: Mark; symbol: string; color: string; bg: string }[] = [
  { key: 'maru', symbol: '○', color: '#147A3D', bg: '#E8F6EE' },
  { key: 'sankaku', symbol: '△', color: '#A14B06', bg: '#FFF3E0' },
  { key: 'batsu', symbol: '×', color: '#6B7280', bg: '#ECEEF2' },
];

export const markSymbol = (m?: Mark) =>
  m === 'maru' ? '○' : m === 'sankaku' ? '△' : m === 'batsu' ? '×' : '';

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
// 候補日時の生成（調整さん風: 「時間帯」テキスト + カレンダーの日付タップ）
// ---------------------------------------------------------------
export const WEEKDAY_JA = ['日', '月', '火', '水', '木', '金', '土'];

// ローカル日付を YYYY-MM-DD に
export function toDateKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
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
  const head = (timeText || '').split('〜')[0];
  const hm = /(\d{1,2}):(\d{2})/.exec(head);
  const hj = /(\d{1,2})\s*時(?:\s*(\d{1,2})\s*分|\s*(半))?/.exec(head);
  let m: RegExpExecArray | null = null;
  let jp = false;
  if (hm && hj) { if (hj.index < hm.index) { m = hj; jp = true; } else { m = hm; } }
  else if (hm) { m = hm; }
  else if (hj) { m = hj; jp = true; }
  if (!m) return '00:00';
  let h = parseInt(m[1], 10);
  let mi = jp ? (m[2] ? parseInt(m[2], 10) : (m[3] ? 30 : 0)) : parseInt(m[2], 10);
  if (Number.isNaN(h)) return '00:00';
  if (Number.isNaN(mi)) mi = 0;
  const before = head.slice(0, m.index + m[0].length);
  if (/午後|PM|pm|ＰＭ/.test(before) && h < 12) h += 12;
  if (/午前|AM|am|ＡＭ/.test(before) && h === 12) h = 0;
  h = Math.min(23, Math.max(0, h));
  mi = Math.min(59, Math.max(0, mi));
  return `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
}

// 日付キー(YYYY-MM-DD) + 時間帯テキスト → 候補
export function buildCandidate(dateKey: string, timeText: string, id?: string): Candidate & { date: string; time: string } {
  const [y, m, d] = dateKey.split('-').map((v) => parseInt(v, 10));
  const dt = new Date(y, (m || 1) - 1, d || 1);
  const md = `${dt.getMonth() + 1}/${dt.getDate()}(${WEEKDAY_JA[dt.getDay()]})`;
  const time = normalizeTimeText(timeText);
  const label = time ? `${md}\n${time}` : md;
  const sortKey = `${dateKey}T${timeSortKey(time)} ${time}`;
  return {
    id: id || `c-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
    label,
    sortKey,
    date: dateKey,
    time,
  };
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

// 最有力候補（○が最多、同数なら×が最少）の id
export function bestCandidateId(candidates: Candidate[], responses: PollResponse[]): string | null {
  if (responses.length === 0) return null;
  let bestId: string | null = null, bestMaru = -1, bestBatsu = Infinity;
  for (const cand of candidates) {
    const t = tallyCandidate(cand.id, responses);
    if (t.maru > bestMaru || (t.maru === bestMaru && t.batsu < bestBatsu)) {
      bestMaru = t.maru; bestBatsu = t.batsu; bestId = cand.id;
    }
  }
  return bestMaru > 0 ? bestId : null;
}

// このファイルの部品は .kw の外 (公開回答ページなど) からも使われるため、
// 一番外側を透明な .kw で包み、どこから使っても同じ見た目にする。
const kwWrap: React.CSSProperties = { background: 'transparent', overflow: 'visible' };
const markColor = (m?: Mark) => (m === 'maru' ? '#147A3D' : m === 'sankaku' ? '#A14B06' : '#8A909C');

// 結果マトリクス（横スクロール・名前列は固定）
// mineIds に含まれる回答は「自分の回答」として行を強調表示する
export function ScheduleResultsMatrix({ candidates, responses, mineIds }: { candidates: Candidate[]; responses: PollResponse[]; mineIds?: Set<string> }) {
  const bestId = bestCandidateId(candidates, responses);
  const stickyName: React.CSSProperties = { position: 'sticky', left: 0, zIndex: 1 };
  const rowLine = '1px solid var(--kw-line)';

  return (
    <div className="kw" style={kwWrap}>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ borderCollapse: 'collapse', fontSize: 15, minWidth: '100%' }}>
          <thead>
            <tr>
              <th style={{ ...stickyName, background: 'var(--kw-surface)', minWidth: 108, padding: '12px 12px 12px 4px', textAlign: 'left', borderBottom: rowLine }}>
                <span className="kw-sub" style={{ fontWeight: 600 }}>名前</span>
              </th>
              {candidates.map(cand => {
                const t = tallyCandidate(cand.id, responses);
                const best = bestId === cand.id;
                return (
                  <th key={cand.id} style={{ minWidth: 78, padding: '12px 8px', textAlign: 'center', verticalAlign: 'bottom', background: best ? 'var(--kw-ok-soft)' : 'var(--kw-surface)', borderBottom: rowLine }}>
                    <div style={{ whiteSpace: 'pre-line', fontSize: 12, lineHeight: 1.3, fontWeight: 600 }}>{cand.label}</div>
                    <div className="kw-num" style={{ marginTop: 6, fontSize: 12, lineHeight: 1.35 }}>
                      <div style={{ color: '#147A3D', fontWeight: 700 }}>○{t.maru}</div>
                      <div style={{ color: '#A14B06' }}>△{t.sankaku}</div>
                      <div style={{ color: '#8A909C' }}>×{t.batsu}</div>
                    </div>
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
              return (
                <tr key={r.id}>
                  <td
                    style={{ ...stickyName, background: mine ? 'var(--kw-p-soft)' : 'var(--kw-surface)', maxWidth: 160, padding: '12px 12px 12px 4px', fontWeight: mine ? 700 : 500, borderBottom: rowLine }}
                    title={r.comment ? `${r.name}\n${r.comment}` : r.name}>
                    {/* 名前が長くても「(あなた)」が切れないよう、省略は名前側だけに掛ける */}
                    <span style={{ display: 'flex', alignItems: 'center', minWidth: 0 }}>
                      <span className="kw-ellip" style={{ minWidth: 0 }}>{r.name}</span>
                      {mine && <span style={{ flex: 'none', fontSize: 12, marginLeft: 4, color: 'var(--kw-p)', fontWeight: 600 }}>(あなた)</span>}
                    </span>
                  </td>
                  {candidates.map(cand => {
                    const m = r.marks?.[cand.id];
                    return (
                      <td key={cand.id} style={{ padding: '12px 8px', textAlign: 'center', background: mine ? 'var(--kw-p-soft)' : undefined, color: markColor(m), fontWeight: m === 'maru' ? 700 : 500, fontSize: 17, borderBottom: rowLine }}>
                        {markSymbol(m) || '・'}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// 回答フォーム（名前・コメント・候補ごとの○△×）
export function ScheduleResponseForm({
  candidates,
  initial,
  submitting,
  onSubmit,
  onCancel,
  submitLabel = '回答を送信',
}: {
  candidates: Candidate[];
  initial?: { name: string; comment?: string; marks: Record<string, Mark> } | null;
  submitting?: boolean;
  onSubmit: (data: { name: string; comment: string; marks: Record<string, Mark> }) => void;
  onCancel?: () => void;
  submitLabel?: string;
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

  const submit = () => {
    if (!name.trim()) { alert('名前を入力してください'); return; }
    onSubmit({ name: name.trim(), comment: comment.trim(), marks });
  };

  // 白い面の上でも見えるよう、入力欄は常にうすい灰色にする
  const soft: React.CSSProperties = { background: 'var(--kw-soft)' };

  return (
    <div className="kw" style={{ ...kwWrap, gap: 20 }}>
      <div className="kw-field">
        <div className="kw-label">名前<span className="kw-req">*</span></div>
        <input
          type="text"
          className="kw-input"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="あなたの名前"
          aria-label="名前"
          style={soft}
        />
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {candidates.map(cand => (
          <div key={cand.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '10px 10px 10px 16px', borderRadius: 16, background: 'var(--kw-soft)' }}>
            <span style={{ flex: 1, minWidth: 0, whiteSpace: 'pre-line', lineHeight: 1.35, fontSize: 15, fontWeight: 600 }}>{cand.label}</span>
            <div style={{ display: 'flex', gap: 8, flex: 'none' }}>
              {MARKS.map(mk => {
                const active = marks[cand.id] === mk.key;
                return (
                  <button
                    key={mk.key}
                    type="button"
                    onClick={() => setMark(cand.id, mk.key)}
                    aria-pressed={active}
                    style={{
                      width: 44, height: 44, borderRadius: '50%', fontSize: 18, fontWeight: 700,
                      display: 'grid', placeItems: 'center',
                      ...(active
                        ? { background: mk.bg, color: mk.color, boxShadow: `inset 0 0 0 2px ${mk.color}` }
                        : { background: 'var(--kw-surface)', color: '#B4B9C4' }),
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
          onChange={(e) => setComment(e.target.value)}
          placeholder="例：18時以降なら参加可能"
          aria-label="コメント"
          rows={2}
          style={{ ...soft, height: 96, padding: '14px 18px' }}
        />
      </div>

      <div style={{ display: 'flex', gap: 10 }}>
        {onCancel && (
          <button type="button" onClick={onCancel} className="kw-btn is-secondary" style={{ flex: 1 }}>
            キャンセル
          </button>
        )}
        <button
          type="button"
          onClick={submit}
          disabled={submitting || !name.trim()}
          className="kw-btn is-primary"
          style={{ flex: 1 }}
        >
          {submitting ? '送信中...' : submitLabel}
        </button>
      </div>
    </div>
  );
}
