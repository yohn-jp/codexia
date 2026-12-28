import XCTest

/// The main screens run against the Debug-only in-process API (`--codexia-fixture-api`).
final class AuthoringFlowUITests: XCTestCase {
    private let project = "project.11111111-1111-4111-8111-111111111111"
    private let story = "scene.33333333-3333-4333-8333-333333333333"
    private let letter = "scene.44444444-4444-4444-8444-444444444444"

    override func setUp() {
        continueAfterFailure = false
    }

    /// Keeps the screen at the point of failure with the result bundle.
    override func record(_ issue: XCTIssue) {
        keep(XCUIScreen.main.screenshot(), "failure")
        super.record(issue)
    }

    private func keep(_ screenshot: XCUIScreenshot, _ name: String) {
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func launchAndMeasure(_ app: XCUIApplication) {
        print("Launching app for \(name)")
        let elapsed = ContinuousClock().measure { app.launch() }
        print("App launched for \(name) in \(elapsed)")
    }

    private func launch(_ arguments: [String] = ["--codexia-fixture-api"]) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments += arguments + ["-AppleLanguages", "(ja)", "-AppleLocale", "ja_JP"]
        launchAndMeasure(app)
        return app
    }

    private func tap(_ element: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(element.waitForExistence(timeout: 15), "\(element)", file: file, line: line)
        element.tap()
    }

    private func openProject(_ app: XCUIApplication) {
        tap(app.buttons[project])
        XCTAssertTrue(app.buttons[story].waitForExistence(timeout: 15))
    }

    private func openEditor(_ app: XCUIApplication, scene: String) -> XCUIElement {
        tap(app.buttons[project])
        tap(app.buttons[scene])
        let editor = app.textViews["原稿本文"]
        XCTAssertTrue(editor.waitForExistence(timeout: 15))
        return editor
    }

