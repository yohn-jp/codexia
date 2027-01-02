#if canImport(UIKit) && canImport(CoreText)
import CoreText
import SwiftUI
import UIKit
import XCTest
@testable import CodexiaEditor

@MainActor
final class ManuscriptReaderTests: XCTestCase {
    func testMarkdownRubyEmphasisAndMixedTextAreDerivedWithoutChangingSource() throws {
        let source = "# 見出し\n｜漢字《かんじ》と **強調**。《《｜東京《とうきょう》へ》》😀"
        let original = source
        let rendered = manuscriptReaderAttributedText(source, font: .systemFont(ofSize: 18))

        XCTAssertEqual(source, original)
        XCTAssertFalse(rendered.string.contains("《"))
        XCTAssertFalse(rendered.string.contains("｜"))
        XCTAssertTrue(rendered.string.contains("漢字と 強調。東京へ😀"))

        let rubyRange = (rendered.string as NSString).range(of: "漢字")
        XCTAssertNotEqual(rubyRange.location, NSNotFound)
        XCTAssertNotNil(rendered.attribute(
            NSAttributedString.Key(kCTRubyAnnotationAttributeName as String), at: rubyRange.location, effectiveRange: nil
        ))

        let strongRange = (rendered.string as NSString).range(of: "強調")
        let strongFont = rendered.attribute(.font, at: strongRange.location, effectiveRange: nil) as? UIFont
        XCTAssertTrue(strongFont?.fontDescriptor.symbolicTraits.contains(.traitBold) == true)

        let emphasisRange = (rendered.string as NSString).range(of: "東京へ")
        XCTAssertNotEqual(emphasisRange.location, NSNotFound)
        let rubyKey = NSAttributedString.Key(kCTRubyAnnotationAttributeName as String)
        let nestedRuby = try XCTUnwrap(rendered.attribute(rubyKey, at: emphasisRange.location, effectiveRange: nil)) as! CTRubyAnnotation
        XCTAssertEqual(CTRubyAnnotationGetTextForPosition(nestedRuby, .before) as String?, "とうきょう")
        XCTAssertEqual(CTRubyAnnotationGetTextForPosition(nestedRuby, .after) as String?, "﹅﹅")
        let dot = try XCTUnwrap(rendered.attribute(rubyKey, at: NSMaxRange(emphasisRange) - 1, effectiveRange: nil)) as! CTRubyAnnotation
        XCTAssertEqual(CTRubyAnnotationGetTextForPosition(dot, .after) as String?, "﹅")
        XCTAssertNil(rendered.attribute(.underlineStyle, at: emphasisRange.location, effectiveRange: nil))
    }

    func testParagraphBreaksAndIndentationSurviveReading() {
        let body = "　澪は窓を開けた。\n「寒いね」\n\n　翌朝。"
        let code = "\n```\n# 注記\n```"
        let headings = "## *朝*の章 ##\n昼の章\n===\n"
        let rendered = manuscriptReaderAttributedText(headings + body + code, font: .systemFont(ofSize: 18))

        // Only real headings lose their marks, and keep their inline emphasis.
        XCTAssertEqual(rendered.string, "朝の章\n昼の章\n" + body + code)
        let italic = rendered.attribute(.font, at: 0, effectiveRange: nil) as? UIFont
        XCTAssertTrue(italic?.fontDescriptor.symbolicTraits.contains(.traitItalic) == true)
    }

    func testBoutenSkipsPunctuationAndTextIsReadAsJapanese() {
        // "〽" and "＆" are punctuation that `text-emphasis` still marks.
        let rendered = manuscriptReaderAttributedText("《《だめ、だ。〽＆》》", font: .systemFont(ofSize: 18))
        let rubyKey = NSAttributedString.Key(kCTRubyAnnotationAttributeName as String)
        let marked = (0..<rendered.length).map { rendered.attribute(rubyKey, at: $0, effectiveRange: nil) != nil }

        XCTAssertEqual(rendered.string, "だめ、だ。〽＆")
        XCTAssertEqual(marked, [true, true, false, true, false, true, true])
        let language = NSAttributedString.Key(kCTLanguageAttributeName as String)
        XCTAssertEqual(rendered.attribute(language, at: 0, effectiveRange: nil) as? String, "ja")
    }

