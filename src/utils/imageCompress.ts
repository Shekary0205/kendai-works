/**
 * 画像を送る前に端末の中で小さくする。
 *
 * スマホで撮った写真は 1 枚 3〜5MB、4000px 前後あることが多く、そのまま保存すると
 * ボードを開くたびに毎回その大きさを読み込むことになり、表示まで 1〜2 秒かかる。
 * 画面に出す大きさ (最大でも 1600px 程度) に縮めて JPEG にし直すと、見た目はほぼ
 * 変わらずに 1 枚 200〜500KB 程度まで軽くなる。
 *
 * 縮められない画像 (GIF・SVG、端末が読めない形式など) や、縮めても軽くならない画像は
 * 元のファイルをそのまま返す。失敗しても投稿自体は止めない。
 */

export const MAX_IMAGE_EDGE = 1600;
export const JPEG_QUALITY = 0.82;
/** これより小さいファイルは縮めずにそのまま送る */
export const SKIP_BELOW_BYTES = 300 * 1024;

/** 長い辺を maxEdge に収めた大きさを返す (元が小さければそのまま) */
export function fitWithin(width: number, height: number, maxEdge: number = MAX_IMAGE_EDGE): { width: number; height: number } {
  if (width <= 0 || height <= 0) return { width, height };
  const longest = Math.max(width, height);
  if (longest <= maxEdge) return { width, height };
  const scale = maxEdge / longest;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** 縮める対象にするかどうか (動く GIF や SVG は形が崩れるので対象外) */
export function shouldCompress(file: { type: string; size: number }, skipBelowBytes: number = SKIP_BELOW_BYTES): boolean {
  if (!file.type.startsWith('image/')) return false;
  if (file.type === 'image/gif' || file.type === 'image/svg+xml') return false;
  return file.size >= skipBelowBytes;
}

/** 縮め方。用途ごとに大きさ・画質を変える */
export type CompressOptions = {
  /** 長い辺の上限 (px) */
  maxEdge?: number;
  /** JPEG の画質 (0〜1) */
  quality?: number;
  /** これより小さいファイルは縮めない (byte) */
  skipBelowBytes?: number;
};

/** ボード・議事録の写真: 画面いっぱいに見ても粗くない大きさ */
export const PHOTO_OPTIONS: CompressOptions = { maxEdge: MAX_IMAGE_EDGE, quality: JPEG_QUALITY, skipBelowBytes: SKIP_BELOW_BYTES };
/** プロフィール画像: 丸いアイコン (大きくても 100px 程度) でしか出さないので小さくてよい */
export const AVATAR_OPTIONS: CompressOptions = { maxEdge: 512, quality: 0.85, skipBelowBytes: 60 * 1024 };
/** 領収書: 細かい文字や金額が読めるよう、写真より少し大きく・画質も高めに残す */
export const RECEIPT_OPTIONS: CompressOptions = { maxEdge: 2000, quality: 0.85, skipBelowBytes: SKIP_BELOW_BYTES };

function loadImage(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('image decode failed')); };
    img.src = url;
  });
}

function toJpegName(name: string): string {
  const base = name.replace(/\.[^./\\]+$/, '') || 'image';
  return `${base}.jpg`;
}

export async function compressImage(file: File, options: CompressOptions = PHOTO_OPTIONS): Promise<File> {
  const maxEdge = options.maxEdge ?? MAX_IMAGE_EDGE;
  const quality = options.quality ?? JPEG_QUALITY;
  if (!shouldCompress(file, options.skipBelowBytes ?? SKIP_BELOW_BYTES)) return file;
  try {
    // 写真の向き (縦横) は、いまのブラウザでは描画時に自動で反映される
    const img = await loadImage(file);
    const { width, height } = fitWithin(img.naturalWidth, img.naturalHeight, maxEdge);
    if (!width || !height) return file;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;
    // 透明部分のある PNG が黒くならないよう白で塗ってから描く
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    const blob: Blob | null = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], toJpegName(file.name), { type: 'image/jpeg', lastModified: Date.now() });
  } catch (e) {
    console.warn('[imageCompress] 縮小できなかったため元の画像を送ります:', e);
    return file;
  }
}

export function compressImages(files: File[], options: CompressOptions = PHOTO_OPTIONS): Promise<File[]> {
  return Promise.all(files.map(f => compressImage(f, options)));
}
