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

/**
 * ネイティブプッシュ通知を初期化＆FCMトークンをサーバーに登録
 */
export async function initializeNativePushNotifications(userId: string): Promise<boolean> {
  if (!isNativeApp()) {
    return false;
  }

  try {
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

    // 既存のリスナーをクリア
    await PushNotifications.removeAllListeners();

    // FCMトークンの登録待ち
    PushNotifications.addListener('registration', async (token: Token) => {
      console.log('[Native Push] FCM token received:', token.value);
      await saveFCMTokenToServer(token.value, userId);
    });

    PushNotifications.addListener('registrationError', (err) => {
      console.error('[Native Push] Registration error:', err);
    });

    // 通知受信時 (フォアグラウンド)
    PushNotifications.addListener('pushNotificationReceived', (notification: PushNotificationSchema) => {
      console.log('[Native Push] Notification received:', notification);
      // フォアグラウンドでも通知を表示する処理（必要なら）
    });

    // 通知タップ時
    PushNotifications.addListener('pushNotificationActionPerformed', (action: ActionPerformed) => {
      console.log('[Native Push] Notification action:', action);
      const data = action.notification.data;
      if (data?.link) {
        // ディープリンク処理: ハッシュ／パラメータでアプリ内ナビゲーションを促す
        const url = new URL(window.location.href);
        url.searchParams.set('notificationLink', data.link);
        if (data.organizationId) {
          url.searchParams.set('notificationOrgId', data.organizationId);
        }
        window.history.replaceState({}, '', url.toString());
        // App.tsxの useEffect が拾って遷移する
        window.dispatchEvent(new CustomEvent('native-push-navigate', { detail: data }));
      }
    });

    // 登録開始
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

  try {
    await fetch(
      `https://${projectId}.supabase.co/functions/v1/make-server-04680042/push-subscriptions/fcm`,
      {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      }
    );
  } catch (e) {
    console.error('[Native Push] Remove FCM token error:', e);
  }
}
