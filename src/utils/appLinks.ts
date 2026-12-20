/**
 * アプリ (iPhone・Android) が招待リンクなどのサイトの URL で開かれたときに、その画面を開く。
 *
 * サイトの URL (https://kendai-works.vercel.app/join/<token> など) をタップすると、
 * アプリが入っていれば OS がアプリを起こす (Android の App Links、iPhone の Universal Links。
 * 受け取る道は AndroidManifest.xml・App.entitlements と public/.well-known/ の2ファイルで決めている)。
 * ただし Capacitor は受け取った URL を WebView に読み込まないので、ここでその URL へ移る。
 *  - 起動していなかったとき: App.getLaunchUrl() で受け取る
 *  - 起動中だったとき: appUrlOpen で受け取る
 * 移った先の画面 (App.tsx) が招待を読み取り、URL を / に戻す。
 */

import { parseOpenUrl, queueNotificationTap } from './notificationTarget';

/** 起動時の URL は同じ起動のあいだ何度読んでも同じものが返るので、1回移ったら覚えておく (読み込み直しの繰り返しを防ぐ) */
const HANDLED_KEY = 'kw-handled-launch-url';

/** このサイトの URL で、今開いている URL と違うときだけ移り先として返す */
export function appLinkTarget(url: string | undefined | null, current: string = window.location.href): string | null {
  if (!url) return null;
  let u: URL;
  let cur: URL;
  try { u = new URL(url); cur = new URL(current); } catch { return null; }
  if (u.protocol !== 'https:' || u.host !== cur.host) return null;
  if (u.pathname === '/' && !u.search) return null; // トップを開いただけなら、今の画面のままでよい
  if (u.href === cur.href) return null;
  return u.href;
}

/**
 * 受け取りの準備をし、起動時の URL があればそこへ移る。
 * 移るとき (読み込み直しになるので画面を描かなくてよい) は true を返す
 */
export async function setupAppLinkListeners(): Promise<boolean> {
  const cap = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  if (typeof cap?.isNativePlatform !== 'function' || !cap.isNativePlatform()) return false;
  const { App } = await import('@capacitor/app');

  App.addListener('appUrlOpen', ({ url }) => {
    const target = appLinkTarget(url);
    if (!target) return;
    // 通知のリンク (/open/) は読み込み直さずに、その場で画面を開く (読み込み直すと1秒ほどかかる)
    const tap = parseOpenUrl(target);
    if (tap) { queueNotificationTap(tap); return; }
    try { sessionStorage.setItem(HANDLED_KEY, url); } catch { /* noop */ }
    window.location.href = target;
  }).catch(() => {});

  try {
    // 起動を待たせすぎないよう、すぐ返らなければ見送る
    const launch = await Promise.race([
      App.getLaunchUrl(),
      new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 800)),
    ]);
    const url = launch?.url;
    let handled: string | null = null;
    try { handled = sessionStorage.getItem(HANDLED_KEY); } catch { /* noop */ }
    if (!url || url === handled) return false;
    const target = appLinkTarget(url);
    if (!target) return false;
    try { sessionStorage.setItem(HANDLED_KEY, url); } catch { /* noop */ }
    // 通知のリンク (/open/) で起動したときは、読み込み直さずに預けて、そのまま描く
    const tap = parseOpenUrl(target);
    if (tap) { queueNotificationTap(tap); return false; }
    window.location.replace(target);
    return true;
  } catch { /* 取れなければ、ふだんどおり起動する */ }
  return false;
}
