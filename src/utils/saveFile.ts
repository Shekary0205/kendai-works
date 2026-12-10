/**
 * ファイルを端末に保存する・人に送る (アプリ全体の共通部品)。
 *
 * - ブラウザ: 保存は <a download>。送るは Web Share API のファイル共有 (共有シート)。
 * - Android アプリ (Capacitor の WebView): WebView は <a download> を受け付けず、押しても何も起きない。
 *   そのため保存は @capacitor/filesystem で端末の「Documents/KENDAI WORKS」に書き込み、
 *   書けない端末 (Android 10 以前など) では共有シートを開いて保存先を選んでもらう。
 *   送るは一時フォルダに書いてから @capacitor/share の共有シートに渡す。
 *   どちらもアプリに入っている部品だけで動くので、アプリの作り直しは要らない。
 */
import { isNativeApp } from './nativePushNotification';

export type SaveResult =
  /** 保存した (ブラウザのダウンロード、またはアプリの Documents) */
  | { kind: 'saved'; where?: string }
  /** 共有シートで保存先を選んでもらった */
  | { kind: 'shared' }
  | { kind: 'cancelled' };

export type ShareResult = 'shared' | 'cancelled' | 'unsupported' | 'retry';

/** ファイル名に使えない文字を置き換える */
export function safeFileName(name: string): string {
  const s = (name || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
  return s || 'file';
}

const isCancel = (e: any) => /cancel/i.test(String(e?.message ?? e ?? '')) || e?.name === 'AbortError';

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const r = String(reader.result || '');
      const i = r.indexOf(',');
      resolve(i >= 0 ? r.substring(i + 1) : r);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/** iPhone アプリ (Capacitor の iOS) として開いているか */
function isIosApp(): boolean {
  try {
    const c = (window as unknown as { Capacitor?: { getPlatform?: () => string } }).Capacitor;
    return typeof c?.getPlatform === 'function' && c.getPlatform() === 'ios';
  } catch { return false; }
}

/** 名前の最後に (2) などを付ける */
function numbered(name: string, n: number): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
}

async function nativeShareFile(blob: Blob, name: string, dialogTitle: string): Promise<'shared' | 'cancelled'> {
  const [{ Filesystem, Directory }, { Share }] = await Promise.all([
    import('@capacitor/filesystem'), import('@capacitor/share'),
  ]);
  const data = await blobToBase64(blob);
  const written = await Filesystem.writeFile({ path: `share/${name}`, data, directory: Directory.Cache, recursive: true });
  try {
    await Share.share({ title: name, files: [written.uri], dialogTitle });
  } catch (e) {
    if (isCancel(e)) return 'cancelled';
    throw e;
  }
  return 'shared';
}

/** 端末に保存する */
export async function saveFile(blob: Blob, filename: string): Promise<SaveResult> {
  const name = safeFileName(filename);
  if (isNativeApp() && isIosApp()) {
    // iPhone アプリでは、アプリの中に保存しても「ファイル」アプリから見えない。
    // 共有の画面を開き、「"ファイル"に保存」や送り先を利用者に選んでもらう
    const r = await nativeShareFile(blob, name, 'ファイルを保存');
    return r === 'shared' ? { kind: 'shared' } : { kind: 'cancelled' };
  }
  if (isNativeApp()) {
    const FOLDER = 'KENDAI WORKS';
    try {
      const [{ Filesystem, Directory }] = await Promise.all([import('@capacitor/filesystem')]);
      const data = await blobToBase64(blob);
      // 同じ名前があると書けない端末があるので、(2) (3) … と名前を変えて試す
      let lastErr: unknown = null;
      for (let n = 1; n <= 5; n++) {
        const target = n === 1 ? name : numbered(name, n);
        try {
          await Filesystem.writeFile({ path: `${FOLDER}/${target}`, data, directory: Directory.Documents, recursive: true });
          return { kind: 'saved', where: `Documents/${FOLDER}` };
        } catch (e) {
          lastErr = e;
          if (!/exist/i.test(String((e as any)?.message ?? e))) break;
        }
      }
      throw lastErr;
    } catch (e) {
      console.warn('[saveFile] Documents に書けなかったので共有シートを開きます', e);
    }
    const r = await nativeShareFile(blob, name, 'ファイルを保存');
    return r === 'shared' ? { kind: 'shared' } : { kind: 'cancelled' };
  }
  // 中身をページとして開かせないよう、種類は「ただのデータ」にして渡す
  const url = URL.createObjectURL(new Blob([blob], { type: 'application/octet-stream' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return { kind: 'saved' };
}

/**
 * ブラウザが「さっき押された」とみなさなくなったか (読み込みに数秒かかったあと)。
 * アプリ (WebView) と、この仕組みを持たないブラウザでは false。
 */
export function needsFreshTap(): boolean {
  if (isNativeApp() || typeof navigator === 'undefined') return false;
  const ua = (navigator as any).userActivation;
  return !!ua && ua.isActive === false;
}

/** 保存できたことを知らせる文 (ブラウザはダウンロードの表示が出るので null) */
export function savedMessage(r: SaveResult): string | null {
  if (r.kind === 'saved' && r.where) return `端末の「${r.where}」に保存しました`;
  return null;
}

/** このファイルをブラウザの共有シートに渡せるか (Android の Chrome は Word・Excel などを受け付けない) */
export function canShareThisFile(blob: Blob, filename: string, type?: string): boolean {
  if (isNativeApp()) return true;
  if (typeof navigator === 'undefined' || typeof navigator.canShare !== 'function') return false;
  try {
    const file = new File([blob], safeFileName(filename), { type: type || blob.type || 'application/octet-stream' });
    return navigator.canShare({ files: [file] });
  } catch {
    return false;
  }
}

/**
 * ファイルそのものを共有シートで送る (LINE など。受け取る人はアプリに登録していなくてよい)。
 * 'retry' = 読み込みに時間がかかり、ブラウザが「押した直後」とみなさなかった (もう一度押せば開ける)
 */
export async function shareFile(blob: Blob, filename: string, type?: string): Promise<ShareResult> {
  const name = safeFileName(filename);
  if (isNativeApp()) {
    return nativeShareFile(blob, name, 'ファイルを共有');
  }
  if (!canShareThisFile(blob, name, type)) return 'unsupported';
  const file = new File([blob], name, { type: type || blob.type || 'application/octet-stream' });
  // 押した直後のまま断られたなら、もう一度押しても同じなので「送れない」とする (同じ案内がくり返し出ないように)
  const ua = (navigator as any).userActivation;
  const wasActive = !!ua && ua.isActive === true;
  try {
    await navigator.share({ files: [file], title: name });
    return 'shared';
  } catch (e: any) {
    if (e?.name === 'AbortError') return 'cancelled';
    if (e?.name === 'NotAllowedError') return wasActive ? 'unsupported' : 'retry';
    throw e;
  }
}
