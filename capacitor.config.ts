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
    // WebView のリモートデバッグは指定しない (既定: debug ビルドだけ有効・release ビルドでは無効)。
    // true 固定だと release 版でも USB 接続した PC から chrome://inspect でセッションを抜き出せる。
    // ネイティブアプリ判定用にユーザーエージェントへ識別子を追加
    appendUserAgent: 'CapacitorWebView KendaiWorksApp',
  },
  ios: {
    // 画面の端 (上の切り欠き・下のバー) の余白は、画面側の CSS (env(safe-area-inset-*)) で取る。
    // ホーム画面に追加した iPhone 版と同じ見え方にするため、WebView 側では余白を足さない
    contentInset: 'never',
    backgroundColor: '#ffffff',
    // Android と同じ識別子。画面側はこれでアプリ版かどうかを見分ける
    appendUserAgent: 'CapacitorWebView KendaiWorksApp',
  },
  plugins: {
    // CapacitorHttp: 一旦無効化（段階1検証で問題発生のため）
    // 段階2で必要に応じて再導入する
    CapacitorHttp: {
      enabled: false,
    },
    SplashScreen: {
      // 起動画面 (アイコンと同じ淡い青の地にアイコンの絵) は画面が描かれたら main.tsx が閉じる。これは閉じられなかったときの上限
      launchShowDuration: 3000,
      launchAutoHide: true,
      launchFadeOutDuration: 200,
      backgroundColor: '#dbeafe',
      androidScaleType: 'CENTER_CROP',
      showSpinner: false,
      androidSpinnerStyle: 'small',
      splashImmersive: true,
      splashFullScreen: true,
    },
    PushNotifications: {
      presentationOptions: ['badge', 'sound', 'alert'],
    },
    // 画面の端 (ステータスバー・ジェスチャーバー) の余白は、アプリ側 (MainActivity) で
    // 確実に確保する。Capacitor 8 の自動処理は WebView のバージョンで挙動が変わり、
    // ヘッダーが時計に重なる/上に白い帯が出るなど、画面ごとにばらつくため使わない
    SystemBars: {
      insetsHandling: 'disable',
    },
  },
};

export default config;
