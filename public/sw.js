// Service Worker for Push Notifications & Caching
// このファイルはブラウザのバックグラウンドで動作し、プッシュ通知の受信と
// アセットキャッシュによる高速化を担います

// バージョンを上げると、activate 時に古いキャッシュが全削除される。
// HTML の Stale-While-Revalidate により最新版の反映が 1 ロード遅れる不具合
// (Gmail / イベント周りの最新 UI が出ない) を解消したため v4 に更新。
// v5: 出席Excelのカスタマイズボタン等、古いアセットキャッシュに固定される
// 端末へ最新バンドルを確実に配るためバージョンアップ。
const CACHE_VERSION = 'v111';
const STATIC_CACHE = `kendai-static-${CACHE_VERSION}`;
const RUNTIME_CACHE = `kendai-runtime-${CACHE_VERSION}`;

// 起動時にプリキャッシュするコアファイル
const CORE_ASSETS = [
  '/',
  '/index.html',
  '/manifest.json',
  '/icon-192x192.svg',
  '/icon-512x512.svg',
];

// =====================
// キャッシュ戦略
// =====================

// fetch イベントをハンドリング
self.addEventListener('fetch', function(event) {
  const request = event.request;
  const url = new URL(request.url);

  // GET 以外はキャッシュしない
  if (request.method !== 'GET') return;

  // 自分のオリジン以外（Supabase等のAPI）はネットワーク優先＆キャッシュしない
  if (url.origin !== self.location.origin) {
    return;
  }

  // Supabase Edge Function や API リクエスト、カレンダーの購読用URL (/cal/) はキャッシュしない
  if (url.pathname.startsWith('/api') || url.pathname.startsWith('/cal/') || url.pathname.includes('functions/v1')) {
    return;
  }

  // /assets/ 配下（ハッシュ付きビルド成果物）は Cache First
  // 初回アクセス時に確実にキャッシュに保存され、以降は即座にキャッシュから返る
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(cacheFirst(request, STATIC_CACHE));
    return;
  }

  // HTML ナビゲーション系は Network First (タイムアウト付き)。
  //
  // 以前は Stale-While-Revalidate (キャッシュ即返し + バックグラウンド更新)
  // にしていたが、通知から開いたときに古い index.html が返り、それが古い
  // ハッシュ付きアセットを参照することで「少し前のバージョン」が表示される
  // 問題があった。常にネットワークから新しい HTML を取得することで、最新の
  // アセット参照が確実に届くようにする。ネットワーク不調 (1.5 秒以内に
  // 返らない) やオフライン時はキャッシュにフォールバックして白画面を避ける。
  if (request.mode === 'navigate' || request.destination === 'document') {
    event.respondWith(networkFirstWithTimeout(request, RUNTIME_CACHE, 1500));
    return;
  }

  // それ以外（画像、CSS、SVG等）は Stale-While-Revalidate
  event.respondWith(staleWhileRevalidate(request, RUNTIME_CACHE));
});

// HTML 専用: Network First (timeout 付き) + キャッシュフォールバック
//
// timeoutMs 以内にネットワークが返らなければキャッシュを表示する。
// ネットワークが返ったらキャッシュも更新する。
// 完全オフラインでネットワークが reject した場合もキャッシュにフォールバック。
async function networkFirstWithTimeout(request, cacheName, timeoutMs) {
  const cache = await caches.open(cacheName);

  const networkPromise = fetch(request).then(response => {
    if (response && response.ok) {
      // 取得成功 → 次回のオフライン時用にキャッシュ更新
      cache.put(request, response.clone()).catch(() => {});
    }
    return response;
  });

  // タイムアウト用 Promise (キャッシュにフォールバック)
  const timeoutPromise = new Promise((resolve) => {
    setTimeout(async () => {
      const cached = await cache.match(request)
        || await cache.match('/index.html')
        || await cache.match('/');
      resolve(cached || null);
    }, timeoutMs);
  });

  try {
    // 「ネットワーク」と「タイムアウト→キャッシュ」を競争させる
    const winner = await Promise.race([networkPromise, timeoutPromise]);
    if (winner) return winner;
    // 両者 null の場合は素のネットワークレスポンスを待つ (もしくはエラー)
    return await networkPromise;
  } catch (err) {
    // ネットワーク完全失敗 → キャッシュにフォールバック
    const cached = await cache.match(request)
      || await cache.match('/index.html')
      || await cache.match('/');
    if (cached) return cached;
    return new Response('オフラインです', { status: 504 });
  }
}

// Cache First: キャッシュがあれば即返す。なければネットワーク
async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  if (cached) return cached;
  try {
    const response = await fetch(request);
    if (response.ok) cache.put(request, response.clone());
    return response;
  } catch (e) {
    return new Response('', { status: 504 });
  }
}

// Network First: ネットワークを試し、失敗したらキャッシュ
async function networkFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  try {
    const response = await fetch(request);
    if (response.ok) cache.put(request, response.clone());
    return response;
  } catch (e) {
    const cached = await cache.match(request);
    if (cached) return cached;
    // index.html フォールバック
    const indexCached = await cache.match('/index.html');
    if (indexCached) return indexCached;
    return new Response('オフラインです', { status: 504 });
  }
}

// Stale-While-Revalidate: キャッシュを即返しつつ、バックグラウンドで更新
async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  const fetchPromise = fetch(request).then(response => {
    if (response.ok) cache.put(request, response.clone());
    return response;
  }).catch(() => cached);
  return cached || fetchPromise;
}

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
        // 開く画面は種類・関係する ID・送った人から決める (src/utils/notificationTarget.ts)
        if (notificationData.type) openUrl.searchParams.set('nt', notificationData.type);
        if (notificationData.relatedId) openUrl.searchParams.set('nr', notificationData.relatedId);
        if (notificationData.senderId) openUrl.searchParams.set('ns', notificationData.senderId);
        if (clients.openWindow) {
          return clients.openWindow(openUrl.toString());
        }
      })
  );
});

// Service Workerがインストールされた時
self.addEventListener('install', function(event) {
  console.log('[Service Worker] Installing...');
  // コアファイルをプリキャッシュ
  event.waitUntil(
    caches.open(STATIC_CACHE).then(cache => {
      return cache.addAll(CORE_ASSETS).catch(err => {
        console.warn('[SW] Pre-cache partial failure:', err);
      });
    }).then(() => self.skipWaiting())
  );
});

// Service Workerがアクティブになった時
self.addEventListener('activate', function(event) {
  console.log('[Service Worker] Activated');
  // 古いバージョンのキャッシュを削除
  event.waitUntil(
    caches.keys().then(keys => {
      return Promise.all(
        keys
          .filter(key => key.startsWith('kendai-') && key !== STATIC_CACHE && key !== RUNTIME_CACHE)
          .map(key => caches.delete(key))
      );
    }).then(() => clients.claim())
  );
});
