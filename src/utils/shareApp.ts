/**
 * 設定の「KENDAI WORKSのリンクを共有」: アプリそのもののURLと短い紹介文を人に送る。
 * (団体への招待コード・招待リンクとは別。こちらは団体に入る力を持たない)
 *
 * - 共有メニュー: アプリ (Android・iPhone) の中は @capacitor/share、ブラウザは Web Share API。
 *   どちらも無いブラウザ(PC の一部など)では「共有する」を出さない。
 * - LINE: line.me の共有用URLを開く(LINE が入っていれば LINE で送り先を選べる)。
 * - Play 版は内部テスト中で一般公開していないので、ストアのリンクではなく本番サイトを送る。
 */
import { isNativeApp } from './nativePushNotification';

export const APP_URL = 'https://kendai-works.vercel.app';
export const APP_SHARE_TITLE = 'KENDAI WORKS';
export const APP_SHARE_TEXT =
  '学生団体の予定・出席・会計・議事録をまとめて管理できるアプリ「KENDAI WORKS」です。スマホでもパソコンでも、ブラウザからすぐ使えます。';

/** 紹介文とURLを1つにした文(LINE用) */
export const APP_SHARE_MESSAGE = `${APP_SHARE_TEXT}\n${APP_URL}`;

export function lineShareUrl(): string {
  return `https://line.me/R/share?text=${encodeURIComponent(APP_SHARE_MESSAGE)}`;
}

/** 端末の共有メニューを出せるか */
export function canShareApp(): boolean {
  if (isNativeApp()) return true;
  return typeof navigator !== 'undefined' && typeof navigator.share === 'function';
}

/** 共有メニューに渡す中身 */
export interface ShareContent {
  title?: string;
  text?: string;
  url?: string;
}

/**
 * 端末の共有メニュー (iPhone の共有シート・Android の共有) を開く。
 * 'shared' 送った / 'cancelled' 閉じた / 'unavailable' 出せない
 */
export async function shareContent(data: ShareContent, dialogTitle = '共有'): Promise<'shared' | 'cancelled' | 'unavailable'> {
  if (isNativeApp()) {
    try {
      const m: any = await import('@capacitor/share');
      if (m?.Share?.share) {
        await m.Share.share({ ...data, dialogTitle });
        return 'shared';
      }
    } catch (e: any) {
      // 閉じたときもエラーになる
      if (/cancel/i.test(String(e?.message ?? e))) return 'cancelled';
    }
  }
  if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    try {
      await navigator.share(data);
      return 'shared';
    } catch (e: any) {
      if (e?.name === 'AbortError') return 'cancelled';
      return 'unavailable';
    }
  }
  return 'unavailable';
}

/** 共有メニューを開く。'shared' 送った / 'cancelled' 閉じた / 'unavailable' 出せない */
export function shareApp(): Promise<'shared' | 'cancelled' | 'unavailable'> {
  return shareContent({ title: APP_SHARE_TITLE, text: APP_SHARE_TEXT, url: APP_URL }, 'KENDAI WORKSのリンクを共有');
}

/** 外のページ(LINE)を開く。Android アプリの中はアプリ内ブラウザに任せる */
export async function openLineShare(): Promise<void> {
  const url = lineShareUrl();
  if (isNativeApp()) {
    try {
      const m: any = await import('@capacitor/browser');
      if (m?.Browser?.open) { await m.Browser.open({ url }); return; }
    } catch { /* 下へ */ }
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}
