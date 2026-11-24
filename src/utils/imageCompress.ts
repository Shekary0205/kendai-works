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
export function shouldCompress(file: { type: string; size: number }): boolean {
  if (!file.type.startsWith('image/')) return false;
  if (file.type === 'image/gif' || file.type === 'image/svg+xml') return false;
  return file.size >= SKIP_BELOW_BYTES;
}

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

export type CompressOptions = { maxEdge?: number; quality?: number };

/** 用途ごとの縮め方。領収書は金額や店名の細かい文字が読めるよう、大きめ・高画質に残す */
export const COMPRESS_PRESETS = {
  photo: { maxEdge: MAX_IMAGE_EDGE, quality: JPEG_QUALITY },
  avatar: { maxEdge: 512, quality: 0.85 },
  receipt: { maxEdge: 2400, quality: 0.88 },
} satisfies Record<string, Required<CompressOptions>>;

export async function compressImage(file: File, opts: CompressOptions = {}): Promise<File> {
  if (!shouldCompress(file)) return file;
  const maxEdge = opts.maxEdge ?? MAX_IMAGE_EDGE;
  const quality = opts.quality ?? JPEG_QUALITY;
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

export function compressImages(files: File[], opts: CompressOptions = {}): Promise<File[]> {
  return Promise.all(files.map(f => compressImage(f, opts)));
}
