#if canImport(UIKit) && canImport(SwiftUI)
import CoreText
import Foundation
import SwiftUI
import UIKit

private indirect enum ReaderMarkup {
    case ruby(base: String, reading: String)
    case emphasis(ReaderMarkdown)
}

private struct ReaderMarkdown {
    var source: String
    var markup: [(token: String, value: ReaderMarkup)]
}

private func prepareReaderMarkdown(_ source: String, tokenPrefix: String) -> ReaderMarkdown {
    prepareReaderMarkdown(parseManuscriptMarkup(source), tokenPrefix: tokenPrefix)
}

private func prepareReaderMarkdown(_ nodes: [ManuscriptMarkupNode], tokenPrefix: String) -> ReaderMarkdown {
    var parts: [String] = []
    var markup: [(token: String, value: ReaderMarkup)] = []

    for (index, node) in nodes.enumerated() {
        if case let .text(value, _) = node {
            parts.append(value)
            continue
        }
        let token = "\u{E000}\(tokenPrefix)\(index)\u{E001}"
        switch node {
        case let .ruby(base, reading, _, _):
            markup.append((token, .ruby(base: base, reading: reading)))
        case let .bouten(children, _, _):
            let nested = prepareReaderMarkdown(children, tokenPrefix: "\(tokenPrefix)E\(index)")
            markup.append((token, .emphasis(nested)))
        case .text:
            break
        }
        parts.append(token)
    }
    return ReaderMarkdown(source: parts.joined(), markup: markup)
}

@MainActor
private func readerFont(size: CGFloat, weight: UIFont.Weight, traits: UIFontDescriptor.SymbolicTraits = []) -> UIFont {
    let system = UIFont.systemFont(ofSize: size, weight: weight)
    var descriptor = system.fontDescriptor.withDesign(.serif) ?? system.fontDescriptor
    // Keep the weight's bold trait when adding italics, as in an emphasized word in a heading.
    if !traits.isEmpty, let styled = descriptor.withSymbolicTraits(descriptor.symbolicTraits.union(traits)) {
        descriptor = styled
    }
    return UIFont(descriptor: descriptor, size: size)
}

private struct ReaderHeading {
    var text = AttributedString()
    var firstLine = Int.max
    var lastLine = 0
}

/// The full syntax knows what each block is but drops line breaks and indentation. Headings are taken
/// from its result, code blocks keep their source lines, and other lines interpret inline syntax.
private func readerMarkdownText(_ source: String) -> AttributedString {
    var headings: [Int: ReaderHeading] = [:]
    var codeLines: Set<Int> = []
    var blockOptions = AttributedString.MarkdownParsingOptions()
    blockOptions.appliesSourcePositionAttributes = true
    if let blocks = try? AttributedString(markdown: source, options: blockOptions) {
        for run in blocks.runs {
            guard let components = run.presentationIntent?.components else { continue }
            let position = run.markdownSourcePosition
            // A heading inside a quote or list stays as source, with that block's marks.
            if components.count == 1, case .header = components[0].kind {
                var heading = headings[components[0].identity] ?? ReaderHeading()
                let isBreak = run.inlinePresentationIntent.map {
                    $0.contains(.softBreak) || $0.contains(.lineBreak)
                } ?? false
                var piece = isBreak ? AttributedString("\n") : AttributedString(blocks[run.range])
                piece.presentationIntent = nil
                piece.inlinePresentationIntent = (run.inlinePresentationIntent ?? []).union(.stronglyEmphasized)
                heading.text.append(piece)
                if let position {
                    heading.firstLine = min(heading.firstLine, position.startLine)
                    heading.lastLine = max(heading.lastLine, position.endLine)
                }
                headings[components[0].identity] = heading
            } else if let position, components.contains(where: {
                if case .codeBlock = $0.kind { return true }
                return false
            }) {
                codeLines.formUnion(position.startLine...max(position.startLine, position.endLine))
            }
        }
    }

    // Source positions count lines from one.
    let lines = source.components(separatedBy: "\n")
    var headingStarts: [Int: ReaderHeading] = [:]
    var headingRest: Set<Int> = []
    for heading in headings.values where heading.firstLine <= min(heading.lastLine, lines.count) {
        headingStarts[heading.firstLine] = heading
        // A Setext heading does not open with a mark; its underline follows the text.
        let isSetext = !lines[heading.firstLine - 1].drop(while: { $0 == " " }).hasPrefix("#")
        let end = heading.lastLine + (isSetext ? 1 : 0)
        if end > heading.firstLine { headingRest.formUnion((heading.firstLine + 1)...end) }
    }

    let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
    var pieces: [AttributedString] = []
    var prose: [String] = []
    func endProse() {
        guard !prose.isEmpty else { return }
        let text = prose.joined(separator: "\n")
        pieces.append((try? AttributedString(markdown: text, options: options)) ?? AttributedString(text))
        prose = []
    }
    for (number, line) in zip(1..., lines) {
        if let heading = headingStarts[number] {
            endProse()
            pieces.append(heading.text)
        } else if headingRest.contains(number) {
            continue
        } else if codeLines.contains(number) {
            endProse()
            pieces.append(AttributedString(line))
        } else {
            prose.append(line)
        }
    }
    endProse()
    var result = AttributedString()
    for (index, piece) in pieces.enumerated() {
        if index > 0 { result.append(AttributedString("\n")) }
        result.append(piece)
    }
    return result
}

