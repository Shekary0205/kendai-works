import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import "./index.css";

createRoot(document.getElementById("root")!).render(<App />);

// Service Worker を即時登録（プッシュ通知 + キャッシュによる高速化）
// Capacitorアプリ・Webブラウザ両方で登録: Vercelからロードしたアセットをキャッシュして
// 2回目以降の起動を高速化する
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(err => {
      console.warn('[SW] registration failed:', err);
    });
  });
}
