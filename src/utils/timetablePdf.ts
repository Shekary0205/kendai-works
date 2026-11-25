// 教務システムの「学生時間割表」PDF から時間割を読み取る。
// PDF は端末の中 (pdf.js) で読み、サーバーには送らない。
// 読み取りは文字の位置だけを使う: 「月曜日」などの見出しで列、左端の時限の数字で行を決め、
// 各マスの1行目を授業名とする。結果はそのまま保存せず、画面で確かめてから保存する。

import { loadPdfjs } from './pdfjs';

export type PdfTextItem = { str: string; x: number; y: number; w: number };

export type TimetableCell = {
  name: string;
  /** 授業名以外にマスにあった行 (教員名・[必修]・単位数など)。確認用 */
  details: string[];
};

export type TimetablePdfPage = {
  /** 「2026年度 後期」など。見つからなければ空 */
  term: string;
  /** キーは設定画面と同じ「月-1」の形 */
  cells: Record<string, TimetableCell>;
  /** 集中講義・不定期など、曜日と時限が決まっていない授業 */
  unscheduled: string[];
  /** 時間割に入れられなかったもの (土曜・7限以降など) */
  skipped: string[];
};

const DAY_RE = /^([月火水木金土日])曜日?$/;
export const SAVABLE_DAYS = ['月', '火', '水', '木', '金'];
export const SAVABLE_PERIODS = [1, 2, 3, 4, 5, 6];

type Line = { y: number; text: string; items: PdfTextItem[] };

/** 同じ高さ (差が tol 以内) の文字をまとめて、上から順の行にする */
function toLines(items: PdfTextItem[], tol = 2.5): Line[] {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const lines: Line[] = [];
  for (const it of sorted) {
    const line = lines.find((l) => Math.abs(l.y - it.y) <= tol);
    if (line) line.items.push(it);
    else lines.push({ y: it.y, text: '', items: [it] });
  }
  for (const l of lines) {
    l.items.sort((a, b) => a.x - b.x);
    let text = '';
    let end = -Infinity;
    for (const it of l.items) {
      // 離れて置かれた文字 (「松尾」「仁司」など) の間は空白1つにする
      if (text && it.x - end > 1.5) text += ' ';
      text += it.str.trim();
      end = it.x + it.w;
    }
    l.text = text.replace(/\s+/g, ' ').trim();
  }
  return lines.filter((l) => l.text);
}

