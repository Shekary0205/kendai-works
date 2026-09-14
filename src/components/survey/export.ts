/**
 * 回答の書き出し（CSV / Excel）
 *  - Web: <a download> を body に append して click
 *  - ネイティブ (Capacitor): Filesystem.writeFile(Directory.Cache) → Share.share
 *  - ExcelJS は動的 import。fitToPage は使わない（ファイル破損の既知問題）
 */
import { isNativeApp } from '../../utils/nativeHttp';
import { buildTableRows } from './aggregate';
import { effectiveColumns } from './schema';
import type { Survey, SurveyResponse } from './schema';

/** 書き出しに含める内容。既定は「匿名アンケートなら名前を出さない」 */
export interface ExportOptions {
  /** 回答者名・メールアドレスを含める（匿名アンケートでは無視され常に除外） */
  includeNames?: boolean;
  /** Excel のみ: 集計シートを付ける（既定 true） */
  includeSummarySheet?: boolean;
  /** Excel のみ: 未回答者シートを付ける（nonRespondents を渡したときのみ） */
  nonRespondents?: { id: string; name: string }[] | null;
}

/** 匿名アンケートでは呼び出し側の指定に関わらず名前を落とす */
function resolveAnonymous(survey: Survey, opts?: ExportOptions): boolean {
  if (survey.settings?.anonymous_results) return true;
  return opts?.includeNames === false;
}

const sanitizeFilename = (s: string) => s.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || 'survey';

function datePart(): string {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
}

function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

const CHANNEL_LABEL: Record<SurveyResponse['channel'], string> = { app: 'アプリ', public: '公開リンク', google_form: 'Google フォーム' };

export async function saveBlob(blob: Blob, filename: string, shareTitle: string): Promise<void> {
  if (isNativeApp()) {
    const [{ Filesystem, Directory }, { Share }] = await Promise.all([import('@capacitor/filesystem'), import('@capacitor/share')]);
    const base64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const s = reader.result as string;
        const i = s.indexOf(',');
        resolve(i >= 0 ? s.substring(i + 1) : s);
      };
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
    const writeResult = await Filesystem.writeFile({ path: filename, data: base64, directory: Directory.Cache });
    try {
      await Share.share({ title: shareTitle, text: shareTitle, url: writeResult.uri, dialogTitle: 'ファイルを共有/保存' });
    } catch (err: any) {
      if (!String(err?.message || '').toLowerCase().includes('cancel')) throw err;
    }
    return;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, 1000);
}

