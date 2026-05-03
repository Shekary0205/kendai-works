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
    // captureInput は WebView がハードウェアキーイベントを横取りする設定。
    // true にすると Android WebView の IME (日本語入力) と衝突して
    // 入力中の文字が確定できなくなるため、明示的に false にする。
    captureInput: false,
    webContentsDebuggingEnabled: true,
    // ネイティブアプリ判定用にユーザーエージェントへ識別子を追加
    appendUserAgent: 'CapacitorWebView KendaiWorksApp',
  },
  plugins: {
    // CapacitorHttp: 一旦無効化（段階1検証で問題発生のため）
    // 段階2で必要に応じて再導入する
    CapacitorHttp: {
      enabled: false,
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
