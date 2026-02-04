/**
 * プッシュ通知ユーティリティ
 *
 * このファイルは、Webプッシュ通知の購読・解除・状態確認を行うための
 * ユーティリティ関数を提供します。
 */

import { createClient } from './supabase/client';
import { projectId } from './supabase/info';

// VAPID公開鍵（サーバーと対になる公開鍵）
// ※この値は先ほど生成したものに置き換えてください
const VAPID_PUBLIC_KEY = 'BKiOnzw3iKQs54UU214ShCZebkJaDf5-3zYt-tvgOsrC45Vehs5G95UWbAmmDjmHJM4FqInB90hrk6T00FTcnlk';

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
 * プッシュ通知を購読（単一団体用）
 *
 * 1. Service Workerの登録を取得
 * 2. PushManagerで購読を作成
 * 3. 購読情報をサーバーに保存
 */
export async function subscribeToPushNotifications(
  userId: string,
  organizationId: string
): Promise<PushSubscription | null> {
  try {
    // 1. Service Workerの登録を取得
    const registration = await navigator.serviceWorker.ready;

    // 2. 既存の購読があるかチェック
    let subscription = await registration.pushManager.getSubscription();

    if (!subscription) {
      // 3. 新しい購読を作成
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true, // 必須: 通知は必ずユーザーに見えるようにする
        applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY)
      });
      console.log('New push subscription created:', subscription);
    }

    // 4. 購読情報をサーバーに保存
    await saveSubscriptionToServer(subscription, userId, organizationId);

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
 */
export async function subscribeToPushNotificationsForAllOrganizations(
  userId: string
): Promise<PushSubscription | null> {
  try {
    // 1. Service Workerの登録を取得
    const registration = await navigator.serviceWorker.ready;

    // 2. 既存の購読があるかチェック
    let subscription = await registration.pushManager.getSubscription();

    if (!subscription) {
      // 3. 新しい購読を作成
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY)
      });
      console.log('New push subscription created:', subscription);
    }

    // 4. 全団体の購読情報をサーバーに保存
    await saveSubscriptionToServerForAllOrganizations(subscription, userId);

    return subscription;
  } catch (error) {
    console.error('Failed to subscribe to push notifications for all organizations:', error);
    return null;
  }
}

/**
 * 購読情報をサーバーに保存（単一団体用）
 */
async function saveSubscriptionToServer(
  subscription: PushSubscription,
  userId: string,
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
        userId,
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
 */
async function saveSubscriptionToServerForAllOrganizations(
  subscription: PushSubscription,
  userId: string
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
        userId,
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
 */
export async function isPushNotificationEnabled(): Promise<boolean> {
  if (!isPushNotificationSupported()) {
    return false;
  }

  if (getNotificationPermission() !== 'granted') {
    return false;
  }

  const subscription = await getCurrentSubscription();
  return subscription !== null;
}
