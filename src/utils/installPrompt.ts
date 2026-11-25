/**
 * 「ホーム画面に追加」(PWA のインストール) の手助け。
 *
 * - Android・PC の Chrome / Edge などは、ブラウザが beforeinstallprompt を出したときに
 *   それを取っておけば、ボタンからインストールの確認を出せる。イベントは画面を開いて
 *   すぐ届くことがあるので、main.tsx で React より先に startInstallPromptCapture() を呼ぶ。
 * - iPhone・iPad の Safari にはこの仕組みが無いので、共有ボタンからの手順を案内する。
 * - すでにホーム画面から開いている(standalone)ときや Android アプリの中では使わない。
 */
import { useEffect, useState } from 'react';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform?: string }>;
}

let deferred: BeforeInstallPromptEvent | null = null;
let installedNow = false;
let started = false;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((fn) => fn());

export function startInstallPromptCapture() {
  if (started || typeof window === 'undefined') return;
  started = true;
  window.addEventListener('beforeinstallprompt', (e) => {
    // ブラウザが自分で出す小さな案内は出さず、設定のボタンから出す
    e.preventDefault();
    deferred = e as BeforeInstallPromptEvent;
    notify();
  });
  window.addEventListener('appinstalled', () => {
    deferred = null;
    installedNow = true;
    notify();
  });
}

/** 案内の出し分けに使う端末の種類 */
export type InstallPlatform = 'native' | 'standalone' | 'ios' | 'android' | 'desktop';

export interface PlatformInput {
  userAgent: string;
  maxTouchPoints: number;
  standalone: boolean;
  native: boolean;
}

/** 端末の種類を判定する(テストしやすいよう、値を受け取るだけの関数) */
export function detectInstallPlatform(p: PlatformInput): InstallPlatform {
  if (p.native) return 'native';
  if (p.standalone) return 'standalone';
  const ua = p.userAgent;
  // iPadOS 13 以降の Safari は Mac と同じ UA を名乗るので、タッチの有無で見分ける
  if (/iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && p.maxTouchPoints > 1)) return 'ios';
  if (/Android/i.test(ua)) return 'android';
  return 'desktop';
}

function isNative(): boolean {
  const c = (window as any).Capacitor;
  return !!(c && (
    (typeof c.isNativePlatform === 'function' && c.isNativePlatform()) ||
    c.platform === 'android' || c.platform === 'ios'
  ));
}

function isStandalone(): boolean {
  try {
    if ((window.navigator as any).standalone === true) return true;
    return ['standalone', 'fullscreen', 'minimal-ui', 'window-controls-overlay']
      .some((m) => window.matchMedia?.(`(display-mode: ${m})`).matches);
  } catch {
    return false;
  }
}

export function currentInstallPlatform(): InstallPlatform {
  if (typeof window === 'undefined') return 'desktop';
  return detectInstallPlatform({
    userAgent: navigator.userAgent || '',
    maxTouchPoints: navigator.maxTouchPoints || 0,
    standalone: isStandalone(),
    native: isNative(),
  });
}

/**
 * 取っておいたインストールの確認を出す。
 * 戻り値: 'accepted' 追加された / 'dismissed' 閉じられた / 'unavailable' 確認を出せない
 */
export async function promptInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
  const ev = deferred;
  if (!ev) return 'unavailable';
  // 1つのイベントで確認を出せるのは1回だけ
  deferred = null;
  notify();
  try {
    await ev.prompt();
    const choice = await ev.userChoice;
    if (choice.outcome === 'accepted') { installedNow = true; notify(); }
    return choice.outcome;
  } catch {
    return 'unavailable';
  }
}

export interface InstallState {
  platform: InstallPlatform;
  /** ボタンからインストールの確認を出せる */
  canPrompt: boolean;
  /** この画面を開いている間に追加された */
  installed: boolean;
}

export function useInstallPrompt(): InstallState {
  const read = (): InstallState => ({ platform: currentInstallPlatform(), canPrompt: !!deferred, installed: installedNow });
  const [state, setState] = useState<InstallState>(read);
  useEffect(() => {
    const fn = () => setState(read());
    listeners.add(fn);
    fn();
    return () => { listeners.delete(fn); };
  }, []);
  return state;
}