@MainActor
func manuscriptReaderAttributedText(_ source: String, font: UIFont) -> NSAttributedString {
    renderReaderMarkdown(prepareReaderMarkdown(source, tokenPrefix: UUID().uuidString.replacingOccurrences(of: "-", with: "")), font: font)
}

@MainActor
private func renderReaderMarkdown(_ prepared: ReaderMarkdown, font: UIFont) -> NSAttributedString {
    let markdown = readerMarkdownText(prepared.source)
    let result = NSMutableAttributedString(attributedString: NSAttributedString(markdown))
    let fullRange = NSRange(location: 0, length: result.length)
    if result.length > 0 {
        result.addAttribute(.font, value: font, range: fullRange)
        // Attributed text without a color draws black, which is unreadable in dark appearance.
        result.addAttribute(.foregroundColor, value: UIColor.label, range: fullRange)
        // Room between lines for Japanese text and its ruby.
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = font.pointSize * 0.4
        result.addAttribute(.paragraphStyle, value: paragraph, range: fullRange)
        // Kanji share code points across languages: without this, glyphs and line breaking follow the
        // device language instead of Japanese.
        result.addAttribute(NSAttributedString.Key(kCTLanguageAttributeName as String), value: "ja", range: fullRange)
    }

    var offset = 0
    for run in markdown.runs {
        let length = String(markdown[run.range].characters).utf16.count
        let range = NSRange(location: offset, length: length)
        offset += length
        guard let intent = run.inlinePresentationIntent else { continue }
        let weight: UIFont.Weight = intent.contains(.stronglyEmphasized) ? .bold : .regular
        var traits: UIFontDescriptor.SymbolicTraits = []
        if intent.contains(.emphasized) { traits.insert(.traitItalic) }
        let runFont = readerFont(size: font.pointSize, weight: weight, traits: traits)
        result.addAttribute(.font, value: runFont, range: range)
    }

    for item in prepared.markup.reversed() {
        let range = (result.string as NSString).range(of: item.token)
        guard range.location != NSNotFound else { continue }
        switch item.value {
        case let .ruby(base, reading):
            let attributes = result.attributes(at: range.location, effectiveRange: nil)
            let replacement = NSMutableAttributedString(string: base, attributes: attributes)
            let annotation = CTRubyAnnotationCreateWithAttributes(.auto, .auto, .before, reading as CFString, [:] as CFDictionary)
            if replacement.length > 0 {
                replacement.addAttribute(NSAttributedString.Key(kCTRubyAnnotationAttributeName as String), value: annotation,
                                         range: NSRange(location: 0, length: replacement.length))
            }
            result.replaceCharacters(in: range, with: replacement)
        case let .emphasis(content):
            let replacement = NSMutableAttributedString(attributedString: renderReaderMarkdown(content, font: font))
            applyBouten(to: replacement)
            result.replaceCharacters(in: range, with: replacement)
        }
    }
    return result
}

/// The characters that `text-emphasis` on the Web reading surfaces marks: no spaces or punctuation,
/// except the punctuation that CSS treats as symbols (the list Chromium marks).
private func carriesEmphasisMark(_ character: Character) -> Bool {
    !character.isWhitespace && (!character.isPunctuation || "#%&@§¶؉؊٪‰‱⁊⁋⁓〽﹟﹠﹪﹫＃％＆＠".contains(character))
}

/// Place emphasis on the side opposite the reading so nested ruby remains intact.
private func applyBouten(to text: NSMutableAttributedString) {
    let key = NSAttributedString.Key(kCTRubyAnnotationAttributeName as String)
    let original = NSAttributedString(attributedString: text)
    original.enumerateAttribute(key, in: NSRange(location: 0, length: original.length)) { value, range, _ in
        let base = (original.string as NSString).substring(with: range)
        if let value {
            let ruby = value as! CTRubyAnnotation
            guard let reading = CTRubyAnnotationGetTextForPosition(ruby, .before) else { return }
            let marks = String(base.map { carriesEmphasisMark($0) ? "﹅" : "　" }) as CFString
            var annotations: [Unmanaged<CFString>?] = [
                Unmanaged.passUnretained(reading), Unmanaged.passUnretained(marks), nil, nil
            ]
            let combined = withExtendedLifetime((reading, marks)) {
                CTRubyAnnotationCreate(.distributeLetter, .auto, 0.5, &annotations)
            }
            text.addAttribute(key, value: combined, range: range)
        } else {
            var offset = range.location
            for character in base {
                let length = String(character).utf16.count
                if carriesEmphasisMark(character) {
                    let dot = CTRubyAnnotationCreateWithAttributes(.center, .none, .after, "﹅" as CFString, [:] as CFDictionary)
                    text.addAttribute(key, value: dot, range: NSRange(location: offset, length: length))
                }
                offset += length
            }
        }
    }
}

