import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import "./index.css";
// iOS/iPadOS Safari の入力フォーカス時ズーム対策 (index.css の後に読み込んで優先)
import "./ios-zoom-fix.css";
// pull-to-refresh(引っ張って更新)による再読込フリーズを全画面で無効化
import "./global-scroll-fix.css";
// 着せ替えテーマ (data-theme 属性で Tailwind の色トークンを上書き)
import "./themes.css";
import { initSupabaseStorage } from "./utils/supabase/client";
import { setupNativePushListeners } from "./utils/nativePushNotification";
import { applyTheme, getStoredTheme } from "./utils/theme";

// 端末に最後に適用したテーマを React レンダー前に適用 (index.html の先頭スクリプトと同じ判定。
// ここでは theme-color メタタグの更新も行う)。
// テーマは「ユーザー×団体」ごとの設定なので、ログイン中の団体が確定した後に
// App.tsx がその団体のテーマへ切り替える
applyTheme(getStoredTheme());

// 画面ごとのコードは開いたときに別ファイルとして読み込む。新しいバージョンのデプロイ後、
// 開きっぱなしの古い画面が消えた旧ファイルを読もうとして失敗した場合は、再読み込みして
// 最新版に切り替える (通信断などで失敗が続くときに再読み込みを繰り返さないよう 10 秒あける)
window.addEventListener('vite:preloadError', (event) => {
  const key = 'kw-chunk-reload-at';
  try {
    const last = Number(sessionStorage.getItem(key) || 0);
    if (Date.now() - last < 10_000) return;
    sessionStorage.setItem(key, String(Date.now()));
  } catch {}
  event.preventDefault();
  window.location.reload();
});

// ネイティブ環境では Capacitor Preferences から localStorage へトークンを復元
// Reactレンダー前に完了させて、最初のセッション読み取りで確実にトークンを返せるようにする
async function bootstrap() {
  await initSupabaseStorage().catch(err => {
    console.warn('[bootstrap] supabase storage init failed:', err);
  });

  // ネイティブプッシュ通知のリスナーをアプリ起動時に必ず設定
  // → これによりアプリ起動中の通知タップが確実にディープリンクを発火する
  setupNativePushListeners().catch(err => {
    console.warn('[bootstrap] push listener setup failed:', err);
  });

  createRoot(document.getElementById("root")!).render(<App />);
}

bootstrap();

// Service Worker を即時登録（プッシュ通知 + キャッシュによる高速化）
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(err => {
      console.warn('[SW] registration failed:', err);
    });
  });
}