const isMetaLine = (t: string) => /^\[/.test(t) || /^[［[]/.test(t) || /^\d+(\.\d+)?\s*単位$/.test(t);

/** 1ページ分の文字から時間割を読み取る。時間割の表が見つからなければ null */
export function parseTimetableItems(raw: PdfTextItem[]): TimetablePdfPage | null {
  const items = raw.filter((it) => it.str && it.str.trim());

  // 曜日の見出し。いちばん多く並んでいる高さの行を見出しとする
  const heads = items
    .map((it) => ({ it, m: it.str.trim().match(DAY_RE) }))
    .filter((h): h is { it: PdfTextItem; m: RegExpMatchArray } => !!h.m);
  if (heads.length < 3) return null;
  const headY = heads
    .map((h) => h.it.y)
    .sort((a, b) => heads.filter((h) => Math.abs(h.it.y - b) < 3).length - heads.filter((h) => Math.abs(h.it.y - a) < 3).length)[0];
  const cols = heads
    .filter((h) => Math.abs(h.it.y - headY) < 3)
    .map((h) => ({ day: h.m[1], c: h.it.x + h.it.w / 2 }))
    .sort((a, b) => a.c - b.c);
  if (cols.length < 3) return null;
  const colW = (cols[cols.length - 1].c - cols[0].c) / (cols.length - 1);
  const colLeft = (i: number) => (i === 0 ? cols[0].c - colW / 2 : (cols[i - 1].c + cols[i].c) / 2);
  const colRight = (i: number) => (i === cols.length - 1 ? cols[i].c + colW / 2 : (cols[i].c + cols[i + 1].c) / 2);
  const gridLeft = colLeft(0);

  // 時限の数字: 見出しより下、表の左端より左にある 1〜2桁の数字
  const rows = items
    .filter((it) => /^\d{1,2}$/.test(it.str.trim()) && it.y < headY - 3 && it.x + it.w <= gridLeft + 2)
    .map((it) => ({ period: Number(it.str.trim()), top: it.y }))
    .sort((a, b) => b.top - a.top);
  // 時限は 1 から順に並んでいるはず。途中で途切れたら (ページ番号など) そこまで
  const periodRows: { period: number; top: number }[] = [];
  for (const r of rows) {
    if (r.period === periodRows.length + 1) periodRows.push(r);
    else if (periodRows.length) break;
  }
  if (periodRows.length < 2) return null;
  const rowH = (periodRows[0].top - periodRows[periodRows.length - 1].top) / (periodRows.length - 1);
  // 時限の数字はマスの1行目と同じ高さ。少し上まで含める
  const rowTop = (i: number) => periodRows[i].top + rowH * 0.15;
  const rowBottom = (i: number) => (i === periodRows.length - 1 ? periodRows[i].top - rowH * 0.85 : periodRows[i + 1].top + rowH * 0.15);
  const gridBottom = rowBottom(periodRows.length - 1);

  const cells: Record<string, TimetableCell> = {};
  const skipped: string[] = [];
  cols.forEach((col, ci) => {
    periodRows.forEach((row, ri) => {
      const inCell = items.filter((it) => {
        const cx = it.x + Math.min(it.w, 8) / 2; // 左寄せの文字なので書き出し位置で判定
        return cx >= colLeft(ci) && cx < colRight(ci) && it.y <= rowTop(ri) && it.y > rowBottom(ri);
      });
      const lines = toLines(inCell).map((l) => l.text);
      if (!lines.length) return;
      // 授業名が長くて折り返したときは、[必修] などの前の行のうち最後(教員名)以外をつなげる
      const metaAt = lines.findIndex(isMetaLine);
      const head = metaAt === -1 ? lines : lines.slice(0, metaAt);
      const nameLines = head.length >= 3 ? head.slice(0, head.length - 1) : head.slice(0, 1);
      const name = nameLines.join('').trim();
      const details = lines.filter((_, i) => i >= nameLines.length);
      if (!name || isMetaLine(name)) return;
      if (!SAVABLE_DAYS.includes(col.day) || !SAVABLE_PERIODS.includes(row.period)) {
        skipped.push(`${col.day}曜${row.period}限 ${name}`);
        return;
      }
      cells[`${col.day}-${row.period}`] = { name, details };
    });
  });

  // 「2026年度 後期」
  const termItem = items.find((it) => /\d{4}\s*年度/.test(it.str));
  const term = termItem ? termItem.str.replace(/\s+/g, ' ').trim() : '';

  // 集中講義・不定期: 見出しより下で、「授業科目」の列にある行
  const unscheduled: string[] = [];
  const intensive = items.find((it) => /集中講義|不定期/.test(it.str) && it.y < gridBottom);
  if (intensive) {
    const subjHead = items.find((it) => it.str.trim() === '授業科目' && it.y < intensive.y + 1);
    const teacherHead = items.find((it) => /教員/.test(it.str) && subjHead && Math.abs(it.y - subjHead.y) < 3);
    const below = subjHead ? subjHead.y - 3 : intensive.y - 3;
    // 「授業科目」と「教員氏名」の見出しの中間より左で書き始めている文字を授業名とする
    const limitX = teacherHead && subjHead ? (subjHead.x + subjHead.w / 2 + teacherHead.x + teacherHead.w / 2) / 2 : Infinity;
    const lines = toLines(items.filter((it) => it.y < below && it.x < limitX));
    for (const l of lines) {
      if (/^\d+\s*\/\s*\d*$/.test(l.text) || /^\d{4}\/\d{1,2}\/\d{1,2}/.test(l.text)) continue; // ページ番号・日時
      unscheduled.push(l.text);
    }
  }

  return { term, cells, unscheduled, skipped };
}

export class TimetablePdfError extends Error {
  constructor(public kind: 'not-pdf' | 'too-large' | 'no-text' | 'no-table' | 'broken', message: string) {
    super(message);
  }
}

export const TIMETABLE_PDF_MAX_BYTES = 10 * 1024 * 1024;

/** PDF ファイルを端末内で読み、時間割の表があるページを返す (前期・後期で複数ページのこともある) */
export async function readTimetablePdf(file: File): Promise<TimetablePdfPage[]> {
  if (file.type !== 'application/pdf' && !/\.pdf$/i.test(file.name)) {
    throw new TimetablePdfError('not-pdf', 'PDF ファイルを選んでください');
  }
  if (file.size > TIMETABLE_PDF_MAX_BYTES) {
    throw new TimetablePdfError('too-large', 'ファイルが大きすぎます(10MBまで)');
  }
  const lib = await loadPdfjs();
  let doc: any;
  try {
    doc = await lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()), isEvalSupported: false }).promise;
  } catch {
    throw new TimetablePdfError('broken', 'PDF を開けませんでした');
  }
  try {
    const pages: TimetablePdfPage[] = [];
    let anyText = false;
    for (let n = 1; n <= Math.min(doc.numPages, 10); n++) {
      const page = await doc.getPage(n);
      const tc = await page.getTextContent();
      const items: PdfTextItem[] = (tc.items as any[])
        .filter((it) => typeof it.str === 'string')
        .map((it) => ({ str: it.str, x: it.transform[4], y: it.transform[5], w: it.width }));
      if (items.some((it) => it.str.trim())) anyText = true;
      const parsed = parseTimetableItems(items);
      if (parsed) pages.push(parsed);
    }
    if (!anyText) throw new TimetablePdfError('no-text', '文字の情報がない PDF (写真やスキャン) のため読み取れませんでした');
    if (!pages.length) throw new TimetablePdfError('no-table', '時間割の表が見つかりませんでした');
    return pages;
  } finally {
    doc.destroy?.();
  }
}
