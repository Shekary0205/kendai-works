// LINEグループのノート (index.ts から使う計算部分。テストしやすいよう別ファイルにしている)
//  - グループで「@KENDAI WORKS ノート」と呼ばれたかの判定
//  - ノートの入力欄 (日程・テキスト・選択) の整え方と、回答の確かめ方
//  - 選択の集計

export const NOTE_TITLE_MAX = 100;
export const NOTE_BODY_MAX = 5000;
export const NOTE_FIELDS_MAX = 20;
export const NOTE_FIELD_LABEL_MAX = 100;
export const NOTE_OPTIONS_MAX = 20;
export const NOTE_OPTION_MAX = 50;
export const NOTE_TEXT_ANSWER_MAX = 1000;
export const NOTE_COMMENT_MAX = 1000;

export type NoteFieldType = 'date' | 'text' | 'choice';
export type NoteField = {
  id: string;
  type: NoteFieldType;
  label: string;
  required: boolean;
  /** 選択だけ: 選べる項目 */
  options?: string[];
  /** 選択だけ: 複数選べるか */
  multiple?: boolean;
};
/** 回答: 入力欄の id → 値 (日程は YYYY-MM-DD、テキストは文字、選択は選んだ項目の文字の配列) */
export type NoteAnswers = Record<string, string | string[]>;

function normalize(text: string | null | undefined): string {
  return String(text ?? '')
    .replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/[　\s]+/g, ' ')
    .trim();
}

/** 呼び出しに続く言葉が「ノート」か (「@KENDAI WORKS ノート」) */
export function isGroupNoteCommand(text: string): boolean {
  return /^(ノート|のーと|note|ノート一覧|ノートを作る|ノート作成)(\s|$)/i.test(normalize(text));
}

const oneLine = (s: unknown, max: number) => String(s ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);

/**
 * 画面から届いた入力欄を整える。おかしな値は捨て、問題があれば文を返す。
 * id は英数字と - _ の24文字まで (画面で作る)。重複・空のものは捨てる。
 */
export function normalizeNoteFields(raw: unknown): { fields: NoteField[]; error?: string } {
  if (raw == null) return { fields: [] };
  if (!Array.isArray(raw)) return { fields: [], error: '入力欄の形が正しくありません' };
  if (raw.length > NOTE_FIELDS_MAX) return { fields: [], error: `入力欄は${NOTE_FIELDS_MAX}個までにしてください` };
  const seen = new Set<string>();
  const fields: NoteField[] = [];
  for (const f of raw) {
    if (!f || typeof f !== 'object') continue;
    const id = typeof f.id === 'string' && /^[A-Za-z0-9_-]{1,24}$/.test(f.id) ? f.id : '';
    if (!id || seen.has(id)) continue;
    const type: NoteFieldType | null = f.type === 'date' || f.type === 'text' || f.type === 'choice' ? f.type : null;
    if (!type) continue;
    const label = oneLine(f.label, NOTE_FIELD_LABEL_MAX + 1);
    if (!label) return { fields: [], error: '入力欄の名前を入力してください' };
    if (label.length > NOTE_FIELD_LABEL_MAX) return { fields: [], error: `入力欄の名前は${NOTE_FIELD_LABEL_MAX}文字までにしてください` };
    const field: NoteField = { id, type, label, required: f.required === true };
    if (type === 'choice') {
      const opts: string[] = [];
      for (const o of Array.isArray(f.options) ? f.options : []) {
        const v = oneLine(o, NOTE_OPTION_MAX + 1);
        if (!v) continue;
        if (v.length > NOTE_OPTION_MAX) return { fields: [], error: `選択の項目は${NOTE_OPTION_MAX}文字までにしてください` };
        if (!opts.includes(v)) opts.push(v);
      }
      if (opts.length < 2) return { fields: [], error: `「${label}」の選択の項目を2つ以上入力してください` };
      if (opts.length > NOTE_OPTIONS_MAX) return { fields: [], error: `選択の項目は${NOTE_OPTIONS_MAX}個までにしてください` };
      field.options = opts;
      field.multiple = f.multiple === true;
    }
    seen.add(id);
    fields.push(field);
  }
  return { fields };
}

const isDate = (s: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};

/** 回答を入力欄に合わせて確かめ、整えた回答を返す (入力欄に無いものは捨てる) */
export function validateNoteAnswers(fields: NoteField[], raw: unknown): { answers: NoteAnswers; error?: string } {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const answers: NoteAnswers = {};
  for (const f of fields) {
    const v = src[f.id];
    if (f.type === 'choice') {
      const picked = (Array.isArray(v) ? v : typeof v === 'string' && v ? [v] : [])
        .filter((x): x is string => typeof x === 'string' && (f.options || []).includes(x));
      const uniq = [...new Set(picked)];
      if (!f.multiple && uniq.length > 1) return { answers: {}, error: `「${f.label}」は1つだけ選んでください` };
      if (uniq.length === 0) {
        if (f.required) return { answers: {}, error: `「${f.label}」を選んでください` };
        continue;
      }
      answers[f.id] = uniq;
      continue;
    }
    const s = typeof v === 'string' ? (f.type === 'text' ? v.replace(/\r\n?/g, '\n').trim() : v.trim()) : '';
    if (!s) {
      if (f.required) return { answers: {}, error: `「${f.label}」を入力してください` };
      continue;
    }
    if (f.type === 'date' && !isDate(s)) return { answers: {}, error: `「${f.label}」の日付が正しくありません` };
    if (f.type === 'text' && s.length > NOTE_TEXT_ANSWER_MAX) return { answers: {}, error: `「${f.label}」は${NOTE_TEXT_ANSWER_MAX}文字までにしてください` };
    answers[f.id] = s;
  }
  return { answers };
}

/** 選択の入力欄ごとに、項目ごとの人数を数える */
export function countNoteChoices(fields: NoteField[], responses: Array<{ answers: NoteAnswers | null }>): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const f of fields) {
    if (f.type !== 'choice') continue;
    const counts: Record<string, number> = {};
    for (const o of f.options || []) counts[o] = 0;
    for (const r of responses) {
      const v = r.answers?.[f.id];
      for (const x of Array.isArray(v) ? v : []) if (x in counts) counts[x]++;
    }
    out[f.id] = counts;
  }
  return out;
}

/** グループに知らせるメッセージの本文 (ボタンのテンプレートは160文字まで) */
export function buildNoteAnnounceText(authorName: string, title: string, hasForm: boolean): string {
  const who = authorName ? `${authorName.slice(0, 20)}さんが` : '';
  const head = `${who}ノートを投稿しました`;
  const tail = hasForm ? '\n下のボタンから見て、回答できます。' : '';
  const room = 160 - head.length - tail.length - 3;
  const t = title.length > room ? `${title.slice(0, Math.max(0, room - 1))}…` : title;
  return `${head}\n「${t}」${tail}`;
}
