/**
 * 回答の書き出し（CSV / Excel）
 *  - Web: <a download> を body に append して click
 *  - ネイティブ (Capacitor): Filesystem.writeFile(Directory.Cache) → Share.share
 *  - ExcelJS は動的 import。fitToPage は使わない（ファイル破損の既知問題）
 */
import { isNativeApp } from '../../utils/nativeHttp';
import { buildTableRows } from './aggregate';
import type { Survey, SurveyResponse } from './schema';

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

export function buildCsv(survey: Survey, responses: SurveyResponse[]): string {
  const { questions, rows } = buildTableRows(survey.schema, responses, !!survey.settings?.anonymous_results && false);
  const header = ['送信日時', '回答者', 'メールアドレス', '経路', ...questions.map((q) => q.title || '(無題)')];
  const lines = [header.map(csvEscape).join(',')];
  for (const r of rows) {
    lines.push([formatDateTime(r.submittedAt), r.respondent, r.email, CHANNEL_LABEL[r.channel] || r.channel, ...r.cells].map(csvEscape).join(','));
  }
  return '﻿' + lines.join('\r\n');
}

export async function exportCsv(survey: Survey, responses: SurveyResponse[]): Promise<void> {
  const csv = buildCsv(survey, responses);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const filename = `アンケート_${sanitizeFilename(survey.title)}_${datePart()}.csv`;
  await saveBlob(blob, filename, `${survey.title} の回答（CSV）`);
}

export async function exportXlsx(survey: Survey, responses: SurveyResponse[]): Promise<void> {
  const ExcelJSModule: any = await import('exceljs');
  const ExcelJS: any = ExcelJSModule.default || ExcelJSModule;
  const wb = new ExcelJS.Workbook();
  wb.creator = 'KENDAI WORKS';
  const ws = wb.addWorksheet('回答');
  const { questions, rows } = buildTableRows(survey.schema, responses);
  const header = ['送信日時', '回答者', 'メールアドレス', '経路', ...questions.map((q) => q.title || '(無題)')];
  ws.addRow(header);
  ws.getRow(1).font = { bold: true };
  ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF6FF' } };
  for (const r of rows) {
    ws.addRow([formatDateTime(r.submittedAt), r.respondent, r.email, CHANNEL_LABEL[r.channel] || r.channel, ...r.cells]);
  }
  ws.columns.forEach((col: any, i: number) => {
    const maxLen = Math.min(60, Math.max(10, ...[header[i] || '', ...rows.map((r) => (i < 4 ? '' : (r.cells[i - 4] || '')))].map((s) => String(s).length * 1.6)));
    col.width = maxLen;
  });
  ws.views = [{ state: 'frozen', xSplit: 2, ySplit: 1 }];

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
      for (const row of q.rows || []) {
        for (const col of q.columns || []) sum.addRow([title, `${row.label} / ${col.label}`, s.grid[row.id]?.[col.label] || 0]);
      }
    } else {
      sum.addRow([title, '回答数', s.answered]);
    }
  }
  sum.columns = [{ width: 40 }, { width: 30 }, { width: 10 }];

  const buffer = await wb.xlsx.writeBuffer();
  const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const filename = `アンケート_${sanitizeFilename(survey.title)}_${datePart()}.xlsx`;
  await saveBlob(blob, filename, `${survey.title} の回答（Excel）`);
}
