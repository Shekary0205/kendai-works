# KENDAI WORKS Android アプリ (TWA)

PWA を Android ネイティブアプリとしてラップする Trusted Web Activity (TWA) プロジェクトです。

## 必要な環境

- **Android Studio** (最新版推奨)
- **JDK 17** 以上
- **Android SDK 34**

## ビルド手順

### 1. Android Studio でプロジェクトを開く

1. Android Studio を起動
2. `File > Open` で `android/` フォルダを選択
3. Gradle sync が完了するまで待つ

### 2. アイコンの生成（推奨）

1. Android Studio で `app/src/main/res` を右クリック
2. `New > Image Asset` を選択
3. Icon Type: **Launcher Icons (Adaptive and Legacy)**
4. Foreground Layer: `Source Asset > Image` で `public/icon-512x512.svg` を選択
5. Background Layer: Color `#DBEAFE` を設定
6. `Next > Finish` でアイコンが全解像度に生成される

### 3. デバッグビルド

```bash
cd android
./gradlew assembleDebug
```

APK は `app/build/outputs/apk/debug/app-debug.apk` に生成されます。

### 4. リリースビルド（Google Play 公開用）

#### 4a. 署名キーの生成

```bash
keytool -genkey -v -keystore keystore.jks -keyalg RSA -keysize 2048 -validity 10000 -alias kendaiworks
```

#### 4b. SHA256 フィンガープリントの取得

```bash
keytool -list -v -keystore keystore.jks -alias kendaiworks | grep SHA256
```

#### 4c. assetlinks.json の更新

取得した SHA256 フィンガープリントを `public/.well-known/assetlinks.json` の
`sha256_cert_fingerprints` に設定し、Web アプリをデプロイ。

**重要**: この設定により、TWA でアドレスバーが非表示になります。

#### 4d. build.gradle の署名設定

`app/build.gradle` の `signingConfigs > release` を編集：

```groovy
signingConfigs {
    release {
        storeFile file('keystore.jks')
        storePassword 'your-store-password'
        keyAlias 'kendaiworks'
        keyPassword 'your-key-password'
    }
}
```

`buildTypes > release` の `signingConfig` 行のコメントを解除。

#### 4e. AAB をビルド

```bash
./gradlew bundleRelease
```

AAB は `app/build/outputs/bundle/release/app-release.aab` に生成されます。

### 5. Google Play に公開

1. [Google Play Console](https://play.google.com/console) にアクセス
2. 新しいアプリを作成
3. AAB ファイルをアップロード
4. ストア情報（スクリーンショット、説明文等）を入力
5. 審査に提出

## Digital Asset Links（重要）

TWA でアドレスバーを非表示にするには、Web サイトと Android アプリ間の
Digital Asset Links 検証が必要です。

1. `public/.well-known/assetlinks.json` に正しい SHA256 フィンガープリントを設定
2. Web アプリをデプロイ
3. `https://kendai-works.vercel.app/.well-known/assetlinks.json` でアクセスできることを確認

Google Play 署名を使用する場合は、Play Console の署名キーの SHA256 も追加してください。

## トラブルシューティング

- **アドレスバーが表示される**: assetlinks.json の SHA256 が正しいか確認
- **プッシュ通知が来ない**: PWA の Service Worker がそのまま動作するため、通常は問題なし
- **白い画面が表示される**: ネットワーク接続を確認。オフライン対応が必要な場合は Service Worker にキャッシュ戦略を追加
