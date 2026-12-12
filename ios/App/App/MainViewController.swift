import UIKit
import Capacitor

/// アプリの画面。Capacitor の標準の画面に、アプリ独自の処理 (端末のカレンダー、Apple・LINE でのログイン) を登録する
class MainViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(DeviceCalendarPlugin())
        bridge?.registerPluginInstance(AppleSignInPlugin())
        bridge?.registerPluginInstance(LineLoginPlugin())
    }
}
