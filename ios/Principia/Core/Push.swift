import Foundation
import UIKit
import UserNotifications

/// Push notifications (docs/IOS.md, CLI-FIRST.md §13.4). The app asks for permission, registers with APNs and hands the
/// device token to the paired Mac (`MacPushRegistration`). When an agent's irreversible command waits for the founder,
/// the Mac sends one push through the founder's cloud (the relay that holds the APNs key): a title with no work content
/// and the card's ask id. The notification offers Approve and Deny (Approve needs the phone unlocked); a tap opens Needs
/// you. When the card is decided or expires, a last push replaces it with the outcome.
protocol PushRegistration: Sendable {
    /// a new or changed APNs device token, and the Mac it is for
    func register(apnsToken: String, mac: String) async throws
    func unregister() async
}

/// Before pairing: remembers the token locally so Settings can show "ready", sends nothing.
struct DeferredPushRegistration: PushRegistration {
    static let key = "principia.push.token"
    func register(apnsToken: String, mac: String) async throws {
        UserDefaults.standard.set(apnsToken, forKey: Self.key)
    }
    func unregister() async {
        UserDefaults.standard.removeObject(forKey: Self.key)
    }
}

/// Paired: the token goes to the Mac (POST /api/push), which keeps it with this device only.
struct MacPushRegistration: PushRegistration {
    let api: APIClient
    /// APNs' environment this build's token belongs to
    static var environment: String {
        #if DEBUG
        return "sandbox"
        #else
        return "production"
        #endif
    }
    func register(apnsToken: String, mac: String) async throws {
        UserDefaults.standard.set(apnsToken, forKey: DeferredPushRegistration.key)
        try await api.pushRegister(token: apnsToken, environment: Self.environment)
    }
    func unregister() async {
        UserDefaults.standard.removeObject(forKey: DeferredPushRegistration.key)
        try? await api.pushRegister(token: nil, environment: Self.environment)
    }
}

/// What a notification asks the app to do.
enum PushAction: Equatable, Sendable {
    /// tapped: open Needs you
    case open
    /// Approve / Deny on the notification itself
    case answer(askId: String, optionId: String)

    static let category = "PRINCIPIA_APPROVAL"
    /// money, a customer email, a public post (CLI-FIRST.md §5): approved only on the card that shows all of it, so
    /// the notification offers Deny and a tap that opens Needs you, never Approve
    static let reviewCategory = "PRINCIPIA_REVIEW"
    static let approveId = "PRINCIPIA_APPROVE"
    static let denyId = "PRINCIPIA_DENY"

    /// The action for a notification response: its action id, its category and its payload's ask id (nothing else
    /// rides in a push). An Approve from any category but the approval one is never an answer: it opens the card.
    static func from(actionIdentifier: String, userInfo: [AnyHashable: Any], category: String) -> PushAction? {
        guard let askId = userInfo["askId"] as? String, askId.hasPrefix("ask_") else { return nil }
        switch actionIdentifier {
        case approveId: return category == Self.category ? .answer(askId: askId, optionId: "approve") : .open
        case denyId: return .answer(askId: askId, optionId: "deny")
        case UNNotificationDefaultActionIdentifier: return .open
        default: return nil
        }
    }

    /// Approve needs the phone unlocked; Deny runs nothing, so it does not.
    static var notificationCategory: UNNotificationCategory {
        let approve = UNNotificationAction(identifier: approveId, title: "Approve", options: [.authenticationRequired])
        let deny = UNNotificationAction(identifier: denyId, title: "Deny", options: [.destructive])
        return UNNotificationCategory(identifier: category, actions: [approve, deny], intentIdentifiers: [], options: [])
    }

    /// Deny only: the founder approves money, a customer email or a public post on its full content in Needs you.
    static var reviewCategoryValue: UNNotificationCategory {
        let deny = UNNotificationAction(identifier: denyId, title: "Deny", options: [.destructive])
        return UNNotificationCategory(identifier: reviewCategory, actions: [deny], intentIdentifiers: [], options: [])
    }
}

@MainActor
final class PushManager: ObservableObject {
    static let shared = PushManager()
    @Published private(set) var status: UNAuthorizationStatus = .notDetermined
    @Published private(set) var token: String?
    @Published private(set) var error: String?
    var registration: PushRegistration = DeferredPushRegistration()
    var mac: String?
    /// set by the app model once paired: what Approve, Deny and a tap do
    var onAction: (@MainActor (PushAction) async -> Void)?
    /// a response that came before the app model was ready (a cold launch from the notification)
    private var pending: [PushAction] = []

    func refresh() async {
        status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        token = UserDefaults.standard.string(forKey: DeferredPushRegistration.key)
    }

    /// asks once (the system shows its own prompt), then registers with APNs
    func enable() async {
        do {
            let ok = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound])
            await refresh()
            if ok { UIApplication.shared.registerForRemoteNotifications() }
        } catch {
            self.error = error.localizedDescription
        }
    }

    func didRegister(_ deviceToken: Data) {
        let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
        token = hex
        error = nil
        guard let mac else { return }
        Task { try? await registration.register(apnsToken: hex, mac: mac) }
    }

    /// Paired again (or launched): the token this phone already has goes to the Mac.
    func reregister() async {
        await refresh()
        guard status == .authorized else { return }
        if let token, let mac { try? await registration.register(apnsToken: token, mac: mac) }
        UIApplication.shared.registerForRemoteNotifications()
        let queued = pending
        pending = []
        for a in queued { await onAction?(a) }
    }

    func handle(_ action: PushAction) async {
        if let onAction { await onAction(action) } else { pending.append(action) }
    }

    func didFail(_ e: Error) {
        // a build without the Push Notifications capability (a free personal team) lands here: fine, nothing breaks
        error = e.localizedDescription
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        UNUserNotificationCenter.current().setNotificationCategories([PushAction.notificationCategory, PushAction.reviewCategoryValue])
        return true
    }
    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Task { @MainActor in PushManager.shared.didRegister(deviceToken) }
    }
    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        Task { @MainActor in PushManager.shared.didFail(error) }
    }
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .list]
    }
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let info = response.notification.request.content.userInfo
        let category = response.notification.request.content.categoryIdentifier
        guard let action = PushAction.from(actionIdentifier: response.actionIdentifier, userInfo: info, category: category) else { return }
        await PushManager.shared.handle(action)
    }
}
