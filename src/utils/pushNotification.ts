/**
 * プッシュ通知ユーティリティ
 *
 * このファイルは、Webプッシュ通知の購読・解除・状態確認を行うための
 * ユーティリティ関数を提供します。
 */

import { createClient } from './supabase/client';
import { projectId } from './supabase/info';
import { isNativeApp } from './nativePushNotification';

// VAPID公開鍵（サーバーの VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY と対になる公開鍵）
// 2026-10 に鍵ペアを入れ替えた。古い鍵で作られたブラウザ側の購読には届かなくなるので、
// 既存の購読 (getSubscription()) を使う箇所では必ず鍵を照合し、違えば作り直す
const VAPID_PUBLIC_KEY = 'BL9c-H1DxtWQ0k4XeNfWuQjMcPqMVUMfbcApvFo3Tfr4TCA7h7A8yhxRf1Ci02DTqNRcP182cZos-cSmLUPKJ1E';

/**
 * ブラウザがプッシュ通知をサポートしているかチェック
 */
export function isPushNotificationSupported(): boolean {
  return 'serviceWorker' in navigator && 'PushManager' in window;
}

/**
 * 現在の通知許可状態を取得
 * - 'granted': 許可済み
 * - 'denied': 拒否済み
 * - 'default': まだ確認していない
 */
export function getNotificationPermission(): NotificationPermission {
  if (!('Notification' in window)) {
    return 'denied';
  }
  return Notification.permission;
}

/**
 * Service Workerを登録
 */
export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (!isPushNotificationSupported()) {
    console.warn('Push notifications are not supported in this browser');
    return null;
  }

  try {
    const registration = await navigator.serviceWorker.register('/sw.js');
    console.log('Service Worker registered:', registration);
    return registration;
  } catch (error) {
    console.error('Service Worker registration failed:', error);
    return null;
  }
}

/**
 * 通知の許可をリクエスト
 */
export async function requestNotificationPermission(): Promise<NotificationPermission> {
  if (!('Notification' in window)) {
    console.warn('Notifications are not supported');
    return 'denied';
  }

  const permission = await Notification.requestPermission();
  console.log('Notification permission:', permission);
  return permission;
}

/**
 * Base64 URL文字列をUint8Arrayに変換
 * (VAPID公開鍵をブラウザが使える形式に変換するため)
 */
function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - base64String.length % 4) % 4);
  const base64 = (base64String + padding)
    .replace(/-/g, '+')
    .replace(/_/g, '/');

  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);

  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

/**
 * 購読が現在の VAPID 公開鍵で作られたものかを確認
 * (鍵が読めない場合も「一致しない」として扱い、作り直させる)
 */
function isSubscriptionForCurrentKey(subscription: PushSubscription): boolean {
  try {
    const key = subscription.options?.applicationServerKey;
    if (!key) return false;
    const actual = new Uint8Array(key);
    const expected = urlBase64ToUint8Array(VAPID_PUBLIC_KEY);
    if (actual.length !== expected.length) return false;
    for (let i = 0; i < expected.length; i++) {
      if (actual[i] !== expected[i]) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 現在の VAPID 公開鍵で作られた購読を返す
 * - 既存の購読が古い鍵 (または鍵が読めない) なら解除して作り直す
 *   (別の鍵の購読が残ったままだと subscribe() が失敗するので、先に解除する)
 * - 購読が無ければ新しく作る
 */
async function getOrCreateCurrentSubscription(
  registration: ServiceWorkerRegistration
): Promise<PushSubscription> {
  let subscription = await registration.pushManager.getSubscription();

  if (subscription && !isSubscriptionForCurrentKey(subscription)) {
    console.log('Existing push subscription uses an old VAPID key. Re-subscribing.');
    await subscription.unsubscribe();
    subscription = null;
  }

  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true, // 必須: 通知は必ずユーザーに見えるようにする
      applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY)
    });
    console.log('New push subscription created:', subscription);
  }

  return subscription;
}

/**
 * プッシュ通知を購読（単一団体用）
 *
 * 1. Service Workerの登録を取得
 * 2. PushManagerで購読を作成（既存の購読が古い鍵なら作り直す）
 * 3. 購読情報をサーバーに保存
 *
 * _userId は呼び出し互換のために残している（サーバーはログイン中のユーザー本人として保存する）
 */
