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
}

export const MARKS: { key: Mark; symbol: string; color: string; bg: string }[] = [
  { key: 'maru', symbol: '○', color: '#16a34a', bg: '#dcfce7' },
  { key: 'sankaku', symbol: '△', color: '#ca8a04', bg: '#fef9c3' },
  { key: 'batsu', symbol: '×', color: '#9ca3af', bg: '#f3f4f6' },
];

export const markSymbol = (m?: Mark) =>
  m === 'maru' ? '○' : m === 'sankaku' ? '△' : m === 'batsu' ? '×' : '';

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
export function ScheduleResultsMatrix({ candidates, responses }: { candidates: Candidate[]; responses: PollResponse[] }) {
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
                <div className="text-[11px] text-gray-700 whitespace-pre-line leading-tight">{cand.label}</div>
                {(() => {
                  const t = tallyCandidate(cand.id, responses);
                  return (
                    <div className="mt-1 text-[10px] leading-tight">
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
          ) : responses.map(r => (
            <tr key={r.id}>
              <td className="px-3 py-3 text-gray-800 border border-gray-200 truncate"
                style={{ ...stickyName, backgroundColor: '#fff', maxWidth: '160px' }}
                title={r.comment ? `${r.name}\n${r.comment}` : r.name}>
                {r.name}
              </td>
              {candidates.map(cand => {
                const m = r.marks?.[cand.id];
                return (
                  <td key={cand.id} className="px-3 py-3 text-center border border-gray-200"
                    style={{ color: m === 'maru' ? '#16a34a' : m === 'sankaku' ? '#ca8a04' : '#9ca3af', fontWeight: m === 'maru' ? 700 : 400 }}>
                    {markSymbol(m) || '・'}
                  </td>
                );
              })}
            </tr>
          ))}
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
            <span className="text-sm text-gray-800 flex-1 whitespace-pre-line leading-tight">{cand.label}</span>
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
