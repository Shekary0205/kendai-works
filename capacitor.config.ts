import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.kendaiworks.twa',
  appName: 'KENDAI WORKS',
  webDir: 'dist',
  // APKに同梱したdist/から起動（ロード時間ゼロ）
  // 認証トークンは Capacitor Preferences で永続化されるため確実に動作する
  server: {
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