export async function subscribeToPushNotifications(
  _userId: string,
  organizationId: string
): Promise<PushSubscription | null> {
  try {
    // 1. Service Workerの登録を取得
    const registration = await navigator.serviceWorker.ready;

    // 2. 現在の鍵の購読を取得（なければ作成）
    const subscription = await getOrCreateCurrentSubscription(registration);

    // 3. 購読情報をサーバーに保存
    await saveSubscriptionToServer(subscription, organizationId);

    return subscription;
  } catch (error) {
    console.error('Failed to subscribe to push notifications:', error);
    return null;
  }
}

/**
 * プッシュ通知を全団体で購読
 *
 * ユーザーが所属する全ての団体に対してプッシュ通知の購読を登録します
 * _userId は呼び出し互換のために残している（サーバーはログイン中のユーザー本人として保存する）
 */
export async function subscribeToPushNotificationsForAllOrganizations(
  _userId: string
): Promise<PushSubscription | null> {
  try {
    // 1. Service Workerの登録を取得
    const registration = await navigator.serviceWorker.ready;

    // 2. 現在の鍵の購読を取得（なければ作成）
    const subscription = await getOrCreateCurrentSubscription(registration);

    // 3. 全団体の購読情報をサーバーに保存
    await saveSubscriptionToServerForAllOrganizations(subscription);

    return subscription;
  } catch (error) {
    console.error('Failed to subscribe to push notifications for all organizations:', error);
    return null;
  }
}

// 起動時の再同期で、最後にサーバーへ保存した時刻を覚えておくキー（ユーザーごと）
const WEB_PUSH_SYNCED_AT_KEY_PREFIX = 'webPushSyncedAt_';
const WEB_PUSH_RESYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;
let webPushResyncInFlight: Promise<void> | null = null;

/**
 * 起動時（ログイン済み）の Web Push 購読の再同期。ネイティブアプリ（Capacitor）では何もしない
 * - 通知が許可済みで、ブラウザに購読が既にある場合だけ動く（許可ダイアログは出さない）
 * - 購読が古い VAPID 鍵のもの → 新しい鍵で作り直してサーバーに保存
 * - 鍵が一致 → サーバーへの再保存を 24 時間に 1 回まで行う
 * iOS などユーザー操作なしの subscribe() を拒否する環境では失敗するが、
 * その場合は設定画面のトグル（OFF 表示になる）から作り直せるので、エラーはログだけにする
 */
export function resyncWebPushSubscription(userId: string): Promise<void> {
  if (!webPushResyncInFlight) {
    webPushResyncInFlight = runWebPushResync(userId).finally(() => {
      webPushResyncInFlight = null;
    });
  }
  return webPushResyncInFlight;
}

async function runWebPushResync(userId: string): Promise<void> {
  try {
    if (isNativeApp()) return;
    if (!isPushNotificationSupported()) return;
    if (getNotificationPermission() !== 'granted') return;

    // ready は Service Worker が無いと解決しないので、登録済みのものだけを見る
    const registration = await navigator.serviceWorker.getRegistration();
    if (!registration) return;

    const existing = await registration.pushManager.getSubscription();
    if (!existing) return;

    const syncedAtKey = `${WEB_PUSH_SYNCED_AT_KEY_PREFIX}${userId}`;
    let subscription = existing;

    if (isSubscriptionForCurrentKey(existing)) {
      let syncedAt = 0;
      try {
        syncedAt = Number(localStorage.getItem(syncedAtKey)) || 0;
      } catch {}
      const elapsed = Date.now() - syncedAt;
      if (elapsed >= 0 && elapsed < WEB_PUSH_RESYNC_INTERVAL_MS) return;
    } else {
      subscription = await getOrCreateCurrentSubscription(registration);
    }

    await saveSubscriptionToServerForAllOrganizations(subscription);

    try {
      localStorage.setItem(syncedAtKey, String(Date.now()));
    } catch {}
  } catch (error) {
    console.warn('[Web Push] Resync failed:', error);
  }
}

/**
 * 購読情報をサーバーに保存（単一団体用）
 * 保存先のユーザーはサーバー側でアクセストークンから決まる
 */
async function saveSubscriptionToServer(
  subscription: PushSubscription,
  organizationId: string
): Promise<void> {
  const supabase = createClient();
  const { data: { session } } = await supabase.auth.getSession();

  if (!session?.access_token) {
    throw new Error('Not authenticated');
  }

  // 購読情報をJSON形式で取得
  const subscriptionJSON = subscription.toJSON();

  const response = await fetch(
    `https://${projectId}.supabase.co/functions/v1/make-server-04680042/push-subscriptions`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({
        organizationId,
        subscription: {
          endpoint: subscriptionJSON.endpoint,
          keys: subscriptionJSON.keys
        }
      }),
    }
  );

  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.error || 'Failed to save subscription');
  }

  console.log('Subscription saved to server');
}

