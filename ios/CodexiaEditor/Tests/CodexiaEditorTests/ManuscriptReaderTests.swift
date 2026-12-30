#if canImport(UIKit) && canImport(CoreText)
import CoreText
import UIKit
import XCTest
@testable import CodexiaEditor

@MainActor
final class ManuscriptReaderTests: XCTestCase {
    func testMarkdownRubyEmphasisAndMixedTextAreDerivedWithoutChangingSource() {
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
        XCTAssertNotNil(rendered.attribute(.underlineStyle, at: emphasisRange.location, effectiveRange: nil))
    }
}
#endif
