/**
 * 出席状況Excelテンプレート生成スクリプト
 * 実行: node scripts/build_attendance_template.mjs
 * 出力先: public/attendance_template.xlsx
 *
 * テンプレートのプレースホルダー:
 *  A1  : {{TITLE}}     ← イベント名（例: 〇〇会議）
 *  A2  : {{DATE}}      ← 日時（例: 2026年5月1日 09:00〜10:00）
 *  A3  : {{ORG}}       ← 団体名
 *  A4  : {{SUMMARY}}   ← 出席X名 / 欠席Y名 / 計Z名
 *  A6:D6: ヘッダー（No / 名前 / 出欠 / 出席時刻）
 *  7行目以降: データ行（プレースホルダーなし、コードから addRow で挿入）
 */
import ExcelJS from 'exceljs';
import { fileURLToPath } from 'url';
import path from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const outPath = path.join(__dirname, '..', 'public', 'attendance_template.xlsx');

const wb = new ExcelJS.Workbook();
wb.creator = 'KENDAI WORKS';
wb.created = new Date();
const ws = wb.addWorksheet('出席状況');

// 列幅
ws.columns = [
  { width: 6 },   // No
  { width: 24 },  // 名前
  { width: 12 },  // 出欠
  { width: 18 },  // 出席時刻
];

// A1: タイトル
const title = ws.getCell('A1');
title.value = '{{TITLE}}';
title.font = { size: 14, bold: true };
title.alignment = { vertical: 'middle', horizontal: 'center' };
ws.mergeCells('A1:D1');
ws.getRow(1).height = 26;

// A2: 日時
const dateCell = ws.getCell('A2');
dateCell.value = '{{DATE}}';
dateCell.font = { size: 11 };
ws.mergeCells('A2:D2');

// A3: 団体名
const orgCell = ws.getCell('A3');
orgCell.value = '{{ORG}}';
orgCell.font = { size: 11 };
ws.mergeCells('A3:D3');

// A4: サマリー
const summaryCell = ws.getCell('A4');
summaryCell.value = '{{SUMMARY}}';
summaryCell.font = { size: 11, color: { argb: 'FF555555' } };
ws.mergeCells('A4:D4');

// 5行目は空白行
ws.getRow(5).height = 6;

// A6:D6: ヘッダー
const headerRow = ws.getRow(6);
headerRow.values = ['No', '名前', '出欠', '出席時刻'];
headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
headerRow.alignment = { vertical: 'middle', horizontal: 'center' };
headerRow.height = 22;
['A6', 'B6', 'C6', 'D6'].forEach((addr) => {
  const cell = ws.getCell(addr);
  cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4F46E5' } };
  cell.border = {
    top: { style: 'thin', color: { argb: 'FFCCCCCC' } },
    bottom: { style: 'thin', color: { argb: 'FFCCCCCC' } },
    left: { style: 'thin', color: { argb: 'FFCCCCCC' } },
    right: { style: 'thin', color: { argb: 'FFCCCCCC' } },
  };
});

// テンプレートを保存
await wb.xlsx.writeFile(outPath);
console.log(`✅ Template generated: ${outPath}`);
