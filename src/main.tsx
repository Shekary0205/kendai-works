import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import "./index.css";
// iOS/iPadOS Safari の入力フォーカス時ズーム対策 (index.css の後に読み込んで優先)
import "./ios-zoom-fix.css";
// pull-to-refresh(引っ張って更新)による再読込フリーズを全画面で無効化
import "./global-scroll-fix.css";
// 着せ替えテーマ (data-theme 属性で Tailwind の色トークンを上書き)
import "./themes.css";
// 新デザインの共通部品 (.kw の内側だけに効く。themes.css の後に読み込みテーマ色に追従)
import "./styles/kw.css";
// PC 版の外枠 (.pc の内側だけに効く)
import "./styles/pc.css";
// ログイン前の画面 (はじめの画面・ログイン・新規登録など)
import "./styles/auth.css";
// 着せ替えテーマを新デザインの部品に当てる (kw.css / pc.css の後)
import "./styles/kw-themes.css";
// iPhone アプリだけの見た目 (上の時計の部分の白い帯)
import "./styles/ios-app.css";
import { initSupabaseStorage } from "./utils/supabase/client";
import { setupNativePushListeners } from "./utils/nativePushNotification";
import { setupAppLinkListeners } from "./utils/appLinks";
import { consumeNotificationLaunchUrl } from "./utils/notificationTarget";
import { applyTheme, getStoredTheme } from "./utils/theme";
import { installModalExitAnimations } from "./utils/modalExit";
import { installStickyDock } from "./utils/stickyDock";
import { startInstallPromptCapture } from "./utils/installPrompt";

// 端末に最後に適用したテーマを React レンダー前に適用 (index.html の先頭スクリプトと同じ判定。
// ここでは theme-color メタタグの更新も行う)。
// テーマは「ユーザー×団体」ごとの設定なので、ログイン中の団体が確定した後に
// App.tsx がその団体のテーマへ切り替える
applyTheme(getStoredTheme());

// iPhone アプリ (Capacitor の iOS) で開いているときだけ印を付ける (styles/ios-app.css が使う)
try {
  const cap = (window as unknown as { Capacitor?: { getPlatform?: () => string } }).Capacitor;
  if (typeof cap?.getPlatform === 'function' && cap.getPlatform() === 'ios') {
    document.documentElement.classList.add('kw-ios-app');
  }
} catch { /* 印が付かなくても動きは変わらない */ }

// 窓(詳細・登録フォーム、下から出る窓、確認の窓)を閉じるときにも、開くときと対になる動きを付ける。
// React が描く前に1回だけ入れる(中身は utils/modalExit.ts)
installModalExitAnimations();

// 画面の下に留まるボタン置き場の台は、後ろに一覧が流れているときだけ出す(中身は utils/stickyDock.ts)
installStickyDock();

// 「ホーム画面に追加」の確認(beforeinstallprompt)は開いてすぐ届くことがあるので、先に受け取っておく
startInstallPromptCapture();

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

  // アプリが招待リンク (/join/...) で開かれたら、その画面へ移る (中身は utils/appLinks.ts)。
  // 移るときは読み込み直しになるので、ここでは描かない
  const movingToLink = await setupAppLinkListeners().catch(err => {
    console.warn('[bootstrap] app link setup failed:', err);
    return false;
  });
  if (movingToLink) return;

  // 通知 (LINE のリンク・ブラウザの通知) から開いたときは、開く画面を預けて URL を戻す。
  // 団体の画面 (Dashboard) が最初の描画でその画面を出す (ホームを一度出してから移ると遅く見えるため)
  consumeNotificationLaunchUrl();

  createRoot(document.getElementById("root")!).render(<App />);
  hideNativeSplashWhenReady();
}

// アプリ (iPhone・Android) の起動画面 (アイコンと同じ淡い青の地にアイコンの絵) は、画面が描かれるまで出しておく。
// 描かれたら閉じる (閉じないときも capacitor.config.ts の launchShowDuration で自動で閉じる)
function hideNativeSplashWhenReady() {
  const cap = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  if (typeof cap?.isNativePlatform !== 'function' || !cap.isNativePlatform()) return;
  const started = Date.now();
  const tick = () => {
    const root = document.getElementById('root');
    if ((root && root.children.length > 0) || Date.now() - started > 8000) {
      // プラグインそのものを Promise の結果として返さない (then と取り違えて止まるため)
      import('@capacitor/splash-screen')
        .then(m => { m.SplashScreen.hide({ fadeOutDuration: 200 }).catch(() => {}); })
        .catch(() => {});
      return;
    }
    setTimeout(tick, 100);
  };
  tick();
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
