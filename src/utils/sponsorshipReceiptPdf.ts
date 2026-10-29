// 協賛金領収書の PDF をブラウザで作ってダウンロードする。
// 体裁は共有ドライブの「藤龍祭_協賛金領収書テンプレート.docx」（外部部門/協賛関連/協賛企業 領収書）と同じ:
// A4 縦・左右余白 25mm に、領収書番号・発行日（右寄せ）→ 表題 → 宛名（下線）→ 金額（下線）→ 但し書き →
// 受領日・受領方法 → 発行者（右寄せ）を並べる。各行の位置・大きさはテンプレートの値に合わせている。
// 文字は A4 300dpi のキャンバスに描いて JPEG で PDF に貼る（議事録 PDF と同じ方式。日本語フォントを PDF に
// 埋め込まずに済む）。書体は同梱のしっぽり明朝（public/fonts/mincho-fonts.css）を使い、端末による差をなくす。

// 発行者欄の固定文言（テンプレートと同じ。代表者の交代などで変わったらここを更新する）
const RECEIPT_ISSUER = {
  university: '高崎健康福祉大学',
  representative: 'シェカリ裕真',
  address: '群馬県高崎市中大類町37-1',
  phone: '027-352-1290',
};

export interface SponsorshipReceiptPdfInput {
  receiptNumber: string;  // 2026-021
  issuedDate: string;     // 'YYYY-MM-DD'
  recipient: string;      // 宛名
  honorific: string;      // 御中 / 様
  amount: number;
  receivedDate: string;   // 'YYYY-MM-DD'
  methodLabel: string;    // 振込 / 現金 / その他
  fiscalYear: number;     // 但し書きの年度
  eventName: string;      // 但し書きの行事名（藤龍祭）
  committeeName: string;  // 発行者の団体名（藤龍祭実行委員会）
}

const PAGE_W_MM = 210;
const PAGE_H_MM = 297;
const LEFT_MM = 25;
const RIGHT_MM = 185;
const CENTER_MM = (LEFT_MM + RIGHT_MM) / 2;
const PX_PER_MM = 300 / 25.4;
const MM_PER_PT = 25.4 / 72;
const FONT_FAMILY = '"Shippori Mincho", "Hiragino Mincho ProN", "Yu Mincho", "YuMincho", "MS Mincho", serif';
const MINCHO_CSS = '/fonts/mincho-fonts.css';

const formatJaDate = (s: string) => {
  const [y, m, d] = s.split('-').map(Number);
  return `${y}年${m}月${d}日`;
};

// しっぽり明朝（文字ごとに分割配信）を、領収書に使う文字の分だけ読み込む。読めなくても端末の明朝体で描く
async function loadMinchoFont(text: string) {
  try {
    if (!document.querySelector(`link[href="${MINCHO_CSS}"]`)) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = MINCHO_CSS;
      await new Promise<void>((resolve) => {
        link.onload = () => resolve();
        link.onerror = () => resolve();
        document.head.appendChild(link);
      });
    }
    await Promise.all([
      document.fonts.load('400 40px "Shippori Mincho"', text),
      document.fonts.load('700 40px "Shippori Mincho"', text),
    ]);
  } catch (error) {
    console.warn('[receipt] font load failed, falling back to system mincho:', error);
  }
}

type TextOptions = { bold?: boolean; align?: CanvasTextAlign; maxWidthMm?: number };

// y は文字の上下中央（mm）
function drawText(ctx: CanvasRenderingContext2D, text: string, xMm: number, yMm: number, sizePt: number, opts: TextOptions = {}) {
  let sizePx = sizePt * MM_PER_PT * PX_PER_MM;
  const font = (px: number) => `${opts.bold ? 700 : 400} ${px}px ${FONT_FAMILY}`;
  ctx.font = font(sizePx);
  if (opts.maxWidthMm) {
    // 長い宛名などは枠に収まるまで文字を小さくする
    const maxPx = opts.maxWidthMm * PX_PER_MM;
    const width = ctx.measureText(text).width;
    if (width > maxPx) {
      sizePx *= maxPx / width;
      ctx.font = font(sizePx);
    }
  }
  ctx.textAlign = opts.align || 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, xMm * PX_PER_MM, yMm * PX_PER_MM);
}

function drawRule(ctx: CanvasRenderingContext2D, yMm: number) {
  ctx.strokeStyle = '#777777';
  ctx.lineWidth = 0.75 * MM_PER_PT * PX_PER_MM;
  ctx.beginPath();
  ctx.moveTo(LEFT_MM * PX_PER_MM, yMm * PX_PER_MM);
  ctx.lineTo(RIGHT_MM * PX_PER_MM, yMm * PX_PER_MM);
  ctx.stroke();
}

