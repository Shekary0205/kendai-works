# iPhone アプリ版 (iOS) のビルドと公開の手順

Android 版と同じく、Capacitor で本番の画面 (https://kendai-works.vercel.app) をアプリの中に表示する作りです。
画面の更新は今まで通り Vercel に出すだけで iPhone アプリにも届きます。アプリ自体 (ios/ の中) を変えたときだけ、新しい版を App Store に出します。

## アプリの中身

| 項目 | 値 |
|---|---|
| アプリの識別子 (Bundle ID) | `com.kendaiworks.app` |
| 表示名 | KENDAI WORKS |
| 対応端末 | iPhone のみ (iPad では iPhone 用の表示で動く)、縦向きのみ |
| 対応 iOS | 15 以上 |
| 通知 | Firebase (Android と同じプロジェクト) 経由で Apple の通知に渡す |
| 端末のカレンダー | `ios/App/App/DeviceCalendarPlugin.swift` (Android の DeviceCalendarPlugin.java と同じ名前・同じ受け取り方) |

## 1. 準備 (最初の1回だけ)

1. **Apple Developer Program に登録する** (年99ドル、個人で登録)
   - https://developer.apple.com/programs/enroll/
   - 2段階認証を付けた Apple アカウント、本名、ご本人名義のクレジットカードが要ります。承認まで1〜2日かかることがあります。
2. **Mac に Xcode 26 以上を入れる** (App Store から)。2026年4月28日から、App Store に出すアプリは Xcode 26 以上で作る決まりです。
3. **iPhone を開発に使えるようにする**: iPhone を Mac につなぎ、iPhone の「設定 > プライバシーとセキュリティ > デベロッパモード」をオンにする。

## 2. Mac でビルドして動かす

```sh
cd "/Users/shekary/Documents/KENDAI WORKS/kendai-works"   # リポジトリの場所
git pull
npm ci
npx cap sync ios      # 設定とプラグインを ios/ に反映 (毎回)
npx cap open ios      # Xcode が開く
```

Xcode で:

1. 左の一覧で「App」を選び、「Signing & Capabilities」タブを開く。
2. 「Team」にご自身のチーム (個人名) を選ぶ。「Automatically manage signing」はオンのまま。
3. 「Push Notifications」が一覧に無ければ「+ Capability」から追加する (設定ファイル App.entitlements は入れてあります)。
4. 上の端末選びで、つないだ iPhone かシミュレーターを選んで ▶ を押す。

初回は Firebase などの部品のダウンロードで数分かかります。

## 3. 通知を使えるようにする

通知は実機 (iPhone) でだけ確認できます。シミュレーターでは届きません。

1. **Firebase に iPhone アプリを追加する**
   - Firebase コンソールで、Android 版と同じプロジェクトを開く → 「アプリを追加」→ iOS。
   - Apple バンドル ID に `com.kendaiworks.app` を入力して登録。
   - `GoogleService-Info.plist` をダウンロードして、スレッドに送ってください (中身は Android の google-services.json と同じ種類の設定で、リポジトリに入れて問題ありません)。
2. **Apple の通知用の鍵を Firebase に登録する**
   - https://developer.apple.com/account/resources/authkeys/list → 「+」→ 名前を付けて「Apple Push Notifications service (APNs)」にチェック → 作成。
   - `.p8` ファイルをダウンロード (1回しかダウンロードできないので大切に保管)。画面の「Key ID」と、右上の「Team ID」を控える。
   - Firebase コンソール → プロジェクトの設定 → Cloud Messaging → Apple アプリの構成 → 「APNs 認証キー」に `.p8`・Key ID・Team ID を登録。
3. **サーバーの通知の送り方を更新する** (本番の Edge Function への反映。シェカリさんの承認後に行う)
   - iPhone で通知音を鳴らす指定 (`apns.payload.aps.sound`) を足しています。Android の動きは変わりません。

`GoogleService-Info.plist` が無い版でもアプリは起動し、通知だけが使えない状態になります。

## 4. TestFlight で部内テスト

1. App Store Connect (https://appstoreconnect.apple.com) → 「マイ App」→「+」→ 新規 App。プラットフォーム iOS、名前 KENDAI WORKS、言語 日本語、バンドル ID `com.kendaiworks.app`、SKU は任意 (例 kendaiworks-ios)。
2. Xcode で端末選びを「Any iOS Device (arm64)」にして、メニュー「Product > Archive」。
3. 終わったら出る画面で「Distribute App」→「App Store Connect」→ そのまま進めてアップロード。
4. 15〜30分ほどで App Store Connect の「TestFlight」に出る。内部テスター (最大100人、App Store Connect に登録した人) は審査なしで、iPhone の「TestFlight」アプリから入れられる。

版を上げるときは、Xcode の「General」で Build の数字を1つ増やしてから Archive します。

## 5. App Store の審査に出すときの注意

- **審査用アカウント**: ログインが必要なアプリなので、ダミーデータ入りの団体に入ったアカウントを審査メモに書く。
- **審査メモで iPhone ならではの機能を案内する**: 通知、端末のカレンダーへの予定追加、カメラで領収書を撮る、共有ボタン。Web サイトを包んだだけのアプリは「機能が最小限 (4.2)」で落ちやすいため。
- **データの申告 (App のプライバシー)**、年齢区分の質問、スクリーンショット (6.9インチの iPhone)、サポート URL、プライバシーポリシー URL (https://kendai-works.vercel.app/privacy.html) を入力する。
- **暗号化の質問**: Info.plist で「独自の暗号化は使っていない」と答える設定 (ITSAppUsesNonExemptEncryption = NO) を入れてあるので、毎回の質問は出ません。

### 審査メモに書く文の例 (iPhone ならではの機能と、その場所)

審査の担当者がすぐ試せるよう、どの画面で何ができるかを書きます。

- 通知: 掲示板の新しい投稿などのお知らせが、iPhone の通知 (音つき) で届きます。
- カレンダー: 「スケジュール」で予定を開き「カレンダーに追加」→「カレンダー」で、iPhone のカレンダーの新しい予定の画面が、題名・日時・場所が入った状態で開きます。
- 共有: 予定の詳細の「共有」で、題名・日時・場所を iPhone の共有シートから LINE やメールなどに送れます。設定の「KENDAI WORKSのリンクを共有」や Excel・PDF の書き出しも同じ共有シートを使います。
- カメラ: 掲示板の投稿画面のカメラのボタン、会計の領収書・購入記録の「撮影」、備品の写真の「撮影」で、その場でカメラが開きます。

## 6. Appleでサインイン・LINEでログイン (1.0.2 から)

どちらも「設定で連携した人だけ」が使えます。アカウントを新しく作る入口にはしません。

- **Appleでサインイン**: 設定 >「Appleと連携」で Apple ID を結び付けると、ログイン画面の「Appleでサインイン」でログインできる。
  アプリは Apple の画面 (AuthenticationServices) から本人確認のしるし (identity token) を受け取り、Edge の `/apple/login`・`/apple/link` が
  Apple の公開鍵で確かめる。対応表は `apple_links` (migration 062)。ボタンは iOS アプリ (部品が入った版) だけに出る。
- **LINEでログイン**: LINE 公式の部品 (LINE SDK for iOS Swift、Swift Package `line-sdk-ios-swift` 5.18 以上) で LINE アプリを開き、
  受け取った ID トークンを Edge の `/line/login-idtoken` が確かめる (LINE 連携済みの人だけ)。
  ブラウザ版の「LINE の画面からサイトへ戻る」方式は、アプリでは戻り先が Safari になるため使わない。
- Apple の決まり (審査ガイドライン 4.8): 他社のログイン (LINE) を出すなら「Appleでサインイン」も並べる。両方を同じ版で出す。

### 最初に1回だけ必要な設定

1. **Apple Developer** (https://developer.apple.com/account/resources/identifiers/list) → Identifiers → `com.kendaiworks.app` →
   「Sign In with Apple」にチェック → Save。(Xcode の自動署名で付くこともあるが、先に付けておくと確実)
2. **LINE Developers** (https://developers.line.biz/console/) → ログインに使っている LINE Login チャネル →「LINEログイン設定」タブ →
   「iOSバンドルID」に `com.kendaiworks.app` を入れて更新。(ユニバーサルリンクは空のままでよい)
3. **Xcode**: 初回だけ Swift Package (LineSDK) の取得に少し時間がかかる。Signing & Capabilities に「Sign in with Apple」が出ていることを確認
   (App.entitlements に入れてある)。

### 審査メモに足す文 (英語)

```
Sign in with Apple and LINE Login (iOS app only) are offered on the login
screen for users who linked them in Settings ("Link with Apple" / "LINE").
They do not create new accounts. Account deletion (Settings > Account)
removes the link as well.
```

## 審査メモ (App Review Information の Notes) の下書き

審査担当者は英語で読むので、英語で書きます。`<…>` は提出時に埋めます。

```
KENDAI WORKS is a management app for university student organizations
(clubs and circles): schedules, attendance, accounting with receipts,
equipment, meeting minutes and announcements. Sign-in is required because
every screen shows the data of the organization the user belongs to.

Demo account (member of a sample organization with sample data):
  Email: <審査用アカウントのメール>
  Password: <パスワード>

iPhone features used by the app:
1. Push notifications - Settings tab > Notifications > turn on
   "Push notifications". New announcements, tasks and schedule changes
   are delivered as iOS notifications.
2. Add to the iPhone Calendar - Schedule tab > open any event >
   "Add to calendar" > "Calendar". The native iOS event editor opens
   with the event filled in.
3. Camera - Board tab > new post > camera button, or Accounting tab >
   open an expense request > Receipts > camera button. The iOS camera
   opens and the photo is attached. (Equipment photos also use the camera.)
4. Share sheet - Schedule tab > open any event > "Share" sends the
   title, date and place to LINE, Mail, etc. Settings > "Share the
   KENDAI WORKS link" and every Excel/PDF export also open the iOS share
   sheet, so files can be saved to Files or sent to another app.
```
