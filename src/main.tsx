import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import "./index.css";

createRoot(document.getElementById("root")!).render(<App />);

// ネイティブアプリ判定（Capacitorまたはユーザーエージェント）
const isNative =
  (typeof (window as any).Capacitor !== 'undefined' &&
    ((window as any).Capacitor.isNativePlatform?.() === true ||
      ((window as any).Capacitor.getPlatform?.() ?? (window as any).Capacitor.platform) !== 'web')) ||
  /CapacitorWebView|KendaiWorksApp/i.test(navigator.userAgent);

if (isNative) {
  // ネイティブアプリではアセットがAPKに同梱されているためSW不要
  // 既存のSWがあれば登録解除してキャッシュを削除（古いSWの干渉を防ぐ）
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.getRegistrations().then(regs => {
      regs.forEach(reg => reg.unregister());
    }).catch(() => {});
    if ('caches' in window) {
      caches.keys().then(keys => {
        keys.forEach(key => caches.delete(key));
      }).catch(() => {});
    }
  }
} else {
  // Webブラウザ用: Service Worker を登録（プッシュ通知 + キャッシュ高速化）
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(err => {
        console.warn('[SW] registration failed:', err);
      });
    });
  }
}
