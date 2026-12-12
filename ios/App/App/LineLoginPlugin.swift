import Foundation
import UIKit
import Capacitor
import LineSDK

/// iOS アプリの「LINEでログイン」。LINE の公式の部品 (LINE SDK) で LINE アプリを開き、
/// LINE が発行した ID トークンを画面側へ返す。誰のアカウントかはサーバー (/line/login-idtoken) が確かめる。
/// (ブラウザ版と同じ「LINE の画面からサイトへ戻る」方式は、アプリでは戻り先が Safari になり使えない)
@objc(LineLoginPlugin)
public class LineLoginPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "LineLoginPlugin"
    public let jsName = "LineLogin"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "login", returnType: CAPPluginReturnPromise)
    ]

    @objc func login(_ call: CAPPluginCall) {
        guard let channelId = call.getString("channelId"), !channelId.isEmpty,
              let nonce = call.getString("nonce"), !nonce.isEmpty else {
            call.reject("channelId と nonce が必要です")
            return
        }
        DispatchQueue.main.async {
            let manager = LoginManager.shared
            // チャネル ID はサーバーの設定 (/line/login-config) から受け取る。設定は起動後に1回だけできる
            if !manager.isSetupFinished {
                manager.setup(channelID: channelId, universalLinkURL: nil)
            }
            var parameters = LoginManager.Parameters()
            parameters.IDTokenNonce = nonce
            // 公式アカウントを友だち追加していない人に、追加を勧める (ブラウザ版と同じ)
            parameters.botPromptStyle = .normal
            parameters.allowRecreatingLoginProcess = true
            manager.login(permissions: [.profile, .openID], in: self.bridge?.viewController, parameters: parameters) { result in
                switch result {
                case .success(let loginResult):
                    guard let idToken = loginResult.accessToken.IDTokenRaw else {
                        call.reject("LINEから情報を受け取れませんでした")
                        return
                    }
                    call.resolve(["idToken": idToken])
                    // アプリの中に LINE の鍵を残さない (ログインはサーバーが発行するものに切り替わる)
                    manager.logout { _ in }
                case .failure(let error):
                    if error.isUserCancelled {
                        call.reject("キャンセルしました", "canceled")
                    } else {
                        call.reject(error.localizedDescription, "failed")
                    }
                }
            }
        }
    }
}
