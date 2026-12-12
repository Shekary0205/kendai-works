import UIKit
import Capacitor

/// アプリの画面。Capacitor の標準の画面に、アプリ独自の処理 (端末のカレンダー) を登録する
class MainViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(DeviceCalendarPlugin())
        // Safari と同じく、画面の左端から右へなぞると1つ前の画面に戻れるようにする (WKWebView の既定はオフ)。
        // 画面側は画面の切り替えやモーダルを履歴に積んでいる (App.tsx・Dashboard.tsx・hooks/modalHistory.ts) ので、
        // 戻ると popstate が届き、ブラウザの戻ると同じ動きになる
        webView?.allowsBackForwardNavigationGestures = true
    }
}