    private func wait(_ element: XCUIElement, _ format: String, _ argument: Any) {
        let expectation = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: format, argumentArray: [argument]), object: element)
        XCTAssertEqual(XCTWaiter.wait(for: [expectation], timeout: 15), .completed, "\(element)")
    }

    private func element(_ app: XCUIApplication, containing text: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
    }

    private func revisions(_ app: XCUIApplication) -> XCUIElementQuery {
        app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'history.revision.'"))
    }

    private func capture(_ app: XCUIApplication, _ name: String) {
        // Images are recorded only for a run that requested them.
        guard ProcessInfo.processInfo.environment["CODEXIA_SCREENSHOTS"] == "1" else { return }
        keep(app.screenshot(), name)
    }

    private func back(_ app: XCUIApplication) {
        tap(app.navigationBars.buttons.element(boundBy: 0))
    }

    private func expect(_ element: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(element.waitForExistence(timeout: 15), "\(element)", file: file, line: line)
    }

    /// The button is enabled only while the fixture holds a save response.
    private func waitUntilResponseIsHeld(_ app: XCUIApplication) {
        wait(app.buttons["fixture.release-held"], "isEnabled == %@", NSNumber(value: true))
    }

    /// Hands the link to the running app. `XCUIApplication.open` relaunches it, which would drop the
    /// state that these tests are about.
    private func open(_ app: XCUIApplication, projectLink id: String) throws {
        XCUIDevice.shared.system.open(try XCTUnwrap(URL(string: "codexia://project/\(id)")))
        // The system may ask before it hands the link over, in the Simulator's own language.
        let confirm = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons
            .matching(NSPredicate(format: "label IN %@", ["Open", "開く"])).firstMatch
        if confirm.waitForExistence(timeout: 5) { confirm.tap() }
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 15))
    }

    /// Short check of the regular path: launch, work, manuscript.
    func testAppSmoke() {
        let app = launch()
        expect(app.buttons[project])
        capture(app, "smoke-01-library")
        openProject(app)
        capture(app, "smoke-02-outline")
        tap(app.buttons[story])
        let editor = app.textViews["原稿本文"]
        expect(editor)
        wait(editor, "value CONTAINS %@", "澪は窓を開けて")
        capture(app, "smoke-03-writing")
    }

    /// One image per main screen. Each launch opens its screen directly, so the paths between
    /// screens are verified by the other tests, not here.
    func testAppScreenshots() {
        let screens: [(String, (XCUIApplication) -> XCUIElement)] = [
            ("library", { $0.buttons[self.project] }),
            ("outline", { $0.buttons[self.story] }),
            ("writing", { $0.textViews["原稿本文"] }),
            ("history", { self.revisions($0).firstMatch }),
            ("review", { $0.buttons["review.77777777-7777-4777-8777-777777777777"] }),
            ("knowledge", { $0.buttons["knowledge.88888888-8888-4888-8888-888888888888"] }),
            ("settings", { self.element($0, containing: "サーバーの版、fixture") }),
            ("reading", { self.element($0, containing: "澪は窓を開けて") }),
        ]
        for (screen, content) in screens {
            let app = launch(["--codexia-fixture-api", "--initial-screen", screen])
            expect(content(app))
            capture(app, "screen-\(screen)")
        }
    }

    /// #2059: a manuscript reopened while its save is unanswered waits for it, and later input stays protected.
    func testReopenWaitsForDelayedSaveAndKeepsLaterInput() {
        let app = launch(["--codexia-fixture-api", "--fixture-scenario", "slow-network"])
        let editor = openEditor(app, scene: story)
        editor.tap()
        editor.typeText("FirstProof")
        waitUntilResponseIsHeld(app)

        tap(app.buttons["戻る"])
        tap(app.buttons[story])
        XCTAssertFalse(editor.waitForExistence(timeout: 3), "保存の応答前に原稿が開いた")
        tap(app.buttons["fixture.release-held"])
        expect(editor)
        wait(editor, "value CONTAINS %@", "FirstProof")

        editor.tap()
        editor.typeText("SecondProof")
        waitUntilResponseIsHeld(app)
        tap(app.buttons["戻る"])
        tap(app.buttons["fixture.release-held"])
        tap(app.buttons[story])
        expect(editor)
        wait(editor, "value CONTAINS %@", "SecondProof")
        wait(editor, "value CONTAINS %@", "FirstProof")
    }

    /// #1723: links opened one after another end on the latest one. The fixture cannot order a link
    /// against a suspended protection; that interleaving is not verified here.
    func testSuccessiveDeepLinksEndOnTheLatestWork() throws {
        let app = launch()
        expect(app.buttons[project])
        let otherStory = app.buttons["scene.bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"]
        try open(app, projectLink: "22222222-2222-4222-8222-222222222222")
        expect(app.navigationBars["岬の郵便局"])
        expect(otherStory)
        try open(app, projectLink: String(project.dropFirst("project.".count)))
        expect(app.navigationBars["霧の港の灯台守"])
        expect(app.buttons[story])
        XCTAssertFalse(otherStory.exists)
    }

    /// #1723: a link never discards input that could not be protected.
    func testDeepLinkKeepsUnprotectedText() throws {
        let app = launch(["--codexia-fixture-api", "--codexia-fixture-unprotectable"])
        let editor = openEditor(app, scene: story)
        editor.tap()
        editor.typeText("SceneProof")

        try open(app, projectLink: "22222222-2222-4222-8222-222222222222")
        expect(element(app, containing: "画面を切り替える前に、最新の入力を端末へ保護できませんでした"))
        XCTAssertTrue((editor.value as? String ?? "").contains("SceneProof"))
    }

    /// #1723: a link received after sign-out is dropped. The fixture cannot sign in as another
    /// author, so replacing one session with another is not verified here.
    func testDeepLinkAfterSignOutOpensNothing() throws {
        let app = launch()
        expect(app.buttons[project])
        tap(app.buttons["account.entry"])
        tap(app.buttons["account.signOut"])
        tap(app.buttons.matching(NSPredicate(
            format: "label == %@ AND identifier != %@", "サインアウト", "account.signOut")).firstMatch)
        expect(app.buttons["account.signIn"])

        try open(app, projectLink: String(project.dropFirst("project.".count)))
        XCTAssertFalse(app.buttons[story].waitForExistence(timeout: 3))
        XCTAssertTrue(app.buttons["account.signIn"].exists)
    }

    // IME reconversion, selection and Undo are verified by hand: inserting text from a test does not
    // go through the input method, so it is not evidence. With the Japanese romaji keyboard on a
    // Simulator or device (`--codexia-fixture-api`), open the scene 「灯台の朝」 and:
    //  1. Type "kiri" and pick 「霧」. Expected: the protection status says the input is unprotected
    //     while composing, 「参照」 is disabled, and the committed text is exactly 「霧」.
    //  2. Select the committed 「霧」, choose reconversion from the keyboard candidates and pick 「桐」.
    //     Expected: only the selection is replaced; the surrounding text does not change.
    //  3. Undo with a three-finger swipe to the left. Expected: 「霧」 returns with no leftover
    //     composition; redo restores 「桐」.
    //  4. While composing, tap 「戻る」. Expected: the unconfirmed-input notice appears and the
    //     composition is not lost.

    func testSignedOutShellOffersSystemAccountEntry() {
        let app = launch([])
        XCTAssertTrue(app.navigationBars["ライブラリ"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.buttons["account.signIn"].waitForExistence(timeout: 15))
        XCTAssertFalse(app.buttons[project].exists)
        capture(app, "00-signed-out")

        tap(app.buttons["account.entry"])
        XCTAssertTrue(app.navigationBars["設定"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["サインインしていません"].exists)
    }

    func testLibraryOutlineSearchAndSettings() {
        let app = launch()
        XCTAssertTrue(app.buttons[project].waitForExistence(timeout: 15))
        capture(app, "01-library")
        openProject(app)
        capture(app, "02-outline")

        let search = app.searchFields.firstMatch
        if !search.waitForExistence(timeout: 2) { app.swipeDown() }
        tap(search)
        search.typeText("手紙")
        XCTAssertTrue(element(app, containing: "原稿のコピー").waitForExistence(timeout: 10))
        capture(app, "03-search")

        app.terminate()
        launchAndMeasure(app)
        tap(app.buttons["account.entry"])
        XCTAssertTrue(element(app, containing: "サーバーの版、fixture").waitForExistence(timeout: 10))
        capture(app, "04-settings")
    }

    func testWritingSavesAndHistoryRestores() {
        let app = launch()
        let editor = openEditor(app, scene: story)
        capture(app, "05-writing")
        editor.tap()
        editor.typeText("保存確認")
        wait(app.staticTexts["save.status"], "label CONTAINS %@", "サーバーに保存済み")
        capture(app, "06-writing-saved")

        tap(app.buttons["参照"])
        tap(app.buttons["履歴"])
        XCTAssertTrue(revisions(app).firstMatch.waitForExistence(timeout: 10))
        tap(app.buttons["閉じる"])
        XCTAssertTrue((editor.value as? String ?? "").contains("保存確認"))
        tap(app.buttons["戻る"])

        let row = app.buttons[story]
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.swipeLeft()
        tap(app.buttons["履歴"])
        XCTAssertTrue(revisions(app).element(boundBy: 1).waitForExistence(timeout: 10))
        capture(app, "07-history")
        revisions(app).element(boundBy: 1).tap()
        tap(app.buttons["この版を復元"])
        tap(app.buttons["復元する"])
        XCTAssertTrue(app.navigationBars["履歴"].waitForExistence(timeout: 10))
    }

    func testKnowledgeAndProposalReview() {
        let app = launch()
        openProject(app)
        tap(app.buttons["project.knowledge"])
        let hero = app.buttons["knowledge.88888888-8888-4888-8888-888888888888"]
        XCTAssertTrue(hero.waitForExistence(timeout: 10))
        capture(app, "08-knowledge")
        hero.tap()
        XCTAssertTrue(app.staticTexts["澪は窓を開けて"].waitForExistence(timeout: 10))
        capture(app, "09-knowledge-detail")
        back(app)
        back(app)

        tap(app.buttons["project.review"])
        tap(app.buttons["review.77777777-7777-4777-8777-777777777777"])
        XCTAssertTrue(app.buttons["review.approve"].waitForExistence(timeout: 10))
        capture(app, "10-review")
        app.buttons["review.approve"].tap()
        tap(app.buttons["承認する"])
        tap(app.buttons["review.apply"])
        tap(app.buttons["適用する"])
        XCTAssertTrue(element(app, containing: "適用しました").waitForExistence(timeout: 10))
        capture(app, "11-review-applied")
    }

    func testDarkAppearanceAndReading() {
        XCUIDevice.shared.appearance = .dark
        defer { XCUIDevice.shared.appearance = .light }
        let app = launch()
        openProject(app)
        capture(app, "12-outline-dark")
        app.buttons[story].swipeLeft()
        tap(app.buttons["読む"])
        XCTAssertTrue(app.navigationBars["灯台の朝"].waitForExistence(timeout: 10))
        capture(app, "13-reading-dark")
    }

    func testNativeCopyAndPasteAcrossReopen() {
        let app = launch(["--codexia-fixture-api", "--codexia-test-clipboard"])
        let editor = openEditor(app, scene: letter)
        let before = editor.value as? String ?? ""
        XCTAssertEqual(before, "原稿のコピー 🌙")
        editor.tap()
        tap(app.buttons["fixture.clipboard.copy"])
        XCTAssertTrue(app.staticTexts["fixture.clipboard.verified"].waitForExistence(timeout: 10))

        tap(app.buttons["戻る"])
        tap(app.buttons[letter])
        XCTAssertTrue(editor.waitForExistence(timeout: 15))
        XCTAssertEqual(editor.value as? String, before)

        editor.tap()
        tap(app.buttons["fixture.clipboard.paste"])
        // UIKit smart insertion adds a word separator when pasting at the end.
        wait(editor, "value == %@", before + " " + before)
    }

    func testInputSurvivesHomeAndReopen() {
        let app = launch()
        let editor = openEditor(app, scene: story)
        editor.tap()
        editor.typeText("SceneProof")
        XCUIDevice.shared.press(.home)
        app.activate()
        XCTAssertTrue(editor.waitForExistence(timeout: 15))
        XCTAssertTrue((editor.value as? String ?? "").contains("SceneProof"))

        tap(app.buttons["戻る"])
        tap(app.buttons[story])
        XCTAssertTrue(editor.waitForExistence(timeout: 15))
        wait(editor, "value CONTAINS %@", "SceneProof")
    }

    func testUnprotectedTextSurvivesBackGuardAndHomeRoundTrip() {
        let app = launch(["--codexia-fixture-api", "--codexia-fixture-unprotectable"])
        let editor = openEditor(app, scene: story)
        editor.tap()
        editor.typeText("SceneProof")

        tap(app.buttons["戻る"])
        let alert = app.alerts["原稿を保護できませんでした"]
        XCTAssertTrue(alert.waitForExistence(timeout: 10))
        alert.buttons["編集を続ける"].tap()
        XCTAssertTrue((editor.value as? String ?? "").contains("SceneProof"))

        XCUIDevice.shared.press(.home)
        app.activate()
        XCTAssertTrue(editor.waitForExistence(timeout: 15))
        XCTAssertTrue((editor.value as? String ?? "").contains("SceneProof"))
    }

    func testWorkCompletionReplacesTheReadingFromTheAuthoringScreen() throws {
        let app = launch()
        let editor = openEditor(app, scene: letter)
        editor.tap()
        let input = "\n｜銀河《ぎんが》\nぎん"
        editor.typeText(input)
        let typed = editor.value as? String ?? ""
        let inserted = try XCTUnwrap(typed.range(of: input))
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))

        app.buttons["editor.work-completion"].tap()
        // The candidates sit below the manuscript while the software keyboard stays up.
        let candidate = app.buttons["銀河（ぎんが）"]
        XCTAssertTrue(candidate.waitForExistence(timeout: 10))
        XCTAssertEqual(editor.value as? String, typed)
        XCTAssertTrue(app.keyboards.firstMatch.exists)
        candidate.tap()

        var replaced = typed
        replaced.replaceSubrange(inserted, with: "\n｜銀河《ぎんが》\n銀河")
        wait(editor, "value == %@", replaced)
    }
}