function renderReceipt(input: SponsorshipReceiptPdfInput): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(PAGE_W_MM * PX_PER_MM);
  canvas.height = Math.round(PAGE_H_MM * PX_PER_MM);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas 2d context unavailable');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#000000';

  // 右上: 領収書番号・発行日（10pt）
  drawText(ctx, `領収書番号　${input.receiptNumber}`, RIGHT_MM, 29.4, 10, { align: 'right' });
  drawText(ctx, `発行日　${formatJaDate(input.issuedDate)}`, RIGHT_MM, 35.9, 10, { align: 'right' });

  // 表題（28pt 太字）
  drawText(ctx, '領　収　書', CENTER_MM, 49.6, 28, { bold: true, align: 'center' });

  // 宛名（17pt・下線）
  drawText(ctx, `　${input.recipient}　　${input.honorific}`, LEFT_MM, 67.2, 17, { maxWidthMm: RIGHT_MM - LEFT_MM });
  drawRule(ctx, 71.0);

  // 金額（23pt 太字・中央・下線）
  drawText(ctx, `金額　 ¥${input.amount.toLocaleString('ja-JP')}－`, CENTER_MM, 84.4, 23, { bold: true, align: 'center', maxWidthMm: RIGHT_MM - LEFT_MM });
  drawRule(ctx, 89.7);

  // 但し書き（12pt）
  drawText(ctx, `但し、${input.fiscalYear}年度　${input.eventName}協賛金として`, LEFT_MM, 101.2, 12, { maxWidthMm: RIGHT_MM - LEFT_MM });
  drawText(ctx, '上記の金額を確かに領収いたしました。', LEFT_MM, 110.9, 12);

  // 受領日（11pt）・受領方法（10pt）
  const valueX = LEFT_MM + 23.5;
  drawText(ctx, '受領日', LEFT_MM, 123.7, 11);
  drawText(ctx, formatJaDate(input.receivedDate), valueX, 123.7, 11);
  drawText(ctx, '受領方法', LEFT_MM, 132.3, 10);
  drawText(ctx, input.methodLabel, valueX, 132.3, 10);

  // 発行者（右寄せ）
  drawText(ctx, RECEIPT_ISSUER.university, RIGHT_MM, 145.3, 12, { align: 'right' });
  drawText(ctx, input.committeeName, RIGHT_MM, 152.7, 15, { bold: true, align: 'right' });
  drawText(ctx, '代表者名', RIGHT_MM - 62.6, 164.0, 11);
  drawText(ctx, `${RECEIPT_ISSUER.representative}　印`, RIGHT_MM, 164.0, 11, { align: 'right' });
  drawText(ctx, '所在地', RIGHT_MM - 55.2, 172.6, 10);
  drawText(ctx, RECEIPT_ISSUER.address, RIGHT_MM, 172.6, 10, { align: 'right' });
  drawText(ctx, '連絡先', RIGHT_MM - 55.2, 180.0, 10);
  drawText(ctx, RECEIPT_ISSUER.phone, RIGHT_MM, 180.0, 10, { align: 'right' });

  return canvas;
}

export async function downloadSponsorshipReceiptPdf(input: SponsorshipReceiptPdfInput) {
  // 描く文字だけフォントを読み込む（分割配信の断片のうち必要なものだけ取得される）
  const allText = [
    input.receiptNumber, input.issuedDate, input.recipient, input.honorific, String(input.amount),
    input.methodLabel, input.eventName, input.committeeName, ...Object.values(RECEIPT_ISSUER),
    '領収書番号発行日年月日金額¥－,但し、度協賛として上記の確かにいたしました。受領方法代表者名印所在地連絡先0123456789　',
  ].join('');
  const [{ default: jsPDF }] = await Promise.all([import('jspdf'), loadMinchoFont(allText)]);

  const canvas = renderReceipt(input);
  const pdf = new jsPDF({ unit: 'mm', format: 'a4', orientation: 'portrait' });
  pdf.setProperties({ title: `領収書 ${input.receiptNumber}` });
  pdf.addImage(canvas.toDataURL('image/jpeg', 0.92), 'JPEG', 0, 0, PAGE_W_MM, PAGE_H_MM);
  const blob = pdf.output('blob');

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  // 共有ドライブの「発行済領収書」と同じ名前: 宛名_協賛金領収書_番号.pdf
  a.download = `${input.recipient.replace(/[\\/:*?"<>|]/g, '_')}_協賛金領収書_${input.receiptNumber}.pdf`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
