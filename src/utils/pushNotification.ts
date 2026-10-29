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

// この端末のブラウザ購読を、最後にサーバーへ保存したユーザー（端末の持ち主）の目印
// 共用端末で別のユーザーがログインしたときに、前の人の購読を黙って引き継がないために使う
const WEB_PUSH_OWNER_KEY = 'webPushOwner';
// この端末からそのユーザーとして最後にサーバーへ保存した endpoint の目印（ユーザーごと）
const WEB_PUSH_SAVED_ENDPOINT_KEY_PREFIX = 'webPushSavedEndpoint_';

// localStorage はプライベートモードやサイトデータのブロックで例外になることがあるので、必ず try/catch で包む
function readPushStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writePushStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {}
}

function removePushStorage(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {}
}

// サーバーへの保存に成功したら、端末の持ち主と保存した endpoint を覚える
function markWebPushSaved(userId: string, endpoint: string): void {
  writePushStorage(WEB_PUSH_OWNER_KEY, userId);
  writePushStorage(`${WEB_PUSH_SAVED_ENDPOINT_KEY_PREFIX}${userId}`, endpoint);
}

// ログアウト時: そのユーザーの保存済み endpoint の目印だけを消す
// 持ち主の目印は残す。同じ人が再ログインしたら再同期で自動的に登録し直し、
// 別の人がログインしても持ち主ではないので黙って引き継がない
function forgetWebPushSavedEndpoint(userId: string): void {
  removePushStorage(`${WEB_PUSH_SAVED_ENDPOINT_KEY_PREFIX}${userId}`);
  // 同じ読み込みの中で再ログインした場合も再同期できるようにする
  webPushResyncAttemptedUsers.delete(userId);
}

// ブラウザ側の購読を解除する。解除できたら端末の持ち主の目印も消す（この端末にはもう購読が無いので）
// 失敗したときは例外をそのまま投げる
async function unsubscribeBrowserSubscription(subscription: PushSubscription): Promise<boolean> {
  const unsubscribed = await subscription.unsubscribe();
  if (unsubscribed) removePushStorage(WEB_PUSH_OWNER_KEY);
  return unsubscribed;
}

// ログアウトの後始末で、サーバーからこの端末の行を外せたか分からないときの「解除待ち」の印
// （エラー応答・通信失敗・時間切れ）。ブラウザ側の購読の解除は、サインアウトが本当に成功してから
// （SIGNED_OUT を受けてから）finalizeWebPushLogout で行う。サインアウトに失敗してログインしたままの
// 本人の購読を消さないため
let webPushPendingLogout: { userId: string | null; endpoint: string | null } | null = null;

/**
 * サインアウトに失敗した（オフライン等でセッションが残った）ときに呼ぶ。
 * 解除待ちの印を捨てて、後の無関係な SIGNED_OUT で購読を解除しないようにする
 */
export function discardWebPushPendingLogout(): void {
  webPushPendingLogout = null;
}

/**
 * サインアウト完了時（SIGNED_OUT）に呼ぶ。ログアウトの後始末でサーバーから外せなかった場合だけ、
 * この端末のブラウザ側の購読を解除して、次にログインする人に前の人宛ての通知が届かないようにする。
 * 解除するのは、端末の持ち主がログアウトした本人（または不明）で、endpoint が後始末のときと同じ購読だけ
 * （後から別の人が作った購読には触らない）。失敗しても例外は投げない
 */
export async function finalizeWebPushLogout(): Promise<void> {
  const pending = webPushPendingLogout;
  webPushPendingLogout = null;
  if (!pending) return;
  try {
    if (isNativeApp() || !isPushNotificationSupported()) return;
    const registration = await navigator.serviceWorker.getRegistration();
    if (!registration) return;
    const subscription = await registration.pushManager.getSubscription();
    if (!subscription) return;
    if (pending.endpoint && subscription.endpoint !== pending.endpoint) return;
    const owner = readPushStorage(WEB_PUSH_OWNER_KEY);
    // ログアウトした人が分からない（セッション切れ）ときは、持ち主が記録されている端末の購読には触らない
    if (owner && (!pending.userId || owner !== pending.userId)) return;
    await unsubscribeBrowserSubscription(subscription);
  } catch (error) {
    console.warn('[Web Push] Failed to unsubscribe this browser after logout:', error);
  }
}

// この端末（endpoint）の購読のうち、ログイン中のユーザー本人の行だけをサーバーから削除する
// （同じユーザーの他の端末の行や、他のユーザーの行は消さない）
async function deleteEndpointSubscriptionFromServer(
  accessToken: string,
  endpoint: string,
  signal?: AbortSignal
): Promise<void> {
  const response = await fetch(
    `https://${projectId}.supabase.co/functions/v1/make-server-04680042/push-subscriptions/endpoint`,
    {
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ endpoint }),
      signal,
    }
  );

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.error || 'Failed to delete subscription for this device');
  }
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

// 実行中の再同期（ログアウト時の削除の後に再保存が届かないよう、ログアウト処理はこれの完了を待つ）
let webPushResyncInFlight: Promise<void> | null = null;
// このアプリの読み込み中に再同期を試したユーザー（1 ユーザーにつき 1 回まで。繰り返し保存しないように）
const webPushResyncAttemptedUsers = new Set<string>();

