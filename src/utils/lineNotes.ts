/**
 * LINEグループのノート (LINE のノートと同じく、グループに残しておける投稿)。
 * 画面はアプリ (メニューの「LINE連携」) と LIFF (LINE のトーク画面の上) の両方で同じ部品を使い、
 * サーバーへの送り方だけを差し替える (NoteApi)。
 */
import { authedFetch } from './authedFetch';
import { projectId, publicAnonKey } from './supabase/info';

const API = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/line`;

export type NoteFieldType = 'date' | 'text' | 'choice';
export type NoteField = { id: string; type: NoteFieldType; label: string; required: boolean; options?: string[]; multiple?: boolean };
export type NoteAnswers = Record<string, string | string[]>;

export type NoteListItem = {
  id: string; title: string; groupId: string; groupName: string; authorName: string;
  createdAt: string; updatedAt: string; hasForm: boolean; responseCount: number; answered: boolean; commentCount: number;
};
export type NoteDetail = {
  id: string; organizationId: string; groupId: string; groupName: string; title: string; body: string;
  fields: NoteField[]; responsesPublic: boolean; authorName: string; createdAt: string; updatedAt: string;
  canEdit: boolean; canDelete: boolean; canSeeAllResponses: boolean; responseCount: number;
  counts: Record<string, Record<string, number>> | null;
  myAnswers: NoteAnswers | null;
  responses: Array<{ userId: string; name: string; answers: NoteAnswers; updatedAt: string; mine: boolean }>;
  comments: Array<{ id: string; name: string; body: string; createdAt: string; mine: boolean; canDelete: boolean }>;
};
export type NoteInput = { title: string; body: string; fields: NoteField[]; responsesPublic: boolean };

export class NoteApiError extends Error {
  constructor(message: string, public status: number, public code?: string) { super(message); }
}
/** ノートの操作を送る。op ごとの中身はサーバーの lineNoteOp と同じ */
export type NoteApi = (op: string, body?: Record<string, unknown>) => Promise<any>;

async function readJson(res: Response) {
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new NoteApiError(data?.error || `HTTP ${res.status}`, res.status, data?.code);
  return data;
}

/** アプリから (ログインで本人を確かめる) */
export const appNoteApi: NoteApi = async (op, body = {}) => {
  const res = await authedFetch(`${API}/notes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, op }),
  });
  return readJson(res);
};

/** LIFF から (LINE の ID トークンで本人を確かめる)。トークンは毎回取り直す */
export function liffNoteApi(getIdToken: () => string | null): NoteApi {
  return async (op, body = {}) => {
    const idToken = getIdToken();
    if (!idToken) throw new NoteApiError('LINEの確認ができませんでした。画面を閉じて、開き直してください。', 401, 'token');
    const res = await fetch(`${API}/liff/notes`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${publicAnonKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, op, idToken }),
    });
    return readJson(res);
  };
}

export function newNoteFieldId(): string {
  const a = new Uint8Array(6);
  crypto.getRandomValues(a);
  return `f${Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

export function newNoteField(type: NoteFieldType): NoteField {
  const label = type === 'date' ? '日程' : type === 'text' ? '' : '';
  return type === 'choice'
    ? { id: newNoteFieldId(), type, label, required: false, options: ['', ''], multiple: false }
    : { id: newNoteFieldId(), type, label, required: false };
}

export const NOTE_FIELD_TYPE_LABEL: Record<NoteFieldType, string> = { date: '日程', text: 'テキスト', choice: '選択' };

/** 送る前に画面側でも確かめる (サーバーでも同じことを確かめる)。問題があれば文を返す */
export function checkNoteInput(input: NoteInput): string | null {
  if (!input.title.trim()) return 'タイトルを入力してください';
  if (input.title.trim().length > 100) return 'タイトルは100文字までにしてください';
  if (input.body.length > 5000) return '本文は5000文字までにしてください';
  for (const f of input.fields) {
    if (!f.label.trim()) return `${NOTE_FIELD_TYPE_LABEL[f.type]}の欄の名前を入力してください`;
    if (f.type === 'choice') {
      const opts = (f.options || []).map((o) => o.trim()).filter(Boolean);
      if (new Set(opts).size < 2) return `「${f.label.trim()}」の選択の項目を2つ以上入力してください`;
    }
  }
  return null;
}

/** 回答の必須の欄が埋まっているか。足りなければ文を返す */
export function checkNoteAnswers(fields: NoteField[], answers: NoteAnswers): string | null {
  for (const f of fields) {
    const v = answers[f.id];
    const empty = Array.isArray(v) ? v.length === 0 : !String(v ?? '').trim();
    if (f.required && empty) return f.type === 'choice' ? `「${f.label}」を選んでください` : `「${f.label}」を入力してください`;
  }
  const any = fields.some((f) => {
    const v = answers[f.id];
    return Array.isArray(v) ? v.length > 0 : !!String(v ?? '').trim();
  });
  return any ? null : '回答を入力してください';
}

/** 回答1つを文字にする (一覧の表示用) */
export function formatNoteAnswer(field: NoteField, v: string | string[] | undefined): string {
  if (v == null || (Array.isArray(v) && v.length === 0) || v === '') return '';
  if (Array.isArray(v)) return v.join('、');
  if (field.type === 'date') return formatNoteDate(v);
  return v;
}

export function formatNoteDate(d: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
  if (!m) return d;
  const [y, mo, dd] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const wd = '日月火水木金土'[new Date(Date.UTC(y, mo - 1, dd)).getUTCDay()];
  return `${mo}月${dd}日(${wd})`;
}

/** 作成日時など: 今年なら「12月18日 20:15」、ほかの年は年も付ける (日本時間) */
export function formatNoteTime(iso: string): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return '';
  const j = new Date(t.getTime() + 9 * 3600 * 1000);
  const now = new Date(Date.now() + 9 * 3600 * 1000);
  const hm = `${j.getUTCHours()}:${String(j.getUTCMinutes()).padStart(2, '0')}`;
  const md = `${j.getUTCMonth() + 1}月${j.getUTCDate()}日`;
  return j.getUTCFullYear() === now.getUTCFullYear() ? `${md} ${hm}` : `${j.getUTCFullYear()}年${md} ${hm}`;
}

/** グループに「ノートを投稿しました」を送るメッセージ (LIFF の sendMessages 用。サーバーの文面と同じ) */
export function buildNoteAnnounceMessage(authorName: string, title: string, hasForm: boolean, url: string) {
  const who = authorName ? `${authorName.slice(0, 20)}さんが` : '';
  const head = `${who}ノートを投稿しました`;
  const tail = hasForm ? '\n下のボタンから見て、回答できます。' : '';
  const room = 160 - head.length - tail.length - 3;
  const t = title.length > room ? `${title.slice(0, Math.max(0, room - 1))}…` : title;
  const text = `${head}\n「${t}」${tail}`;
  return {
    type: 'template',
    altText: text.slice(0, 400),
    template: { type: 'buttons', text, actions: [{ type: 'uri', label: hasForm ? 'ノートを開いて回答' : 'ノートを開く', uri: url }] },
  };
}
