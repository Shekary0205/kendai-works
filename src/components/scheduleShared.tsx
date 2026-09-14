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
  { key: 'maru', symbol: '○', color: '#16a34a', bg: '#dcfce7' },
  { key: 'sankaku', symbol: '△', color: '#ca8a04', bg: '#fef9c3' },
  { key: 'batsu', symbol: '×', color: '#9ca3af', bg: '#f3f4f6' },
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

// 結果マトリクス（横スクロール・名前列は固定）
// mineIds に含まれる回答は「自分の回答」として行を強調表示する
export function ScheduleResultsMatrix({ candidates, responses, mineIds }: { candidates: Candidate[]; responses: PollResponse[]; mineIds?: Set<string> }) {
  const bestId = bestCandidateId(candidates, responses);
  const stickyName: React.CSSProperties = { position: 'sticky', left: 0, zIndex: 1 };

  return (
    <div className="overflow-x-auto -mx-1 px-1">
      <table className="border-collapse text-sm" style={{ minWidth: '100%' }}>
        <thead>
          <tr>
            <th className="px-3 py-3 text-left border border-gray-200" style={{ ...stickyName, backgroundColor: '#f9fafb', minWidth: '108px' }}>
              <span className="text-xs text-gray-500">名前</span>
            </th>
            {candidates.map(cand => (
              <th key={cand.id} className="px-3 py-3 text-center border border-gray-200 align-bottom"
                style={{ minWidth: '78px', backgroundColor: bestId === cand.id ? '#ecfdf5' : '#f9fafb' }}>
                <div className="text-gray-700" style={{ whiteSpace: 'pre-line', fontSize: '11px', lineHeight: 1.25 }}>{cand.label}</div>
                {(() => {
                  const t = tallyCandidate(cand.id, responses);
                  return (
                    <div className="mt-1" style={{ fontSize: '10px', lineHeight: 1.25 }}>
                      <div style={{ color: '#16a34a', fontWeight: 700 }}>○{t.maru}</div>
                      <div style={{ color: '#ca8a04' }}>△{t.sankaku}</div>
                      <div style={{ color: '#9ca3af' }}>×{t.batsu}</div>
                    </div>
                  );
                })()}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {responses.length === 0 ? (
            <tr>
              <td colSpan={candidates.length + 1} className="px-3 py-8 text-center text-gray-400 border border-gray-200">
                まだ回答がありません
              </td>
            </tr>
          ) : responses.map(r => {
            const mine = !!mineIds?.has(r.id);
            return (
              <tr key={r.id}>
                <td className="px-3 py-3 text-gray-800 border border-gray-200"
                  style={{ ...stickyName, backgroundColor: mine ? '#eef2ff' : '#fff', maxWidth: '160px', fontWeight: mine ? 700 : 400 }}
                  title={r.comment ? `${r.name}\n${r.comment}` : r.name}>
                  {/* 名前が長くても「(あなた)」が切れないよう、省略は名前側だけに掛ける */}
                  <span className="flex items-center" style={{ minWidth: 0 }}>
                    <span className="truncate" style={{ minWidth: 0 }}>{r.name}</span>
                    {mine && <span className="flex-shrink-0" style={{ fontSize: '10px', marginLeft: '4px', color: '#4f46e5', fontWeight: 400 }}>(あなた)</span>}
                  </span>
                </td>
                {candidates.map(cand => {
                  const m = r.marks?.[cand.id];
                  return (
                    <td key={cand.id} className="px-3 py-3 text-center border border-gray-200"
                      style={{ backgroundColor: mine ? '#f5f7ff' : undefined, color: m === 'maru' ? '#16a34a' : m === 'sankaku' ? '#ca8a04' : '#9ca3af', fontWeight: m === 'maru' ? 700 : 400 }}>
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

  return (
    <div className="space-y-5">
      <div>
        <label className="block text-sm text-gray-600 mb-2">名前 <span style={{ color: '#ef4444' }}>*</span></label>
        <input
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="あなたの名前"
          className="w-full px-3 py-2 border border-gray-300 rounded-lg"
          style={{ fontSize: '16px' }}
        />
      </div>

      <div className="space-y-3">
        {candidates.map(cand => (
          <div key={cand.id} className="flex items-center justify-between gap-3 p-3 border border-gray-200 rounded-xl">
            <span className="text-sm text-gray-800 flex-1" style={{ whiteSpace: 'pre-line', lineHeight: 1.25 }}>{cand.label}</span>
            <div className="flex gap-2 flex-shrink-0">
              {MARKS.map(mk => {
                const active = marks[cand.id] === mk.key;
                return (
                  <button
                    key={mk.key}
                    type="button"
                    onClick={() => setMark(cand.id, mk.key)}
                    className="rounded-lg font-bold border transition-colors"
                    style={{
                      width: '44px', height: '44px', fontSize: '18px',
                      ...(active
                        ? { backgroundColor: mk.bg, color: mk.color, borderColor: mk.color }
                        : { backgroundColor: '#fff', color: '#d1d5db', borderColor: '#e5e7eb' }),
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

      <div>
        <label className="block text-sm text-gray-600 mb-2">コメント（任意）</label>
        <textarea
          value={comment}
          onChange={(e) => setComment(e.target.value)}
          placeholder="例：18時以降なら参加可能"
          rows={2}
          className="w-full px-3 py-2 border border-gray-300 rounded-lg"
          style={{ fontSize: '16px' }}
        />
      </div>

      <div className="flex gap-3 pt-1">
        {onCancel && (
          <button onClick={onCancel} className="flex-1 py-3 border border-gray-300 text-gray-700 rounded-xl text-sm font-medium hover:bg-gray-50">
            キャンセル
          </button>
        )}
        <button
          onClick={submit}
          disabled={submitting || !name.trim()}
          className="flex-1 py-3 text-white rounded-xl text-sm font-bold disabled:opacity-50"
          style={{ backgroundColor: 'var(--color-indigo-600)' }}
        >
          {submitting ? '送信中...' : submitLabel}
        </button>
      </div>
    </div>
  );
}
