import XCTest

final class AuthoringFlowUITests: XCTestCase {
    private func openFixture(_ app: XCUIApplication) {
        app.launchArguments += ["--codexia-fixture-editor"]
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        app.buttons["サンプル作品"].tap()
        app.buttons["構成と原稿"].tap()
        app.buttons["CTRL-OUT-01.B.fixture.10000"].tap()
    }

    func testSignedOutShellOffersSystemAccountEntryAndHidesFixture() {
        let app = XCUIApplication()
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()

        XCTAssertTrue(app.navigationBars["ライブラリ"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.buttons["account.signIn"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.buttons["account.entry"].exists)
        XCTAssertFalse(app.buttons["サンプル作品"].exists)

        app.buttons["account.entry"].tap()
        XCTAssertTrue(app.navigationBars["アカウント"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["サインインしていません"].exists)
    }

    func testNativeCopyAndPasteAcrossFixtureReopen() {
        let app = XCUIApplication()
        app.launchArguments += ["--codexia-test-clipboard"]
        openFixture(app)

        let editor = app.textViews["原稿本文"]
        XCTAssertTrue(editor.waitForExistence(timeout: 15))
        let before = editor.value as? String ?? ""
        XCTAssertEqual(before, "原稿のコピー 🌙")
        editor.tap()
        app.buttons["fixture.clipboard.copy"].tap()
        XCTAssertTrue(app.staticTexts["fixture.clipboard.verified"].waitForExistence(timeout: 10))

        app.buttons["戻る"].tap()
        let scene = app.buttons["CTRL-OUT-01.B.fixture.10000"]
        XCTAssertTrue(scene.waitForExistence(timeout: 10))
        scene.tap()
        XCTAssertTrue(editor.waitForExistence(timeout: 15))
        XCTAssertEqual(editor.value as? String, before)

        editor.tap()
        app.buttons["fixture.clipboard.paste"].tap()
        // UIKit smart insertion adds a word separator when pasting at the end.
        let expected = before + " " + before
        let pasted = NSPredicate(format: "value == %@", expected)
        let expectation = XCTNSPredicateExpectation(predicate: pasted, object: editor)
        XCTAssertEqual(XCTWaiter.wait(for: [expectation], timeout: 15), .completed)
        XCTAssertEqual(editor.value as? String, expected)
        app.buttons["戻る"].tap()
        XCTAssertTrue(app.alerts["原稿はまだ保護されていません"].waitForExistence(timeout: 5))
    }

    func testUnprotectedTextSurvivesBackGuardAndHomeRoundTrip() {
        let app = XCUIApplication()
        openFixture(app)
        let editor = app.textViews["原稿本文"]
        XCTAssertTrue(editor.waitForExistence(timeout: 15))
        editor.tap()
        editor.typeText("SceneProof")
        XCTAssertTrue((editor.value as? String ?? "").contains("SceneProof"))
        app.buttons["戻る"].tap()
        let guardAlert = app.alerts["原稿はまだ保護されていません"]
        XCTAssertTrue(guardAlert.waitForExistence(timeout: 5))
        guardAlert.buttons["編集を続ける"].tap()
        XCTAssertTrue((editor.value as? String ?? "").contains("SceneProof"))
        XCUIDevice.shared.press(.home)
        app.activate()
        XCTAssertTrue(editor.waitForExistence(timeout: 15))
        XCTAssertTrue((editor.value as? String ?? "").contains("SceneProof"))
    }

    func testWorkCompletionReplacesTheReadingFromTheAuthoringScreen() throws {
        let app = XCUIApplication()
        openFixture(app)
        let editor = app.textViews["原稿本文"]
        XCTAssertTrue(editor.waitForExistence(timeout: 15))
        editor.tap()
        let input = "\n｜銀河《ぎんが》\nぎん"
        editor.typeText(input)
        let typed = editor.value as? String ?? ""
        let inserted = try XCTUnwrap(typed.range(of: input))
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))

        app.buttons["editor.work-completion"].tap()
        // The candidates sit below the manuscript while the software keyboard stays up.
        let candidate = app.buttons["銀河（ルビ由来・ぎんが）"]
        XCTAssertTrue(candidate.waitForExistence(timeout: 10))
        XCTAssertEqual(editor.value as? String, typed)
        XCTAssertTrue(app.keyboards.firstMatch.exists)
        candidate.tap()

        var replaced = typed
        replaced.replaceSubrange(inserted, with: "\n｜銀河《ぎんが》\n銀河")
        let expectation = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "value == %@", replaced), object: editor)
        XCTAssertEqual(XCTWaiter.wait(for: [expectation], timeout: 10), .completed)
        app.buttons["戻る"].tap()
        XCTAssertTrue(app.alerts["原稿はまだ保護されていません"].waitForExistence(timeout: 5))
    }
}
