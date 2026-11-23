/**
 * ネイティブプッシュ通知ユーティリティ (Capacitor)
 *
 * Androidネイティブアプリで動作する場合に使用。
 * Firebase Cloud Messaging (FCM) 経由でプッシュ通知を受信し、
 * ネイティブの通知センターに表示します。
 */

import { Capacitor } from '@capacitor/core';
import { PushNotifications, PushNotificationSchema, ActionPerformed, Token } from '@capacitor/push-notifications';
import { createClient } from './supabase/client';
import { projectId } from './supabase/info';

/**
 * Capacitorネイティブ環境で動作しているかチェック
 * シンプルかつ確実な検出: window.Capacitor の存在確認
 */
export function isNativeApp(): boolean {
  if (typeof window === 'undefined') return false;

  const w = window as any;

  // 1. Capacitor 公式 API
  try {
    if (Capacitor && typeof Capacitor.isNativePlatform === 'function' && Capacitor.isNativePlatform()) {
      return true;
    }
  } catch {}

  // 2. window.Capacitor が注入されているならネイティブ
  // 通常のブラウザには window.Capacitor が存在しないため、これだけで判定可能
  if (w.Capacitor) {
    // 念のため platform もチェック (web の場合は除外)
    const platform =
      (typeof w.Capacitor.getPlatform === 'function' && w.Capacitor.getPlatform()) ||
      w.Capacitor.platform;
    if (!platform || platform === 'web') {
      // window.Capacitor は存在するが platform=web の場合
      // → ブラウザ環境(Capacitor.js を読み込んでいるWebサイト)
      // → ネイティブではない
      return false;
    }
    return true;
  }

  // 3. ユーザーエージェントによる検出（フォールバック）
  const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
  if (/CapacitorWebView|KendaiWorksApp/i.test(ua)) return true;

  return false;
}

// アプリ起動時に1回だけリスナーをセットアップする（ユーザーIDなしでもOK）
let listenersInitialized = false;
let pendingUserId: string | null = null;

/**
 * アプリ起動時にFCMリスナーをセットアップする
 * userId は後から setNativePushUserId() で設定可能
 */
export async function setupNativePushListeners(): Promise<void> {
  if (!isNativeApp()) return;
  if (listenersInitialized) return;
  listenersInitialized = true;

  try {
    // 既存のリスナーをクリア（重複防止）
    await PushNotifications.removeAllListeners();

    // FCMトークン受信時：保存待ちのuserIdがあればすぐ保存、なければキャッシュ
    let cachedToken: string | null = null;
    PushNotifications.addListener('registration', async (token: Token) => {
      console.log('[Native Push] FCM token received:', token.value.substring(0, 20) + '...');
      cachedToken = token.value;
      if (pendingUserId) {
        await saveFCMTokenToServer(token.value, pendingUserId);
      }
    });

    PushNotifications.addListener('registrationError', (err) => {
      console.error('[Native Push] Registration error:', err);
    });

    // フォアグラウンド受信
    PushNotifications.addListener('pushNotificationReceived', (notification: PushNotificationSchema) => {
      console.log('[Native Push] Notification received (foreground):', notification);
    });

    // 通知タップ時：ディープリンク処理
    // sessionStorage に保存して、App.tsx が確実に読み取れるようにする
    // （React マウントとリスナー登録のタイミング問題を回避）
    PushNotifications.addListener('pushNotificationActionPerformed', (action: ActionPerformed) => {
      console.log('[Native Push] Notification tapped:', JSON.stringify(action.notification));
      const data = action.notification.data || {};
      if (data?.link) {
        try {
          // sessionStorage に格納（React マウント後に必ず読まれる）
          sessionStorage.setItem('pendingNotification', JSON.stringify({
            link: data.link,
            organizationId: data.organizationId || null,
            timestamp: Date.now(),
          }));
        } catch (e) {
          console.warn('[Native Push] Failed to save pending notification:', e);
        }

        // 既にReactが起動済みならイベントも発火（即時処理用）
        try {
          window.dispatchEvent(new CustomEvent('native-push-navigate', { detail: data }));
        } catch {}
      }
    });

    // userId がセットされている＆権限が granted なら register を発火
    const status = await PushNotifications.checkPermissions();
    if (status.receive === 'granted') {
      await PushNotifications.register();
    }

    // tokenをキャッシュしておいて、後でuserIdが来たら保存
    (window as any).__cachedFCMToken = () => cachedToken;
  } catch (e) {
    console.error('[Native Push] Setup listeners failed:', e);
  }
}