/**
 * 起動時（ログイン済み）の Web Push 購読の再同期。ネイティブアプリ（Capacitor）では何もしない
 * - 通知が許可済みで、ブラウザに購読が既にある場合だけ動く（許可ダイアログは出さない）
 * - 端末の持ち主が別のユーザーなら何もしない（共用端末で前の人の購読を引き継がない）
 * - 購読が古い VAPID 鍵のもの → 新しい鍵で作り直してサーバーに保存
 *   （持ち主の目印が無い、このリリースより前の端末は、この鍵の移行のときだけ引き継ぐ）
 * - 鍵が一致 → この端末から最後に保存した endpoint と違う（まだ覚えていない場合も含む）ときだけ再保存する
 *   （同じユーザーの別端末と行を取り合わないよう、時間で定期的に保存し直すことはしない）
 * - 試すのはアプリの読み込みごとにユーザー 1 人につき 1 回まで
 * iOS などユーザー操作なしの subscribe() を拒否する環境では失敗するが、
 * その場合は設定画面のトグル（OFF 表示になる）から作り直せるので、エラーはログだけにする
 */
export function resyncWebPushSubscription(userId: string): Promise<void> {
  if (!userId || webPushResyncAttemptedUsers.has(userId)) return Promise.resolve();
  webPushResyncAttemptedUsers.add(userId);

  // 別のユーザーの再同期が実行中なら、その完了を待ってから始める（同時に走らせない）
  const previous = webPushResyncInFlight ?? Promise.resolve();
  const current = previous.then(() => runWebPushResync(userId));
  webPushResyncInFlight = current;
  current.finally(() => {
    if (webPushResyncInFlight === current) webPushResyncInFlight = null;
  });
  return current;
}

/**
 * 再同期を試したユーザーの記録を消す（サインアウトしたときに呼ぶ）
 * 別のタブでログアウトした後にこのタブで再ログインした場合も、再同期できるようにする
 */
export function resetWebPushResyncState(): void {
  webPushResyncAttemptedUsers.clear();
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

    // 端末の持ち主が別のユーザーなら、その人の購読なので触らない
    const owner = readPushStorage(WEB_PUSH_OWNER_KEY);
    if (owner && owner !== userId) return;

    let subscription = existing;

    if (isSubscriptionForCurrentKey(existing)) {
      // 持ち主が分からない（このリリースより前の）端末は、鍵が一致していれば引き継がない
      if (!owner) return;
      const savedEndpoint = readPushStorage(`${WEB_PUSH_SAVED_ENDPOINT_KEY_PREFIX}${userId}`);
      if (savedEndpoint === existing.endpoint) return;
    } else {
      subscription = await getOrCreateCurrentSubscription(registration);
    }

    // 保存に成功すると持ち主と endpoint の目印が更新される
    await saveSubscriptionToServerForAllOrganizations(subscription, userId);
  } catch (error) {
    console.warn('[Web Push] Resync failed:', error);
  }
}

/**
 * ログアウト時の Web Push の後始末。ネイティブアプリ（Capacitor）では何もしない
 * - このブラウザの購読の endpoint について、ログアウトするユーザー本人の行だけをサーバーから削除する
 *   （共用端末で次にログインした人に、前の人宛ての通知が届き続けないように）
 * - そのユーザーの保存済み endpoint の目印を消す。持ち主の目印は残す
 *   （同じ人の再ログインでは自動で登録し直し、別の人のログインでは引き継がない）
 * - サーバーから外せた場合、ブラウザ側の購読そのものは解除しない
 * - サーバーから外せなかった（エラー応答・通信失敗・時間切れ）場合は「解除待ち」の印を残し、
 *   サインアウトが成功した時点（SIGNED_OUT → finalizeWebPushLogout）でブラウザ側の購読を解除して
 *   この端末に通知が届かないようにする（安全側に倒す）。サーバーに残った行は、送信時にプッシュサービスが
 *   410 を返した時点で削除される。解除した場合は持ち主の目印も消す
 * - 失敗してもログアウトは止めない。待つのは最大 timeoutMs まで
 */