    func testBothLayoutsFollowJapaneseReadingOrderAndLineBreaking() async throws {
        let sentence = "雨が降る。「行こう」と彼女は言った、それから……黙った！　本当に？（たぶん）ｋｏｄｅｘ 2027年👨‍👩‍👧。"
        let ruby = "｜灯台《とうだい》の《《朝》》は**静か**だった。"
        let source = String(repeating: sentence, count: 12) + "\n" + ruby + "\n" + String(repeating: sentence, count: 12)

        for layout in [ManuscriptReaderLayout.horizontal, .vertical] {
            let reader = try await host(source, size: 18, layout: layout)
            let lines = try lineTexts(reader.view)

            XCTAssertGreaterThan(lines.count, 10, layout.title)
            XCTAssertEqual(lines.joined(), reader.view.text, layout.title)
            for line in lines {
                let trimmed = line.trimmingCharacters(in: .newlines)
                XCTAssertFalse(trimmed.first.map { "。、」』）！？".contains($0) } ?? false, "\(layout.title): \(line)")
                XCTAssertFalse(trimmed.last.map { "「『（".contains($0) } ?? false, "\(layout.title): \(line)")
            }

            // Along a line the caret moves right, or down in vertical writing; the next paragraph
            // is below, or to the left.
            let first = try caret(reader.view, 0)
            let second = try caret(reader.view, 1)
            let next = try caret(reader.view, (reader.view.text as NSString).range(of: "灯台").location)
            if layout == .horizontal {
                XCTAssertGreaterThan(second.midX, first.midX)
                XCTAssertGreaterThan(next.midY, first.midY)
            } else {
                XCTAssertGreaterThan(second.midY, first.midY)
                XCTAssertLessThan(next.midX, first.midX)
            }
            attach(reader.view, name: "reader-\(layout.title)")
        }
    }

    func testReadingPositionAndSelectionSurviveSizeAndLayoutChanges() async throws {
        let source = (1...200).map { "第\($0)段落。灯台の朝は静かで、澪は窓を開けて海を見ていた。" }.joined(separator: "\n")
        let reader = try await host(source, size: 18, layout: .horizontal)
        let coordinator = try XCTUnwrap(reader.view.delegate as? ManuscriptReaderTextView.Coordinator)
        reader.view.setContentOffset(CGPoint(x: 0, y: 2000), animated: false)
        let start = coordinator.visibleUTF16Offset(in: reader.view)
        let selection = NSRange(location: start, length: 4)
        reader.view.selectedRange = selection
        XCTAssertGreaterThan(start, 200)

        for (size, layout) in [(CGFloat(24), ManuscriptReaderLayout.horizontal), (24, .vertical), (18, .vertical), (18, .horizontal)] {
            await update(reader, ManuscriptReaderTextView(text: source, size: size, layout: layout))
            XCTAssertEqual(coordinator.renderedSize, size)
            XCTAssertEqual(coordinator.isVertical, layout == .vertical)
            // The lines start where they did: nothing is scrolled off along a line.
            let alongLine = layout == .vertical ? reader.view.contentOffset.y : reader.view.contentOffset.x
            XCTAssertEqual(alongLine, 0, accuracy: 1, "\(layout.title) \(size)")
            let visible = coordinator.visibleUTF16Offset(in: reader.view)
            // Restoring to the line that holds the first visible character drifts by less than a paragraph.
            XCTAssertLessThan(abs(visible - start), 40, "\(layout.title) \(size): \(start) -> \(visible)")
            XCTAssertEqual(reader.view.selectedRange, selection)
        }
    }

    private struct HostedReader {
        let window: UIWindow
        let controller: UIHostingController<ManuscriptReaderTextView>
        let view: UITextView
    }

    private func host(_ text: String, size: CGFloat, layout: ManuscriptReaderLayout) async throws -> HostedReader {
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 700))
        let controller = UIHostingController(rootView: ManuscriptReaderTextView(text: text, size: size, layout: layout))
        window.rootViewController = controller
        window.isHidden = false
        await settle(controller)
        func textView(in view: UIView) -> UITextView? {
            view as? UITextView ?? view.subviews.lazy.compactMap { textView(in: $0) }.first
        }
        return HostedReader(window: window, controller: controller, view: try XCTUnwrap(textView(in: controller.view)))
    }

    private func update(_ reader: HostedReader, _ root: ManuscriptReaderTextView) async {
        reader.controller.rootView = root
        await settle(reader.controller)
    }

    /// Runs the SwiftUI update, then the position restore that the update queues.
    private func settle(_ controller: UIViewController) async {
        for _ in 0..<3 {
            controller.view.setNeedsLayout()
            controller.view.layoutIfNeeded()
            await Task { @MainActor in }.value
        }
    }

    private func caret(_ view: UITextView, _ offset: Int) throws -> CGRect {
        view.caretRect(for: try XCTUnwrap(view.position(from: view.beginningOfDocument, offset: offset)))
    }

    private func lineTexts(_ view: UITextView) throws -> [String] {
        let manager = try XCTUnwrap(view.textLayoutManager)
        var lines: [String] = []
        manager.enumerateTextLayoutFragments(from: manager.documentRange.location, options: [.ensuresLayout]) { fragment in
            for line in fragment.textLineFragments where line.characterRange.length > 0 {
                lines.append((line.attributedString.string as NSString).substring(with: line.characterRange))
            }
            return true
        }
        return lines
    }

    /// Kept in the result bundle: ruby, emphasis and glyph forms need a human look.
    private func attach(_ view: UIView, name: String) {
        let image = UIGraphicsImageRenderer(size: view.bounds.size).image { context in
            context.cgContext.translateBy(x: -view.bounds.minX, y: -view.bounds.minY)
            view.layer.render(in: context.cgContext)
        }
        let attachment = XCTAttachment(image: image)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
#endif