/**
 * 購読情報を全団体に対してサーバーに保存
 * 保存先のユーザーはサーバー側でアクセストークンから決まる
 */
async function saveSubscriptionToServerForAllOrganizations(
  subscription: PushSubscription
): Promise<void> {
  const supabase = createClient();
  const { data: { session } } = await supabase.auth.getSession();

  if (!session?.access_token) {
    throw new Error('Not authenticated');
  }

  // 購読情報をJSON形式で取得
  const subscriptionJSON = subscription.toJSON();

  const response = await fetch(
    `https://${projectId}.supabase.co/functions/v1/make-server-04680042/push-subscriptions/all`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({
        subscription: {
          endpoint: subscriptionJSON.endpoint,
          keys: subscriptionJSON.keys
        }
      }),
    }
  );

  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.error || 'Failed to save subscription for all organizations');
  }

  console.log('Subscription saved to server for all organizations');
}

/**
 * プッシュ通知の購読を解除（単一団体用）
 */
export async function unsubscribeFromPushNotifications(
  userId: string,
  organizationId: string
): Promise<boolean> {
  try {
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.getSubscription();

    if (subscription) {
      // ブラウザ側の購読を解除
      await subscription.unsubscribe();

      // サーバー側の購読情報を削除
      await deleteSubscriptionFromServer(userId, organizationId);

      console.log('Unsubscribed from push notifications');
      return true;
    }

    return false;
  } catch (error) {
    console.error('Failed to unsubscribe:', error);
    return false;
  }
}

/**
 * プッシュ通知の購読を全団体から解除
 */
export async function unsubscribeFromPushNotificationsForAllOrganizations(
  userId: string
): Promise<boolean> {
  try {
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.getSubscription();

    if (subscription) {
      // ブラウザ側の購読を解除
      await subscription.unsubscribe();

      // サーバー側の全団体の購読情報を削除
      await deleteSubscriptionFromServerForAllOrganizations(userId);

      console.log('Unsubscribed from push notifications for all organizations');
      return true;
    }

    return false;
  } catch (error) {
    console.error('Failed to unsubscribe from all organizations:', error);
    return false;
  }
}

/**
 * サーバーから購読情報を削除（単一団体用）
 */
async function deleteSubscriptionFromServer(
  userId: string,
  organizationId: string
): Promise<void> {
  const supabase = createClient();
  const { data: { session } } = await supabase.auth.getSession();

  if (!session?.access_token) {
    throw new Error('Not authenticated');
  }

  const response = await fetch(
    `https://${projectId}.supabase.co/functions/v1/make-server-04680042/push-subscriptions/${organizationId}`,
    {
      method: 'DELETE',
      headers: {
        'Authorization': `Bearer ${session.access_token}`,
      },
    }
  );

  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.error || 'Failed to delete subscription');
  }
}

/**
 * サーバーから全団体の購読情報を削除
 */
async function deleteSubscriptionFromServerForAllOrganizations(
  userId: string
): Promise<void> {
  const supabase = createClient();
  const { data: { session } } = await supabase.auth.getSession();

  if (!session?.access_token) {
    throw new Error('Not authenticated');
  }

  const response = await fetch(
    `https://${projectId}.supabase.co/functions/v1/make-server-04680042/push-subscriptions/all`,
    {
      method: 'DELETE',
      headers: {
        'Authorization': `Bearer ${session.access_token}`,
      },
    }
  );

  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.error || 'Failed to delete subscriptions for all organizations');
  }
}

/**
 * 現在の購読状態を取得
 */
export async function getCurrentSubscription(): Promise<PushSubscription | null> {
  if (!isPushNotificationSupported()) {
    return null;
  }

  try {
    const registration = await navigator.serviceWorker.ready;
    return await registration.pushManager.getSubscription();
  } catch (error) {
    console.error('Failed to get subscription:', error);
    return null;
  }
}

/**
 * プッシュ通知が有効かどうかをチェック
 * 古い VAPID 鍵の購読は通知が届かないので「無効」として返す（設定画面のトグルから作り直せるように）
 */
export async function isPushNotificationEnabled(): Promise<boolean> {
  if (!isPushNotificationSupported()) {
    return false;
  }

  if (getNotificationPermission() !== 'granted') {
    return false;
  }

  const subscription = await getCurrentSubscription();
  return subscription !== null && isSubscriptionForCurrentKey(subscription);
}
