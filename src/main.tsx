import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import "./index.css";
import { initSupabaseStorage } from "./utils/supabase/client";

// ネイティブ環境では Capacitor Preferences から localStorage へトークンを復元
// Reactレンダー前に完了させて、最初のセッション読み取りで確実にトークンを返せるようにする
async function bootstrap() {
  await initSupabaseStorage().catch(err => {
    console.warn('[bootstrap] supabase storage init failed:', err);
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