function csvEscape(v: string): string {
  if (/[",\r\n]/.test(v)) return `"${v.replace(/"/g, '""')}"`;
  return v;
}

export function buildCsv(survey: Survey, responses: SurveyResponse[], opts?: ExportOptions): string {
  const anonymous = resolveAnonymous(survey, opts);
  const { questions, rows } = buildTableRows(survey.schema, responses, anonymous);
  const idCols = anonymous ? ['回答 #'] : ['回答者', 'メールアドレス'];
  const header = ['送信日時', ...idCols, '経路', ...questions.map((q) => q.title || '(無題)')];
  const lines = [header.map(csvEscape).join(',')];
  rows.forEach((r, i) => {
    const idCells = anonymous ? [`回答 ${i + 1}`] : [r.respondent, r.email];
    lines.push([formatDateTime(r.submittedAt), ...idCells, CHANNEL_LABEL[r.channel] || r.channel, ...r.cells].map(csvEscape).join(','));
  });
  return '﻿' + lines.join('\r\n');
}

export async function exportCsv(survey: Survey, responses: SurveyResponse[], opts?: ExportOptions): Promise<void> {
  const csv = buildCsv(survey, responses, opts);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const filename = `アンケート_${sanitizeFilename(survey.title)}_${datePart()}.csv`;
  await saveBlob(blob, filename, `${survey.title} の回答（CSV）`);
}

export async function exportXlsx(survey: Survey, responses: SurveyResponse[], opts?: ExportOptions): Promise<void> {
  const anonymous = resolveAnonymous(survey, opts);
  const ExcelJSModule: any = await import('exceljs');
  const ExcelJS: any = ExcelJSModule.default || ExcelJSModule;
  const wb = new ExcelJS.Workbook();
  wb.creator = 'KENDAI WORKS';
  const ws = wb.addWorksheet('回答');
  const { questions, rows } = buildTableRows(survey.schema, responses, anonymous);
  const idCols = anonymous ? ['回答 #'] : ['回答者', 'メールアドレス'];
  const lead = idCols.length + 2; // 送信日時 + 識別列 + 経路
  const header = ['送信日時', ...idCols, '経路', ...questions.map((q) => q.title || '(無題)')];
  ws.addRow(header);
  ws.getRow(1).font = { bold: true };
  ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF6FF' } };
  rows.forEach((r, i) => {
    const idCells = anonymous ? [`回答 ${i + 1}`] : [r.respondent, r.email];
    ws.addRow([formatDateTime(r.submittedAt), ...idCells, CHANNEL_LABEL[r.channel] || r.channel, ...r.cells]);
  });
  ws.columns.forEach((col: any, i: number) => {
    const maxLen = Math.min(60, Math.max(10, ...[header[i] || '', ...rows.map((r) => (i < lead ? '' : (r.cells[i - lead] || '')))].map((s) => String(s).length * 1.6)));
    col.width = maxLen;
  });
  ws.views = [{ state: 'frozen', xSplit: 2, ySplit: 1 }];

  if (opts?.includeSummarySheet === false) {
    if (opts?.nonRespondents && opts.nonRespondents.length) addNonRespondentSheet(wb, opts.nonRespondents);
    return await finishWorkbook(wb, survey);
  }

  // 集計シート（選択系の件数）
  const sum = wb.addWorksheet('集計');
  sum.addRow(['設問', '選択肢', '件数']);
  sum.getRow(1).font = { bold: true };
  const { summarize } = await import('./aggregate');
  const summaries = summarize(survey.schema, responses, false);
  for (const s of summaries) {
    const q = questions.find((x) => x.id === s.itemId);
    const title = q?.title || '(無題)';
    if (s.counts) {
      for (const c of s.counts) sum.addRow([title, c.label, c.count]);
    } else if (s.distribution) {
      for (const d of s.distribution) sum.addRow([title, String(d.value), d.count]);
      sum.addRow([title, '平均', s.average ?? '']);
    } else if (s.grid && q) {
      // legacy_schedule は columns を持たないことがあるので ○△× を補う
      for (const row of q.rows || []) {
        for (const col of effectiveColumns(q)) sum.addRow([title, `${row.label} / ${col.label}`, s.grid[row.id]?.[col.label] || 0]);
      }
    } else {
      sum.addRow([title, '回答数', s.answered]);
    }
  }
  sum.columns = [{ width: 40 }, { width: 30 }, { width: 10 }];

  if (opts?.nonRespondents && opts.nonRespondents.length) addNonRespondentSheet(wb, opts.nonRespondents);
  await finishWorkbook(wb, survey);
}

function addNonRespondentSheet(wb: any, nonRespondents: { id: string; name: string }[]): void {
  const ws = wb.addWorksheet('未回答者');
  ws.addRow(['氏名']);
  ws.getRow(1).font = { bold: true };
  for (const m of nonRespondents) ws.addRow([m.name]);
  ws.columns = [{ width: 30 }];
}

async function finishWorkbook(wb: any, survey: Survey): Promise<void> {
  const buffer = await wb.xlsx.writeBuffer();
  const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const filename = `アンケート_${sanitizeFilename(survey.title)}_${datePart()}.xlsx`;
  await saveBlob(blob, filename, `${survey.title} の回答（Excel）`);
}
