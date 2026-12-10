import Foundation
import UIKit
import EventKit
import EventKitUI
import Capacitor

/// 端末のカレンダーの「新しい予定」画面を、予定の中身を入れた状態で開く。
/// Android の DeviceCalendarPlugin.java と同じ名前・同じ受け取り方 (title, description, location, begin, end)。
/// 保存するかどうかは利用者がこの画面で決める (アプリが勝手に書き込むことはない)
@objc(DeviceCalendarPlugin)
public class DeviceCalendarPlugin: CAPPlugin, CAPBridgedPlugin, EKEventEditViewDelegate {
    public let identifier = "DeviceCalendarPlugin"
    public let jsName = "DeviceCalendar"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "addEvent", returnType: CAPPluginReturnPromise)
    ]

    private let store = EKEventStore()
    private var pendingCall: CAPPluginCall?

    @objc func addEvent(_ call: CAPPluginCall) {
        guard let begin = call.getDouble("begin"), let end = call.getDouble("end") else {
            call.reject("begin と end が必要です")
            return
        }
        let title = call.getString("title") ?? "予定"
        let notes = call.getString("description")
        let location = call.getString("location")

        let present = { [weak self] in
            guard let self = self else { return }
            DispatchQueue.main.async {
                let event = EKEvent(eventStore: self.store)
                event.title = title
                event.notes = notes
                event.location = location
                event.startDate = Date(timeIntervalSince1970: begin / 1000)
                event.endDate = Date(timeIntervalSince1970: end / 1000)

                let editor = EKEventEditViewController()
                editor.eventStore = self.store
                editor.event = event
                editor.editViewDelegate = self
                self.pendingCall = call
                self.bridge?.viewController?.present(editor, animated: true)
            }
        }

        if #available(iOS 17.0, *) {
            // iOS 17 以降は、この画面を出すだけならカレンダーの許可は要らない
            present()
        } else {
            store.requestAccess(to: .event) { granted, _ in
                if granted {
                    present()
                } else {
                    call.reject("カレンダーへのアクセスが許可されていません", "NO_PERMISSION")
                }
            }
        }
    }

    public func eventEditViewController(_ controller: EKEventEditViewController, didCompleteWith action: EKEventEditViewAction) {
        controller.dismiss(animated: true)
        pendingCall?.resolve()
        pendingCall = nil
    }
}
