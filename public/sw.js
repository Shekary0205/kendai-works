// Service Worker for Push Notifications
// このファイルはブラウザのバックグラウンドで動作し、プッシュ通知を受信します

// プッシュ通知を受信した時の処理
self.addEventListener('push', function(event) {
  console.log('[Service Worker] Push received:', event);

  // 通知データを取得
  let data = {
    title: '新しい通知',
    body: '通知があります',
    icon: '/icon-192x192.png',
    badge: '/icon-72x72.png',
    data: { url: '/' },
    tag: 'default',
    priority: 'high'
  };

  // プッシュイベントにデータが含まれている場合
  if (event.data) {
    try {
      const payload = event.data.json();
      data = {
        title: payload.title || data.title,
        body: payload.body || data.body,
        icon: payload.icon || data.icon,
        badge: payload.badge || data.badge,
        data: payload.data || data.data,
        tag: payload.tag || data.tag,
        priority: payload.priority || data.priority
      };
    } catch (e) {
      console.error('[Service Worker] Failed to parse push data:', e);
    }
  }

  // 通知を表示
  // Androidでヘッドアップ通知を確実に表示するための設定
  const options = {
    body: data.body,
    icon: data.icon,
    badge: data.badge,
    vibrate: [300, 100, 300, 100, 300], // より強いバイブレーションパターン
    data: data.data,
    actions: [
      { action: 'open', title: '開く' },
      { action: 'close', title: '閉じる' }
    ],
    // 各通知をユニークにして確実に表示
    tag: data.tag || 'kendai-' + Date.now(),
    renotify: true, // 同じタグでも再通知
    // Androidでヘッドアップ通知を表示するための設定
    requireInteraction: false, // falseの方がAndroidでヘッドアップ表示されやすい
    silent: false, // サウンドを有効化
    timestamp: Date.now() // 通知の時刻
  };

  event.waitUntil(
    self.registration.showNotification(data.title, options)
  );
});

// 通知をクリックした時の処理
self.addEventListener('notificationclick', function(event) {
  console.log('[Service Worker] Notification clicked:', event);

  event.notification.close();

  // 「閉じる」ボタンをクリックした場合は何もしない
  if (event.action === 'close') {
    return;
  }

  // 通知に含まれるデータを取得
  const notificationData = event.notification.data || {};
  const urlToOpen = notificationData.url || '/';

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true })
      .then(function(clientList) {
        // 既に開いているタブがあればそれをフォーカス
        for (let i = 0; i < clientList.length; i++) {
          const client = clientList[i];
          if (client.url.includes(self.location.origin) && 'focus' in client) {
            client.focus();
            // 通知データを含めてメッセージを送信
            client.postMessage({
              type: 'NOTIFICATION_CLICK',
              url: urlToOpen,
              notificationData: notificationData
            });
            return;
          }
        }
        // 開いているタブがなければ新しいタブを開く
        // 通知データをURLパラメータに含める
        const openUrl = new URL(urlToOpen, self.location.origin);
        if (notificationData.link) {
          openUrl.searchParams.set('notificationLink', notificationData.link);
        }
        if (notificationData.organizationId) {
          openUrl.searchParams.set('notificationOrgId', notificationData.organizationId);
        }
        if (clients.openWindow) {
          return clients.openWindow(openUrl.toString());
        }
      })
  );
});

// Service Workerがインストールされた時
self.addEventListener('install', function(event) {
  console.log('[Service Worker] Installing...');
  // 即座にアクティブ化
  self.skipWaiting();
});

// Service Workerがアクティブになった時
self.addEventListener('activate', function(event) {
  console.log('[Service Worker] Activated');
  // 全てのクライアントを即座にコントロール
  event.waitUntil(clients.claim());
});