/**
 * userId をセット（ログイン時に呼ぶ）
 * 既にFCMトークン取得済みなら即座にサーバー保存
 */
export async function setNativePushUserId(userId: string): Promise<void> {
  if (!isNativeApp()) return;
  pendingUserId = userId;

  // 既にtokenがキャッシュされていれば即座に保存
  const getCachedToken = (window as any).__cachedFCMToken;
  if (typeof getCachedToken === 'function') {
    const token = getCachedToken();
    if (token) {
      await saveFCMTokenToServer(token, userId);
    }
  }

  // 権限あり＆未登録なら登録を試行
  try {
    const status = await PushNotifications.checkPermissions();
    if (status.receive === 'granted') {
      await PushNotifications.register();
    }
  } catch {}
}

/**
 * ネイティブプッシュ通知を初期化＆FCMトークンをサーバーに登録（既存呼び出し互換）
 */
export async function initializeNativePushNotifications(userId: string): Promise<boolean> {
  if (!isNativeApp()) {
    return false;
  }

  try {
    // リスナーをセットアップ（重複しても1回しか動かない）
    await setupNativePushListeners();
    pendingUserId = userId;

    // 通知許可をリクエスト
    const permStatus = await PushNotifications.checkPermissions();
    let permission = permStatus.receive;

    if (permission === 'prompt' || permission === 'prompt-with-rationale') {
      const result = await PushNotifications.requestPermissions();
      permission = result.receive;
    }

    if (permission !== 'granted') {
      console.warn('[Native Push] Permission denied');
      return false;
    }

    // 登録（FCMトークン取得トリガー）
    await PushNotifications.register();
    return true;
  } catch (error) {
    console.error('[Native Push] Initialization failed:', error);
    return false;
  }
}

/**
 * FCMトークンをサーバーに保存
 */
async function saveFCMTokenToServer(fcmToken: string, userId: string): Promise<void> {
  const supabase = createClient();
  const { data: { session } } = await supabase.auth.getSession();

  if (!session?.access_token) {
    console.warn('[Native Push] No session, cannot save FCM token');
    return;
  }

  try {
    const response = await fetch(
      `https://${projectId}.supabase.co/functions/v1/make-server-04680042/push-subscriptions/fcm`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ userId, fcmToken }),
      }
    );

    if (!response.ok) {
      const err = await response.json();
      console.error('[Native Push] Failed to save FCM token:', err);
    } else {
      console.log('[Native Push] FCM token saved');
    }
  } catch (e) {
    console.error('[Native Push] Save FCM token error:', e);
  }
}

/**
 * FCMトークンをサーバーから削除
 */
export async function removeFCMTokenFromServer(): Promise<void> {
  if (!isNativeApp()) return;

  const supabase = createClient();
  const { data: { session } } = await supabase.auth.getSession();
  if (!session?.access_token) return;

  // この端末のトークンだけを削除する (他の端末のトークンは残す)
  const getCachedToken = (window as any).__cachedFCMToken;
  const token = typeof getCachedToken === 'function' ? getCachedToken() : null;
  const query = token ? `?token=${encodeURIComponent(token)}` : '';

  try {
    await fetch(
      `https://${projectId}.supabase.co/functions/v1/make-server-04680042/push-subscriptions/fcm${query}`,
      {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      }
    );
  } catch (e) {
    console.error('[Native Push] Remove FCM token error:', e);
  }
}
