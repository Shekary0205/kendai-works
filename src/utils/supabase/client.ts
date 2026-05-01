import { createClient as createSupabaseClient } from '@supabase/supabase-js'
import { Capacitor } from '@capacitor/core'
import { Preferences } from '@capacitor/preferences'
import { projectId, publicAnonKey } from './info'

// ネイティブアプリ環境（Capacitor）かどうかを判定
function isNativePlatform(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (Capacitor && typeof Capacitor.isNativePlatform === 'function' && Capacitor.isNativePlatform()) {
      return true;
    }
  } catch {}
  const w = window as any;
  if (w.Capacitor) {
    const platform =
      (typeof w.Capacitor.getPlatform === 'function' && w.Capacitor.getPlatform()) ||
      w.Capacitor.platform;
    if (platform === 'android' || platform === 'ios') return true;
  }
  return /CapacitorWebView|KendaiWorksApp/i.test(navigator.userAgent || '');
}

/**
 * Capacitor Preferences + localStorage の二重永続化ストレージ
 * - 読み込み: メモリキャッシュ → localStorage の順で同期取得
 * - 書き込み: メモリ + localStorage + Preferences (非同期)
 * - 起動時に hydrate() で Preferences → localStorage へ復元する
 */
class HybridStorage {
  private cache: Record<string, string | null> = {};
  private hydrated = false;

  async hydrate(): Promise<void> {
    if (this.hydrated) return;
    try {
      const { keys } = await Preferences.keys();
      for (const key of keys) {
        const { value } = await Preferences.get({ key });
        if (value !== null) {
          this.cache[key] = value;
          try { window.localStorage.setItem(key, value); } catch {}
        }
      }
    } catch (e) {
      console.warn('[storage] hydrate failed:', e);
    }
    this.hydrated = true;
  }

  getItem(key: string): string | null {
    if (key in this.cache) return this.cache[key];
    try {
      const v = window.localStorage.getItem(key);
      this.cache[key] = v;
      return v;
    } catch {
      return null;
    }
  }

  setItem(key: string, value: string): void {
    this.cache[key] = value;
    try { window.localStorage.setItem(key, value); } catch {}
    Preferences.set({ key, value }).catch(() => {});
  }

  removeItem(key: string): void {
    this.cache[key] = null;
    try { window.localStorage.removeItem(key); } catch {}
    Preferences.remove({ key }).catch(() => {});
  }
}

let supabaseClient: ReturnType<typeof createSupabaseClient> | null = null;
let storage: HybridStorage | null = null;
let hydratePromise: Promise<void> | null = null;

// 起動直後に Preferences から localStorage へ復元を開始する
export function initSupabaseStorage(): Promise<void> {
  if (!isNativePlatform()) return Promise.resolve();
  if (!storage) storage = new HybridStorage();
  if (!hydratePromise) hydratePromise = storage.hydrate();
  return hydratePromise;
}

export function createClient() {
  if (!supabaseClient) {
    const isNative = isNativePlatform();
    if (isNative && !storage) storage = new HybridStorage();

    supabaseClient = createSupabaseClient(
      `https://${projectId}.supabase.co`,
      publicAnonKey,
      {
        auth: {
          // ネイティブはハイブリッドストレージ、Webは標準のlocalStorage
          storage: isNative ? (storage as any) : undefined,
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: !isNative, // ネイティブはURL経由のセッション検出無効
          flowType: 'pkce',
        },
      }
    );
  }
  return supabaseClient;
}
