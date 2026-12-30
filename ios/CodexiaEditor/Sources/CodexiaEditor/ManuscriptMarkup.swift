import Foundation

/// The native projection of the ruby and bouten notation in contracts/src/manuscript.ts.
indirect enum ManuscriptMarkupNode {
    case text(String, start: Int)
    case ruby(base: String, reading: String, start: Int, end: Int)
    case bouten([ManuscriptMarkupNode], start: Int, end: Int)

    var start: Int {
        switch self {
        case let .text(_, start), let .ruby(_, _, start, _), let .bouten(_, start, _): return start
        }
    }

    var end: Int {
        switch self {
        case let .text(value, start): return start + (value as NSString).length
        case let .ruby(_, _, _, end), let .bouten(_, _, end): return end
        }
    }
}

private let manuscriptMarkupPattern = try! NSRegularExpression(
    pattern: "[|｜]([^《|\\n｜]+?)《([^《》\\n]+)》|《《((?:[^《》\\n]|《[^《》\\n]+》)+)》》"
)

/// Ranges are UTF-16 offsets into the original source, matching the cross-client manuscript contract.
func parseManuscriptMarkup(_ source: String, offset: Int = 0) -> [ManuscriptMarkupNode] {
    let text = source as NSString
    let matches = manuscriptMarkupPattern.matches(in: source, range: NSRange(location: 0, length: text.length))
    var nodes: [ManuscriptMarkupNode] = []
    var cursor = 0

    for match in matches {
        if match.range.location > cursor {
            nodes.append(.text(text.substring(with: NSRange(location: cursor, length: match.range.location - cursor)),
                               start: offset + cursor))
        }
        let start = offset + match.range.location
        let end = offset + NSMaxRange(match.range)
        let emphasized = match.range(at: 3)
        if emphasized.location == NSNotFound {
            nodes.append(.ruby(base: text.substring(with: match.range(at: 1)),
                               reading: text.substring(with: match.range(at: 2)), start: start, end: end))
        } else {
            nodes.append(.bouten(parseManuscriptMarkup(text.substring(with: emphasized), offset: start + 2),
                                  start: start, end: end))
        }
        cursor = NSMaxRange(match.range)
    }
    if cursor < text.length {
        nodes.append(.text(text.substring(from: cursor), start: offset + cursor))
    }
    return nodes
}
