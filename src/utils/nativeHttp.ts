/**
 * ネイティブHTTPユーティリティ
 *
 * CapacitorHttpプラグインを使ってネイティブ層でHTTPリクエストを実行するためのラッパー。
 * WebViewのCORS制約・認証フローの問題を完全に回避できる。
 *
 * 使い方:
 *  - capacitor.config.ts で `CapacitorHttp.enabled = true` にしておけば
 *    通常の fetch() / XMLHttpRequest が自動的にネイティブ層へ転送される
 *  - 透過パッチで動作しないケース（高度なfetchオプション等）では、
 *    nativeFetch() を直接使うこともできる
 */

import { Capacitor, CapacitorHttp } from '@capacitor/core';

// ネイティブアプリ環境（Capacitor）かどうか
export function isNativeApp(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (Capacitor && typeof Capacitor.isNativePlatform === 'function') {
      return Capacitor.isNativePlatform();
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
 * CapacitorHttp 経由で fetch 互換のリクエストを実行
 * Web 環境では通常の fetch() を使う
 */
export async function nativeFetch(
  input: string | URL | Request,
  init?: RequestInit
): Promise<Response> {
  if (!isNativeApp()) {
    return fetch(input, init);
  }

  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();

  // ヘッダーを通常のオブジェクトに変換
  const headers: Record<string, string> = {};
  if (init?.headers) {
    if (init.headers instanceof Headers) {
      init.headers.forEach((value, key) => { headers[key] = value; });
    } else if (Array.isArray(init.headers)) {
      for (const [k, v] of init.headers) headers[k] = v;
    } else {
      Object.assign(headers, init.headers);
    }
  } else if (input instanceof Request) {
    input.headers.forEach((value, key) => { headers[key] = value; });
  }

  // ボディの処理
  let data: any = undefined;
  if (init?.body !== undefined && init.body !== null) {
    if (typeof init.body === 'string') {
      data = init.body;
    } else if (init.body instanceof FormData) {
      // FormDataはCapacitorHttpで完全サポートされていないので警告
      console.warn('[nativeFetch] FormData detected, falling back to fetch()');
      return fetch(input, init);
    } else if (init.body instanceof ArrayBuffer || ArrayBuffer.isView(init.body)) {
      // バイナリデータはCapacitorHttpで扱いにくいのでフォールバック
      return fetch(input, init);
    } else {
      data = init.body;
    }
  }

  try {
    const response = await CapacitorHttp.request({
      url,
      method: method as any,
      headers,
      data,
      // レスポンスタイプは自動判定
      responseType: 'json',
    });

    // CapacitorHttpの結果をfetchのResponse互換に変換
    let bodyText: string;
    if (typeof response.data === 'string') {
      bodyText = response.data;
    } else if (response.data === undefined || response.data === null) {
      bodyText = '';
    } else {
      bodyText = JSON.stringify(response.data);
    }

    return new Response(bodyText, {
      status: response.status,
      statusText: '',
      headers: new Headers(response.headers || {}),
    });
  } catch (error: any) {
    console.error('[nativeFetch] error:', error);
    throw error;
  }
}
