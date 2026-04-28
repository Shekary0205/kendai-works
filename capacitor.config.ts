import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.kendaiworks.twa',
  appName: 'KENDAI WORKS',
  webDir: 'dist',
  // Vercelにホストされた本番Webアプリを WebView で読み込む
  // これにより認証・DB接続・CORSすべて従来通り動作する
  // ネイティブAPI（プッシュ通知等）は Capacitor プラグイン経由で利用可能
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
