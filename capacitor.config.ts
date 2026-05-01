import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.kendaiworks.twa',
  appName: 'KENDAI WORKS',
  webDir: 'dist',
  // Vercel本番URLをWebViewで読み込む（DB接続・認証が確実に動作する構成）
  // ロード時間はService Workerキャッシュで2回目以降高速化される
  server: {
    url: 'https://kendai-works.vercel.app',
    cleartext: false,
    androidScheme: 'https',
  },
  android: {
    allowMixedContent: false,
    captureInput: true,
    webContentsDebuggingEnabled: true,
    // ネイティブアプリ判定用にユーザーエージェントへ識別子を追加
    appendUserAgent: 'CapacitorWebView KendaiWorksApp',
  },
  plugins: {
    // CapacitorHttp: fetch() と XMLHttpRequest をネイティブHTTPに自動置換
    // WebViewのCORS制約を完全に回避し、認証付きAPI呼び出しを安定化
    CapacitorHttp: {
      enabled: true,
    },
    SplashScreen: {
      launchShowDuration: 1000,
      launchAutoHide: true,
      backgroundColor: '#ffffff',
      androidScaleType: 'CENTER_CROP',
      showSpinner: false,
      androidSpinnerStyle: 'small',
      splashImmersive: true,
      splashFullScreen: true,
    },
    PushNotifications: {
      presentationOptions: ['badge', 'sound', 'alert'],
    },
    StatusBar: {
      style: 'DARK',
      backgroundColor: '#3b82f6',
    },
  },
};

export default config;
