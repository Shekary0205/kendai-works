# Play ストア公開・テスト公開の手順（Android）

アプリ（`com.kendaiworks.twa`）は Capacitor 8 の WebView で本番サイト
`https://kendai-works.vercel.app` を表示する作りです。一度テスト版を配布すれば、
画面や機能の改修は Vercel にデプロイするだけでテスターに届きます（Play への再提出は不要）。
再提出が要るのは、Android 側（`android/` 配下、Capacitor、権限、アイコンなど）を変えたときだけです。

> ストアの要件は変わります。迷ったら Play Console の案内と
> [公式ヘルプ](https://support.google.com/googleplay/android-developer/answer/14151465)
> を優先してください。

## 1. 今回のコード側の対応（済み）

- Capacitor 6 → 8、`targetSdk` / `compileSdk` 35 → 36、`minSdk` 22 → 24
- Android Gradle Plugin 8.13.0 / Gradle 8.14.3 / google-services 4.4.4（Capacitor 8 の標準構成）
- アプリのバージョンを `versionCode 3` / `versionName 1.1.0` に更新
- Capacitor 6 用の回避スクリプト（`scripts/patch-capacitor-proguard.sh`）を削除
- Android のビルドには **JDK 21** が必要（Android Studio 付属の JBR 21 でよい）。Mac に無い場合は
  `brew install --cask temurin@21` で入れ、`export JAVA_HOME=$(/usr/libexec/java_home -v 21)` を実行してからビルドする。
  「Cannot find a Java installation ... languageVersion=21」と出たら JDK 21 が見つかっていない状態。

## 2. シェカリさんにやっていただくこと（ご本人にしかできない作業）

### 2-1. アップロード鍵（署名鍵）を作る ※最重要・紛失注意

Mac のターミナルで（保存先は好きな場所でよいが **リポジトリの外**）:

```sh
keytool -genkeypair -v -storetype PKCS12 \
  -keystore ~/kendai-works-upload.keystore \
  -alias kendai-upload -keyalg RSA -keysize 2048 -validity 10000
```

- パスワードは自分で決めて、パスワード管理アプリなどに保管する。
- `kendai-works-upload.keystore` ファイルは **2か所以上にバックアップ**（クラウド＋外付けなど）。
  リポジトリや Git には絶対に入れない。
- 以前に鍵を作っていないか確認する（`kendai-upload` という別名の `.keystore` / `.jks` が
  手元にないか）。すでに Play に登録済みの鍵があれば、新しく作らずそれを使う。

### 2-2. 署名設定ファイルを置く

```sh
cp android/keystore.properties.template android/keystore.properties
```

中の `storeFile`（keystore の絶対パス）とパスワード 2 つを書き換える。
このファイルは `.gitignore` 済みでリポジトリには入らない。

### 2-3. リリース用ファイル（AAB）をビルドする

```sh
npm ci
npx cap sync android
cd android && ./gradlew bundleRelease
```

できあがり: `android/app/build/outputs/bundle/release/app-release.aab`
（ビルドで詰まったら、エラー文をそのまま共有してください。この環境には Android SDK がなく、
ビルドの実機確認は未実施です）

### 2-4. Play Console での操作

1. 「アプリを作成」→ アプリ名 `KENDAI WORKS`、言語は日本語、無料、アプリ（ゲームではない）。
2. 「Play アプリ署名」は **有効のまま**にする（既定）。上の鍵は「アップロード鍵」として使われる。
3. 「テスト」→「クローズドテスト」でトラックを作り、AAB をアップロード。
4. 「テスター」にメールアドレスの一覧（Google アカウント）を登録し、表示される
   **参加用リンク**をテスターに送る。
5. アプリのコンテンツ関連の申告（公開前に必要）:
   - プライバシーポリシーの URL（Web 上に公開されたページ）
   - データセーフティ（収集するデータ: 氏名・学籍番号・メールなど、暗号化通信、削除の依頼方法）
   - アカウント削除の方法の案内（アカウントを作るアプリのため）
   - 広告なし、対象年齢、コンテンツのレーティング、ニュースアプリではない等の質問
   - **審査用アカウント**（ログイン情報）を「アプリへのアクセス」に登録
     （審査担当者が使えるテスト用の学生アカウントを 1 つ用意）
6. 通知（`POST_NOTIFICATIONS`）を使うので、権限の使いみちを聞かれたら「メッセージ・タスク・予定の通知」と答える。

### 2-5. テスターを集める

- 2023 年 11 月以降に作った個人の開発者アカウントは、**12 人以上のテスターが 14 日間
  連続でクローズドテストに参加**したあとに、本番公開の申請ができる。
- 参加者は Play ストアでテスト用リンクから「テスターになる」→ アプリをインストールした状態を
  14 日間保つ必要がある（途中で抜けると日数が数え直しになるので、**13〜15 人**集めておくと安心）。
- 学生の Android 端末の人を中心に。iPhone の人は対象外。
- テスト期間中も、普段どおり使ってもらい、意見を集めておく（本番申請の質問で聞かれます）。

### 2-6. 組織アカウントの場合

開発者アカウントが「組織」なら 12 人のルールは対象外のことがあります。
アカウントの種類は Play Console の「設定 → 開発者アカウント」で確認できます。

## 3. 公開前にコードで直す・確認すること

| 項目 | 状況 |
| --- | --- |
| `public/.well-known/assetlinks.json` のプレースホルダ | このアプリは TWA ではなく Capacitor の WebView なので **不要**。ただし将来 Web リンクをアプリで直接開く（App Links）場合は、Play Console の「アプリの署名」の SHA-256 を入れる。今は触らない。 |
| 画面の端（ステータスバー・ナビゲーションバー） | target 36 では端末の端までアプリ画面が広がる前提。実機で上下の余白・ボタンの重なりを確認する。 |
| 戻るボタン | Android 16 の「予測型の戻る」に対応済みの Capacitor 8 だが、ダイアログ・画面遷移で期待どおり戻れるか実機で確認する。 |
| 通知 | Android 13 以上は通知の許可ダイアログが出る。許可して届くか確認。`google-services.json` は Firebase の設定なのでそのまま。 |
| タブレット・折りたたみ端末 | Android 16 では向き固定が効かなくなる。横向きで崩れないか確認。 |
| 外部ブラウザを開く機能（Google ドライブ連携など） | アプリ版では連携なしで進める方針のため、画面から非表示にする対応は別途検討。 |

## 4. テスト版の更新の流れ

- 画面・機能の改修: `main` にマージ → Vercel が自動デプロイ → テスターには次回起動で反映。
- Android 側の改修（権限・アイコン・Capacitor の更新など）: `versionCode` を 1 つ増やして
  `./gradlew bundleRelease` → Play Console で新しい AAB を同じトラックにアップロード。
