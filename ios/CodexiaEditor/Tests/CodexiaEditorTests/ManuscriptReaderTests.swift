#if canImport(UIKit) && canImport(CoreText)
import CoreText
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
}
#endif