export async function cleanupWebPushOnLogout(timeoutMs = 3000, fallbackUserId: string | null = null): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  try {
    await Promise.race([
      runWebPushLogoutCleanup(controller?.signal, fallbackUserId),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          controller?.abort();
          resolve();
        }, timeoutMs);
      }),
    ]);
  } catch (error) {
    console.warn('[Web Push] Logout cleanup failed:', error);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function runWebPushLogoutCleanup(signal?: AbortSignal, fallbackUserId: string | null = null): Promise<void> {
  if (isNativeApp()) return;
  if (!isPushNotificationSupported()) return;

  const supabase = createClient();
  const { data: { session } } = await supabase.auth.getSession();
  // セッションが切れていても、画面側が分かっているログイン中のユーザーを持ち主の確認に使う
  const userId = session?.user?.id ?? fallbackUserId ?? null;

  // 最初に「解除待ち」にしておき、サーバーから外せたときだけ取り消す
  // （時間切れ・失敗・セッション切れでは残り、サインアウト成功時に finalizeWebPushLogout が解除する）
  const pending: { userId: string | null; endpoint: string | null } = { userId, endpoint: null };
  webPushPendingLogout = pending;

  // セッションが無い（リフレッシュトークン切れ等）とサーバーの行を消せないので、解除待ちのまま終える
  if (!session?.access_token || !session.user?.id) return;

  // 実行中の再同期があれば終わるのを待つ（目印を消した後や削除の後に、再保存が反映されないように）
  if (webPushResyncInFlight) await webPushResyncInFlight.catch(() => {});
  // 待っている間に時間切れになった場合は、後からログインした人の購読に触らないよう、ここで止める
  if (signal?.aborted) return;

  forgetWebPushSavedEndpoint(session.user.id);

  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = registration ? await registration.pushManager.getSubscription() : null;
  if (!subscription?.endpoint) {
    // この端末には購読が無いので、解除するものも無い
    if (webPushPendingLogout === pending) webPushPendingLogout = null;
    return;
  }
  pending.endpoint = subscription.endpoint;

  try {
    await deleteEndpointSubscriptionFromServer(session.access_token, subscription.endpoint, signal);
    if (webPushPendingLogout === pending) webPushPendingLogout = null;
  } catch (error) {
    // サーバーから外せなかった（エラー応答・通信失敗・時間切れによる中断）。解除待ちのまま残し、
    // サインアウトが成功したら finalizeWebPushLogout でブラウザ側の購読を解除する
    console.warn('[Web Push] Failed to delete subscription for this device on logout:', error);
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

  if (subscriptionJSON.endpoint) {
    markWebPushSaved(session.user.id, subscriptionJSON.endpoint);
  }

  console.log('Subscription saved to server');
}

/**
 * 購読情報を全団体に対してサーバーに保存
 * 保存先のユーザーはサーバー側でアクセストークンから決まる
 * expectedUserId を渡すと、ログイン中のユーザーがその人でなければ保存しない（再同期の途中でユーザーが替わった場合）
 */
async function saveSubscriptionToServerForAllOrganizations(
  subscription: PushSubscription,
  expectedUserId?: string
): Promise<void> {
  const supabase = createClient();
  const { data: { session } } = await supabase.auth.getSession();

  if (!session?.access_token) {
    throw new Error('Not authenticated');
  }

  if (expectedUserId && session.user?.id !== expectedUserId) {
    throw new Error('Signed-in user changed');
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

  if (subscriptionJSON.endpoint) {
    markWebPushSaved(session.user.id, subscriptionJSON.endpoint);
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
 * プッシュ通知の購読を全団体から解除（設定画面のトグルを OFF にしたとき）
 * 解除するのはこの端末（ブラウザ）の分だけ。同じユーザーの他の端末の購読は残す
 * （全端末の行を消すと、他の端末は ON 表示のまま通知が届かなくなるため）
 */
export async function unsubscribeFromPushNotificationsForAllOrganizations(
  userId: string
): Promise<boolean> {
  try {
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.getSubscription();

    if (subscription) {
      // 解除すると endpoint が分からなくなるので、先に控えておく
      const endpoint = subscription.endpoint;

      // 実行中の再同期があれば終わるのを待つ（削除の後に再保存が反映されないように）
      if (webPushResyncInFlight) await webPushResyncInFlight.catch(() => {});

      // サーバー側: この端末（endpoint）の自分の行だけを全団体分削除する
      // 失敗しても下でブラウザ側の購読を解除するので、この端末には届かない（残った行は送信時の 410 で削除される）
      try {
        const supabase = createClient();
        const { data: { session } } = await supabase.auth.getSession();
        if (!session?.access_token) {
          throw new Error('Not authenticated');
        }
        await deleteEndpointSubscriptionFromServer(session.access_token, endpoint);
      } catch (error) {
        console.warn('[Web Push] Failed to delete subscription for this device:', error);
      }

      try {
        // ブラウザ側の購読を解除（解除できたら端末の持ち主の目印も消す）
        await unsubscribeBrowserSubscription(subscription);
      } finally {
        // この端末からサーバーへ保存した endpoint の目印を消す
        forgetWebPushSavedEndpoint(userId);
      }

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
 * currentUserId を渡すと、この端末の購読の持ち主がそのユーザーでない（持ち主が分からない場合も含む）ときも「無効」として返す
 * （共用端末で前の人の購読を自分のものと表示しない。トグルを ON にすれば自分の購読として保存し直せる）
 */
export async function isPushNotificationEnabled(currentUserId?: string): Promise<boolean> {
  if (!isPushNotificationSupported()) {
    return false;
  }

  if (getNotificationPermission() !== 'granted') {
    return false;
  }

  const subscription = await getCurrentSubscription();
  if (subscription === null || !isSubscriptionForCurrentKey(subscription)) {
    return false;
  }

  if (currentUserId && readPushStorage(WEB_PUSH_OWNER_KEY) !== currentUserId) {
    return false;
  }

  return true;
}