private final class ManuscriptReaderTextContainer: NSTextContainer {
    var isVertical = false

    override var layoutOrientation: NSLayoutManager.TextLayoutOrientation {
        isVertical ? .vertical : .horizontal
    }
}

struct ManuscriptReaderTextView: UIViewRepresentable {
    let text: String
    let size: CGFloat
    let layout: ManuscriptReaderLayout

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> UITextView {
        let container = ManuscriptReaderTextContainer(size: .zero)
        let view = UITextView(usingTextLayoutManager: true)
        view.textLayoutManager?.textContainer = container
        view.delegate = context.coordinator
        view.isEditable = false
        view.isSelectable = true
        view.isScrollEnabled = true
        view.backgroundColor = .clear
        view.textContainerInset = UIEdgeInsets(top: 16, left: 20, bottom: 16, right: 20)
        view.textContainer.lineFragmentPadding = 0
        view.adjustsFontForContentSizeCategory = true
        view.accessibilityIdentifier = "reader.text"
        view.accessibilityLanguage = "ja"
        context.coordinator.container = container
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        let coordinator = context.coordinator
        let needsRerender = coordinator.renderedSource != text || coordinator.renderedSize != size
        if needsRerender {
            if coordinator.renderedSource != nil {
                coordinator.position = coordinator.visibleUTF16Offset(in: view)
            }
            if coordinator.renderedSource != text {
                coordinator.prepared = prepareReaderMarkdown(text, tokenPrefix: UUID().uuidString.replacingOccurrences(of: "-", with: ""))
                coordinator.renderedSource = text
            }
            let selection = view.selectedRange
            guard let prepared = coordinator.prepared else { return }
            view.attributedText = renderReaderMarkdown(prepared, font: readerFont(size: size, weight: .regular))
            let textLength = (view.text as NSString).length
            let selectionStart = min(selection.location, textLength)
            view.selectedRange = NSRange(location: selectionStart, length: min(selection.length, textLength - selectionStart))
            coordinator.renderedSize = size
            coordinator.position = min(coordinator.position, textLength)
            Task { @MainActor in coordinator.restorePosition(in: view) }
        }

        let vertical = layout == .vertical
        if coordinator.isVertical != vertical {
            if !needsRerender { coordinator.position = coordinator.visibleUTF16Offset(in: view) }
            coordinator.isVertical = vertical
            coordinator.container?.isVertical = vertical
            if let textLayoutManager = view.textLayoutManager {
                let documentRange = textLayoutManager.documentRange
                textLayoutManager.invalidateLayout(for: documentRange)
            }
            view.semanticContentAttribute = vertical ? .forceRightToLeft : .unspecified
            view.alwaysBounceHorizontal = vertical
            view.alwaysBounceVertical = !vertical
            view.setNeedsLayout()
            Task { @MainActor in coordinator.restorePosition(in: view) }
        }
        coordinator.container?.isVertical = vertical
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        fileprivate var container: ManuscriptReaderTextContainer?
        fileprivate var prepared: ReaderMarkdown?
        var renderedSource: String?
        var renderedSize: CGFloat?
        var isVertical = false
        var position = 0
        private var restoringPosition = false

        func scrollViewDidScroll(_ scrollView: UIScrollView) {
            guard !restoringPosition, let view = scrollView as? UITextView else { return }
            position = visibleUTF16Offset(in: view)
        }

        func visibleUTF16Offset(in view: UITextView) -> Int {
            let point = isVertical
                ? CGPoint(x: view.bounds.maxX - view.textContainerInset.right - 1, y: view.bounds.minY + view.textContainerInset.top + 1)
                : CGPoint(x: view.bounds.minX + view.textContainerInset.left + 1, y: view.bounds.minY + view.textContainerInset.top + 1)
            guard let textPosition = view.closestPosition(to: point) else { return position }
            return view.offset(from: view.beginningOfDocument, to: textPosition)
        }

        func restorePosition(in view: UITextView) {
            guard view.bounds.width > 0, view.bounds.height > 0,
                  let textPosition = view.position(from: view.beginningOfDocument, offset: position) else { return }
            view.layoutIfNeeded()
            let caret = view.caretRect(for: textPosition)
            let inset = view.textContainerInset
            // Only the direction in which lines advance follows the position. The saved character can now
            // sit inside a line, and following it along the line would cut off the line starts.
            let point = isVertical
                ? CGPoint(x: max(-inset.right, caret.maxX - view.bounds.width + inset.right), y: -view.adjustedContentInset.top)
                : CGPoint(x: -view.adjustedContentInset.left, y: max(-inset.top, caret.minY - inset.top))
            restoringPosition = true
            view.setContentOffset(point, animated: false)
            restoringPosition = false
        }
    }
}
#endif
