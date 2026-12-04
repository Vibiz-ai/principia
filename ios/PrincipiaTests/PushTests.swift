import XCTest
import UserNotifications
@testable import Principia

/// Approval pushes (CLI-FIRST.md §13.4): the token goes to the Mac, the notification's actions answer by ask id only.
final class PushTests: XCTestCase {
    let target = APITarget(mac: "https://quiet-tree-42.trycloudflare.com", site: "https://principia-phone.vibiz.dev", token: "tok_abcdefghijklmnop")

    func testRegisterSendsTheTokenAndEnvironmentToTheMac() async throws {
        let t = FakeTransport { _ in (200, #"{"push":"on"}"#) }
        let api = APIClient(transport: t, target: target)
        try await MacPushRegistration(api: api).register(apnsToken: String(repeating: "ab", count: 32), mac: target.mac)
        let req = try XCTUnwrap(t.requests.first)
        XCTAssertEqual(req.url?.absoluteString, "https://quiet-tree-42.trycloudflare.com/api/push")
        XCTAssertEqual(req.httpMethod, "POST")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Authorization"), "Bearer tok_abcdefghijklmnop")
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: req.httpBody ?? Data()) as? [String: Any])
        XCTAssertEqual(body["token"] as? String, String(repeating: "ab", count: 32))
        XCTAssertEqual(body["environment"] as? String, MacPushRegistration.environment)
    }

    func testUnregisterTurnsPushOffWithANullToken() async throws {
        let t = FakeTransport { _ in (200, #"{"push":"off"}"#) }
        await MacPushRegistration(api: APIClient(transport: t, target: target)).unregister()
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: t.requests.first?.httpBody ?? Data()) as? [String: Any])
        XCTAssertTrue(body["token"] is NSNull)
    }

    func testAnswerByIdPostsTheOptionToTheAskAlone() async throws {
        let t = FakeTransport { _ in (200, "{}") }
        try await APIClient(transport: t, target: target).answerAskById("ask_12", optionId: "approve")
        let req = try XCTUnwrap(t.requests.first)
        XCTAssertEqual(req.url?.path, "/api/asks/ask_12/answer")
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: req.httpBody ?? Data()) as? [String: String])
        XCTAssertEqual(body, ["optionId": "approve"])
    }

    func testActionsFromANotification() {
        let info: [AnyHashable: Any] = ["askId": "ask_9", "aps": ["alert": ["title": "Approval needed: a delete"]]]
        let cat = PushAction.category
        XCTAssertEqual(PushAction.from(actionIdentifier: PushAction.approveId, userInfo: info, category: cat), .answer(askId: "ask_9", optionId: "approve"))
        XCTAssertEqual(PushAction.from(actionIdentifier: PushAction.denyId, userInfo: info, category: cat), .answer(askId: "ask_9", optionId: "deny"))
        XCTAssertEqual(PushAction.from(actionIdentifier: UNNotificationDefaultActionIdentifier, userInfo: info, category: cat), .open)
        // a push that is not an approval card does nothing
        XCTAssertNil(PushAction.from(actionIdentifier: PushAction.approveId, userInfo: ["askId": "nope"], category: cat))
        XCTAssertNil(PushAction.from(actionIdentifier: PushAction.approveId, userInfo: [:], category: cat))
    }

    /// CLI-FIRST.md §5: money, a customer email, a public post are approved on the card that shows all of it.
    func testAReviewCardIsNeverApprovedFromTheNotification() {
        let info: [AnyHashable: Any] = ["askId": "ask_7", "aps": ["alert": ["title": "Approval needed: spending money"]]]
        let review = PushAction.reviewCategoryValue
        XCTAssertEqual(review.identifier, "PRINCIPIA_REVIEW")
        XCTAssertEqual(review.actions.map(\.identifier), [PushAction.denyId])
        // even an Approve that somehow arrives for it only opens the card
        XCTAssertEqual(PushAction.from(actionIdentifier: PushAction.approveId, userInfo: info, category: PushAction.reviewCategory), .open)
        XCTAssertEqual(PushAction.from(actionIdentifier: PushAction.approveId, userInfo: info, category: ""), .open)
        XCTAssertEqual(PushAction.from(actionIdentifier: PushAction.denyId, userInfo: info, category: PushAction.reviewCategory), .answer(askId: "ask_7", optionId: "deny"))
    }

    func testApproveNeedsTheUnlockedPhone() {
        let c = PushAction.notificationCategory
        XCTAssertEqual(c.identifier, "PRINCIPIA_APPROVAL")
        XCTAssertTrue(c.actions.first { $0.identifier == PushAction.approveId }!.options.contains(.authenticationRequired))
    }

    func testExpiryWords() {
        let now = Date(timeIntervalSince1970: 1_000_000)
        let f = ISO8601DateFormatter()
        XCTAssertEqual(Words.expiry(f.string(from: now.addingTimeInterval(24 * 60)), now: now), "Expires in 24 min. If nobody answers, nothing is done.")
        XCTAssertEqual(Words.expiry(f.string(from: now.addingTimeInterval(-5)), now: now), "Expired: nothing was done.")
        XCTAssertNil(Words.expiry(nil, now: now))
    }

    func testAnApprovalCardDecodesItsExpiry() throws {
        let json = #"{"id":"ask_1","title":"An agent in Acme wants to remove a task","question":"principia task remove","detail":"{}","who":null,"options":[{"id":"approve","label":"Approve","kind":"allow"},{"id":"deny","label":"Deny","kind":"deny"}],"text":false,"at":"2026-12-04T10:00:00.000Z","open":null,"approval":{"command":"task remove","expiresAt":"2026-12-04T10:30:00.000Z"}}"#
        let a = try JSONDecoder().decode(PhoneAsk.self, from: Data(json.utf8))
        XCTAssertEqual(a.approval?.command, "task remove")
        XCTAssertEqual(a.approval?.expiresAt, "2026-12-04T10:30:00.000Z")
    }
}
