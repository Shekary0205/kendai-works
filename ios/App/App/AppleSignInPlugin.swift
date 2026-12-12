import Foundation
import UIKit
import AuthenticationServices
import Capacitor

/// 「Appleでサインイン」の画面を出し、Apple が発行した本人確認のしるし (identity token) を画面側へ返す。
/// しるしが本物かどうか・誰のアカウントに結び付いているかはサーバー (/apple/login・/apple/link) が確かめる。
/// nonce には、画面側が作った使い捨ての文字列の SHA-256 (16進) を受け取り、そのまま Apple に渡す
@objc(AppleSignInPlugin)
public class AppleSignInPlugin: CAPPlugin, CAPBridgedPlugin, ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding {
    public let identifier = "AppleSignInPlugin"
    public let jsName = "AppleSignIn"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "signIn", returnType: CAPPluginReturnPromise)
    ]

    private var pendingCall: CAPPluginCall?
    private var controller: ASAuthorizationController?

    @objc func signIn(_ call: CAPPluginCall) {
        guard let nonce = call.getString("nonce"), !nonce.isEmpty else {
            call.reject("nonce が必要です")
            return
        }
        DispatchQueue.main.async {
            if let previous = self.pendingCall {
                previous.reject("別のサインインが始まりました", "canceled")
            }
            let request = ASAuthorizationAppleIDProvider().createRequest()
            // 連携の確認に使うのは Apple の利用者番号だけ。メールは連携した Apple ID を設定に表示するためだけに受け取る
            request.requestedScopes = [.email]
            request.nonce = nonce
            let controller = ASAuthorizationController(authorizationRequests: [request])
            controller.delegate = self
            controller.presentationContextProvider = self
            self.pendingCall = call
            self.controller = controller
            controller.performRequests()
        }
    }

    public func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor {
        return bridge?.viewController?.view.window ?? UIWindow()
    }

    public func authorizationController(controller: ASAuthorizationController, didCompleteWithAuthorization authorization: ASAuthorization) {
        defer { finish() }
        guard let call = pendingCall else { return }
        guard let credential = authorization.credential as? ASAuthorizationAppleIDCredential,
              let tokenData = credential.identityToken,
              let token = String(data: tokenData, encoding: .utf8) else {
            call.reject("Appleから情報を受け取れませんでした")
            return
        }
        call.resolve([
            "identityToken": token,
            "user": credential.user,
            "email": credential.email ?? ""
        ])
    }

    public func authorizationController(controller: ASAuthorizationController, didCompleteWithError error: Error) {
        defer { finish() }
        guard let call = pendingCall else { return }
        if let e = error as? ASAuthorizationError, e.code == .canceled {
            call.reject("キャンセルしました", "canceled")
        } else {
            call.reject(error.localizedDescription, "failed")
        }
    }

    private func finish() {
        pendingCall = nil
        controller = nil
    }
}
