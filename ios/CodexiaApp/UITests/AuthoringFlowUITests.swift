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

    /// Pop using the system's leading-edge gesture; the navigation bar's first button need not be Back.
    private func back(_ app: XCUIApplication, to destination: XCUIElement) {
        attemptSystemBack(app)
        expect(destination)
    }

    private func attemptSystemBack(_ app: XCUIApplication) {
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.01, dy: 0.5))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: end)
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
            ("settings", { self.element($0, containing: "fixture") }),
            ("reading", { self.element($0, containing: "澪は窓を開けて") }),
        ]
        for (screen, content) in screens {
            let app = launch(["--codexia-fixture-api", "--initial-screen", screen])
            expect(content(app))
            capture(app, "screen-\(screen)")
        }
    }

    /// A save is held across closing and reopening its editor. Receipt ordering, later writes,
    /// cancellation and session replacement are exercised by ReopenDuringSaveTests.
    func testReopenWaitsForDelayedSave() {
        let app = launch(["--codexia-fixture-api", "--fixture-scenario", "slow-network", "--initial-screen", "writing"])
        let editor = app.textViews["原稿本文"]
        tap(editor)
        editor.typeText("Q")
        waitUntilResponseIsHeld(app)
        attemptSystemBack(app)
        XCTAssertTrue(editor.exists, "保存の確認中に原稿画面を離れた")
        tap(app.buttons["fixture.release-held"])
        wait(app.staticTexts["save.status"], "label CONTAINS %@", "サーバーに保存済み")
        back(app, to: app.buttons[story])
        tap(app.buttons[story])

        let reopened = app.textViews["原稿本文"]
        expect(reopened)
        wait(reopened, "value CONTAINS %@", "Q")
    }

    /// Verify that a new link replaces the visible work and that sign-out prevents navigation. The interleavings
    /// between successive pending links and session replacement are proved in DeepLinkStateTests.
    func testSystemLinkAndSignOut() throws {
        let app = launch()
        expect(app.buttons[project])
        try open(app, projectLink: "22222222-2222-4222-8222-222222222222")
        let otherScene = app.buttons["scene.bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"]
        expect(otherScene)
        try open(app, projectLink: String(project.dropFirst("project.".count)))
        expect(app.buttons[story])
        XCTAssertFalse(otherScene.exists)
        back(app, to: app.buttons["account.entry"])
        tap(app.buttons["account.entry"])
        expect(element(app, containing: "fixture"))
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
    //  4. While composing, use the system back gesture. Expected: the editor stays open, the
    //     protection status asks the author to finish or cancel composition, and text is preserved.

    func testSignedOutShellOffersSystemAccountEntry() {
        let app = launch([])
        XCTAssertTrue(app.buttons["account.signIn"].waitForExistence(timeout: 15))
        XCTAssertFalse(app.buttons[project].exists)
        capture(app, "00-signed-out")

        tap(app.buttons["account.entry"])
        expect(app.descendants(matching: .any).matching(identifier: "screen.settings").firstMatch)
        XCTAssertFalse(app.buttons["account.signOut"].exists)
    }

    /// A result must open the matching manuscript, not just show a matching snippet.
    func testSearchResultOpensManuscript() {
        let app = launch(["--codexia-fixture-api", "--initial-screen", "outline"])
        expect(app.buttons[letter])
        let search = app.searchFields.firstMatch
        if !search.exists || !search.isHittable {
            let reveal = app.buttons.matching(NSPredicate(format: "label IN %@", ["検索", "Search"])).firstMatch
            if reveal.exists && reveal.isHittable { reveal.tap() } else { app.swipeDown() }
        }
        tap(search)
        search.typeText("手紙")
        tap(app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "原稿のコピー")).firstMatch)
        let editor = app.textViews["原稿本文"]
        expect(editor)
        XCTAssertEqual(editor.value as? String, "原稿のコピー 🌙")
    }

    func testWritingSavesAndHistoryRestores() throws {
        let app = launch(["--codexia-fixture-api", "--initial-screen", "writing"])
        let editor = app.textViews["原稿本文"]
        tap(editor)
        let original = try XCTUnwrap(editor.value as? String)
        editor.typeText("Q")
        wait(app.staticTexts["save.status"], "label CONTAINS %@", "サーバーに保存済み")
        XCUIDevice.shared.press(.home)
        app.activate()
        wait(app.textViews["原稿本文"], "value CONTAINS %@", "Q")
        tap(app.buttons["参照"])
        tap(app.buttons["reference.history"])
        expect(revisions(app).firstMatch)
        tap(app.buttons["閉じる"])
        wait(app.textViews["原稿本文"], "value CONTAINS %@", "Q")
        back(app, to: app.buttons[story])
        let row = app.buttons[story]
        expect(row)
        row.swipeLeft()
        tap(app.buttons["履歴"])
        tap(revisions(app).element(boundBy: 1))
        tap(app.buttons["revision.compare"])
        expect(element(app, containing: "現在の版のみ"))
        expect(element(app, containing: "履歴の版のみ"))
        capture(app, "screen-comparison")
        back(app, to: app.buttons["この版を復元"])
        tap(app.buttons["この版を復元"])
        tap(app.buttons["復元する"])
        expect(app.navigationBars["履歴"])
        back(app, to: row)
        tap(row)
        let restored = app.textViews["原稿本文"]
        expect(restored)
        XCTAssertEqual(restored.value as? String, original)
    }

    func testInboxMarksReadAndReturnsToTheDraft() throws {
        let app = launch(["--codexia-fixture-api", "--initial-screen", "writing"])
        let editor = app.textViews["原稿本文"]
        tap(editor)
        editor.typeText("Q")
        wait(app.staticTexts["save.status"], "label CONTAINS %@", "サーバーに保存済み")
        let draft = try XCTUnwrap(editor.value as? String)
        tap(app.buttons["参照"])
        tap(app.buttons["reference.inbox"])
        expect(element(app, containing: "通知（未読 1 件）"))
        capture(app, "screen-inbox")
        tap(app.buttons["inbox.read.notice-1"])
        expect(element(app, containing: "通知（未読 0 件）"))
        XCTAssertFalse(app.buttons["inbox.read.notice-1"].exists)
        tap(app.buttons["閉じる"])
        wait(app.textViews["原稿本文"], "value == %@", draft)
    }

    func testKnowledgeAndProposalReview() {
        let app = launch(["--codexia-fixture-api", "--initial-screen", "outline"])
        tap(app.buttons["project.knowledge"])
        let hero = app.buttons["knowledge.88888888-8888-4888-8888-888888888888"]
        XCTAssertTrue(hero.waitForExistence(timeout: 10))
        capture(app, "08-knowledge")
        hero.tap()
        XCTAssertTrue(app.staticTexts["澪は窓を開けて"].waitForExistence(timeout: 10))
        capture(app, "09-knowledge-detail")
        back(app, to: hero)
        back(app, to: app.buttons["project.review"])

        tap(app.buttons["project.review"])
        tap(app.buttons["review.77777777-7777-4777-8777-777777777777"])
        XCTAssertTrue(app.buttons["review.approve"].waitForExistence(timeout: 10))
        capture(app, "10-review")
        app.buttons["review.approve"].tap()
        tap(app.buttons["承認する"])
        tap(app.buttons["review.apply"])
        tap(app.buttons["適用する"])
        wait(app.buttons["review.apply"], "exists == %@", NSNumber(value: false))
        capture(app, "11-review-applied")
        back(app, to: app.buttons["review.77777777-7777-4777-8777-777777777777"])
        back(app, to: app.buttons["project.review"])
        tap(app.buttons[story])
        let editor = app.textViews["原稿本文"]
        expect(editor)
        wait(editor, "value CONTAINS %@", "冷たい潮の匂い")
    }

    func testDarkAppearanceAndReading() {
        XCUIDevice.shared.appearance = .dark
        defer { XCUIDevice.shared.appearance = .light }
        let app = launch(["--codexia-fixture-api", "--initial-screen", "outline"])
        expect(app.buttons[story])
        capture(app, "12-outline-dark")
        tap(app.buttons[story.replacingOccurrences(of: "scene.", with: "scene.actions.")])
        tap(app.buttons["読む"])
        XCTAssertTrue(app.navigationBars["灯台の朝"].waitForExistence(timeout: 10))
        let line = element(app, containing: "澪は窓を開けて")
        expect(line)
        capture(app, "13-reading-dark")

        let layout = app.buttons["reader.layout"]
        expect(layout)
        XCTAssertEqual(layout.value as? String, "横書き")
        tap(layout)
        XCTAssertEqual(layout.value as? String, "縦書き")
        tap(layout)
        XCTAssertEqual(layout.value as? String, "横書き")

        // Zoom shares the text with scrolling and selection. The navigation bar button exposes no
        // value, so the size is read from the reset button.
        tap(app.buttons["reader.size"])
        let size = app.buttons["標準に戻す"]
        expect(size)
        wait(size, "value == %@", "100%")
        app.scrollViews.firstMatch.pinch(withScale: 1.5, velocity: 1)
        wait(size, "value != %@", "100%")
        tap(size)
        wait(size, "value == %@", "100%")
        tap(app.buttons["大きくする"])
        wait(size, "value == %@", "110%")
        // A double tap and a long press stay with the system's text selection.
        line.doubleTap()
        tap(element(app, containing: "コピー"))
        XCTAssertEqual(size.value as? String, "110%")
        line.press(forDuration: 1.2)
        tap(element(app, containing: "コピー"))
        XCTAssertEqual(size.value as? String, "110%")
    }

    func testNativeCopyAndPasteAcrossReopen() {
        let app = launch(["--codexia-fixture-api", "--codexia-test-clipboard"])
        let editor = openEditor(app, scene: letter)
        let before = editor.value as? String ?? ""
        XCTAssertEqual(before, "原稿のコピー 🌙")
        editor.tap()
        tap(app.buttons["fixture.clipboard.copy"])
        XCTAssertTrue(app.staticTexts["fixture.clipboard.verified"].waitForExistence(timeout: 10))

        back(app, to: app.buttons[letter])
        tap(app.buttons[letter])
        XCTAssertTrue(editor.waitForExistence(timeout: 15))
        XCTAssertEqual(editor.value as? String, before)

        editor.tap()
        tap(app.buttons["fixture.clipboard.paste"])
        // UIKit smart insertion adds a word separator when pasting at the end.
        wait(editor, "value == %@", before + " " + before)
    }

    /// AppCore covers protection-state transitions; the blocked system back, OS link and foreground handoff
    /// still have to preserve the same native text view and input.
    func testUnprotectedInputSurvivesNavigationAndHome() throws {
        let app = launch(["--codexia-fixture-api", "--codexia-fixture-unprotectable", "--initial-screen", "writing"])
        let editor = app.textViews["原稿本文"]
        tap(editor)
        editor.typeText("Q")
        attemptSystemBack(app)
        XCTAssertTrue(editor.isHittable, "保護に失敗した入力を残したまま画面を離れた")
        wait(app.staticTexts["save.status"], "label CONTAINS %@", "入力を端末に保護できませんでした")
        wait(editor, "value CONTAINS %@", "Q")

        try open(app, projectLink: "22222222-2222-4222-8222-222222222222")
        expect(element(app, containing: "画面を切り替える前に、最新の入力を端末へ保護できませんでした"))
        XCUIDevice.shared.press(.home)
        app.activate()
        wait(app.textViews["原稿本文"], "value CONTAINS %@", "Q")
    }

    func testWorkCompletionReplacesTheReadingFromTheAuthoringScreen() throws {
        let app = launch()
        let editor = openEditor(app, scene: letter)
        editor.tap()
        let input = "\n｜星喰いの獣《アストラヴォルフ》が目を覚ました。\nその夜、あすとら"
        editor.typeText(input)
        let typed = editor.value as? String ?? ""
        let inserted = try XCTUnwrap(typed.range(of: input))
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))

        app.buttons["editor.work-completion"].tap()
        // The candidates sit below the manuscript while the software keyboard stays up.
        let candidate = app.buttons["星喰いの獣（アストラヴォルフ）"]
        XCTAssertTrue(candidate.waitForExistence(timeout: 10))
        XCTAssertEqual(editor.value as? String, typed)
        XCTAssertTrue(app.keyboards.firstMatch.exists)
        candidate.tap()

        var replaced = typed
        replaced.replaceSubrange(inserted, with: "\n｜星喰いの獣《アストラヴォルフ》が目を覚ました。\nその夜、星喰いの獣")
        wait(editor, "value == %@", replaced)
        editor.typeText("。")
        replaced += "。"
        wait(editor, "value == %@", replaced)

        app.buttons["サーバーへ保存"].tap()
        wait(app.staticTexts["save.status"], "label CONTAINS %@", "サーバーに保存済み")
        back(app, to: app.buttons[letter])

        let reopened = openEditor(app, scene: letter)
        wait(reopened, "value == %@", replaced)
    }
}
