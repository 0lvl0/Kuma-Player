import XCTest

final class KumaDevice: XCTestCase {
    // The app is already installed, possibly with a personalized signing suffix.
    // Only the test runner belongs to this project.
    @MainActor
    func testKikoeruCatalog() throws {
        continueAfterFailure = false
        let id = try XCTUnwrap(ProcessInfo.processInfo.environment["KUMA_INSTALLED_ID"])
        guard id == "org.kumaplayer.mobile" || id.hasPrefix("org.kumaplayer.mobile.") else {
            return XCTFail("未识别已安装的 Kuma Player。")
        }
        let app = XCUIApplication(bundleIdentifier: id)
        app.activate()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 15), "Kuma 未进入前台。")
        // Previously installed releases may still have a direct Kikoeru tab.
        let online = app.buttons["在线库"].firstMatch
        if online.waitForExistence(timeout: 5) {
            XCTAssertTrue(online.isHittable, "请关闭遮挡底栏的弹窗或播放页。")
            online.tap()
        }
        let source = app.buttons["Kikoeru"].firstMatch
        XCTAssertTrue(source.waitForExistence(timeout: 15), "请确认已显示 Kikoeru 入口。")
        XCTAssertTrue(source.isHittable, "请关闭遮挡 Kikoeru 的弹窗或播放页。")
        source.tap()

        let connected = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label BEGINSWITH %@", "已连接")).firstMatch
        XCTAssertTrue(connected.waitForExistence(timeout: 20), "请在设置中连接局域网 Kikoeru。")
        let work = app.buttons.matching(NSPredicate(
            format: "label BEGINSWITH %@ OR label BEGINSWITH %@", "选择作品 ", "打开作品 "
        )).firstMatch
        XCTAssertTrue(work.waitForExistence(timeout: 20), "没有找到作品，请检查资料库和筛选条件。")
    }
}
