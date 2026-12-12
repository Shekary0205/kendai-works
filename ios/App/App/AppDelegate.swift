import UIKit
import Capacitor
import FirebaseCore
import FirebaseMessaging
import LineSDK

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?

    /// Firebase の設定ファイル (GoogleService-Info.plist) が入っているときだけ通知を使う。
    /// 入っていない版でもアプリ自体は起動できるようにする
    private var firebaseReady = false

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        if Bundle.main.path(forResource: "GoogleService-Info", ofType: "plist") != nil {
            FirebaseApp.configure()
            firebaseReady = true
        } else {
            NSLog("[KENDAI WORKS] GoogleService-Info.plist が無いので通知は使えません")
        }
        return true
    }

    /// LINE アプリでログインして戻ってきたとき (シーンを使わない経路で届いた場合の予備)
    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        if LoginManager.shared.isSetupFinished, LoginManager.shared.application(app, open: url, options: options) {
            return true
        }
        return ApplicationDelegateProxy.shared.application(app, open: url, options: options)
    }

    // MARK: - 通知 (Android と同じ Firebase の宛先に揃える)

    /// Apple から端末の宛先を受け取ったら、Firebase の宛先 (FCM トークン) に変えて画面側へ渡す。
    /// サーバーは Android と同じ送り方 (FCM) で iPhone にも届けられる
    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        guard firebaseReady else {
            NotificationCenter.default.post(name: .capacitorDidFailToRegisterForRemoteNotifications,
                                            object: NSError(domain: "KendaiWorks", code: 1,
                                                            userInfo: [NSLocalizedDescriptionKey: "Firebase が未設定です"]))
            return
        }
        Messaging.messaging().apnsToken = deviceToken
        Messaging.messaging().token { token, error in
            if let error = error {
                NotificationCenter.default.post(name: .capacitorDidFailToRegisterForRemoteNotifications, object: error)
            } else if let token = token {
                NotificationCenter.default.post(name: .capacitorDidRegisterForRemoteNotifications, object: token)
            }
        }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        NotificationCenter.default.post(name: .capacitorDidFailToRegisterForRemoteNotifications, object: error)
    }

    // MARK: - 画面 (シーン) の設定

    func application(_ application: UIApplication,
                     configurationForConnecting connectingSceneSession: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default Configuration",
                                          sessionRole: connectingSceneSession.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
}
