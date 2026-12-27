import Foundation

/// UX-CONTRACT S-14: looks a reading up among registered readings and one manuscript's ruby.
/// Offsets are UTF-16 code units of the source, as in the web editor.
public struct WorkCompletionLookup: Equatable, Sendable {
    public enum Status: String, Sendable { case candidates, noMatch = "no-match", notApplicable = "not-applicable" }
    public enum Reason: String, Sendable {
        case noReading = "no-reading", insideMarkup = "inside-markup", multiline, tooLong = "too-long", invalidRange = "invalid-range"
    }
    public struct Replacement: Equatable, Sendable {
        public let from: Int
        public let to: Int
        public let text: String
    }
    public struct SourceRange: Equatable, Sendable {
        public let from: Int
        public let to: Int
    }
    public struct Candidate: Equatable, Sendable {
        public let text: String
        public let reading: String
        public var kind: String?
        /// Ruby in the manuscript with this spelling and reading. Empty for a candidate only the dictionary holds.
        public var sources: [SourceRange]
        /// Every registered entry this candidate stands for.
        public var entryIds: [String] = []
    }

    public let status: Status
    public var reason: Reason?
    public var replace: Replacement?
    public var reading: String?
    public var candidates: [Candidate] = []
}

private let maximumQueryCharacters = 64
private let maximumCandidates = 3
// The notation of packages/contracts/src/manuscript.ts, in the same order of precedence.
private let rubyOrEmphasis = try! NSRegularExpression(
    pattern: "[|｜]([^《|\\n｜]+?)《([^《》\\n]+)》|《《((?:[^《》\\n]|《[^《》\\n]+》)+)》》")

private struct Ruby {
    let base: String
    let key: String
    let start: Int
    let end: Int
}

/// The comparison key of a reading. It never replaces manuscript or candidate text.
private func readingKey(_ text: String) -> String {
    var scalars = String.UnicodeScalarView()
    for scalar in text.precomposedStringWithCompatibilityMapping.unicodeScalars {
        let katakana = (0x30A1...0x30F6).contains(scalar.value)
        scalars.append(katakana ? Unicode.Scalar(scalar.value - 0x60)! : scalar)
    }
    return String(scalars).precomposedStringWithCanonicalMapping
}

private func isKana(_ character: Character) -> Bool {
    var scalars = character.unicodeScalars.makeIterator()
    guard let first = scalars.next() else { return false }
    switch first.value {
    case 0x3041...0x3096, 0x309D...0x309F, 0x30A1...0x30FA, 0x30FC...0x30FF, 0x31F0...0x31FF, 0xFF66...0xFF9F: break
    default: return false
    }
    while let next = scalars.next() {
        guard [0x3099, 0x309A, 0xFF9E, 0xFF9F].contains(next.value) else { return false }
    }
    return true
}

private func rubies(in source: NSString, range: NSRange) -> [Ruby] {
    rubyOrEmphasis.matches(in: source as String, range: range).flatMap { match -> [Ruby] in
        let emphasized = match.range(at: 3)
        if emphasized.location != NSNotFound { return rubies(in: source, range: emphasized) }
        return [Ruby(base: source.substring(with: match.range(at: 1)),
                     key: readingKey(source.substring(with: match.range(at: 2))),
                     start: match.range.location, end: NSMaxRange(match.range))]
    }
}

private func startsWithCodeUnits(_ text: String, _ prefix: String) -> Bool {
    text.utf16.starts(with: prefix.utf16)
}

private struct Entry {
    let id: String
    let surface: String
    let kind: String?
    let key: String

    static func ordered(_ a: Entry, _ b: Entry) -> Bool {
        for (left, right) in [(a.key, b.key), (a.surface, b.surface), (a.kind ?? "", b.kind ?? "")]
        where !left.utf16.elementsEqual(right.utf16) {
            return left.utf16.lexicographicallyPrecedes(right.utf16)
        }
        return false
    }
}

/// Exact readings before prefixes; in each group the registered entries come before the ruby.
private func merged(_ entries: [Entry], _ ruby: [Ruby], reading: String) -> [WorkCompletionLookup.Candidate] {
    var candidates: [WorkCompletionLookup.Candidate] = []
    var identities: [[UInt16]: Int] = [:]
    var spellings: [[UInt16]: Int] = [:]
    for exact in [true, false] {
        for entry in entries where entry.key.utf16.elementsEqual(reading.utf16) == exact {
            let spelling = "\(entry.surface)\n\(entry.key)"
            let identity = Array("\(spelling)\n\(entry.kind ?? "")".utf16)
            if let index = identities[identity] {
                candidates[index].entryIds.append(entry.id)
                continue
            }
            identities[identity] = candidates.count
            if spellings[Array(spelling.utf16)] == nil { spellings[Array(spelling.utf16)] = candidates.count }
            candidates.append(.init(text: entry.surface, reading: entry.key, kind: entry.kind, sources: [],
                                    entryIds: [entry.id]))
        }
        for item in ruby where item.key.utf16.elementsEqual(reading.utf16) == exact {
            let spelling = Array("\(item.base)\n\(item.key)".utf16)
            let range = WorkCompletionLookup.SourceRange(from: item.start, to: item.end)
            if let index = spellings[spelling] {
                candidates[index].sources.append(range)
            } else {
                spellings[spelling] = candidates.count
                candidates.append(.init(text: item.base, reading: item.key, sources: [range]))
            }
        }
    }
    return Array(candidates.prefix(maximumCandidates))
}

public func lookupWorkCompletion(
    source: String, anchor: Int, head: Int, registered: [RegisteredReading] = []
) -> WorkCompletionLookup {
    let text = source as NSString
    let start = min(anchor, head)
    let end = max(anchor, head)
    func refuse(_ reason: WorkCompletionLookup.Reason) -> WorkCompletionLookup {
        WorkCompletionLookup(status: .notApplicable, reason: reason)
    }
    // Validate against the original manuscript, not a substring whose grapheme segmentation can differ.
    func isBoundary(_ offset: Int) -> Bool {
        offset >= 0 && offset <= text.length
            && (offset == text.length || text.rangeOfComposedCharacterSequence(at: offset).location == offset)
    }
    guard isBoundary(start), isBoundary(end) else { return refuse(.invalidRange) }
    func substring(_ from: Int, _ to: Int) -> String { text.substring(with: NSRange(location: from, length: to - from)) }
    let lineBreaks = CharacterSet(charactersIn: "\r\n")
    if substring(start, end).rangeOfCharacter(from: lineBreaks) != nil { return refuse(.multiline) }

    // Start offsets of the readings to try, longest first.
    var starts: [Int] = []
    if start < end {
        if substring(start, end).prefix(maximumQueryCharacters + 1).count > maximumQueryCharacters { return refuse(.tooLong) }
        starts = [start]
    } else {
        let found = text.rangeOfCharacter(from: lineBreaks, options: .backwards,
                                          range: NSRange(location: 0, length: start))
        let lineStart = found.location == NSNotFound ? 0 : found.location + found.length
        var offset = start
        for character in substring(lineStart, start).reversed() {
            guard isKana(character) else { break }
            offset -= String(character).utf16.count
            starts.insert(offset, at: 0)
            if starts.count > maximumQueryCharacters { return refuse(.tooLong) }
        }
        if starts.isEmpty { return refuse(.noReading) }
    }

    let from = starts[0]
    let whole = NSRange(location: 0, length: text.length)
    let insideMarkup = rubyOrEmphasis.matches(in: source, range: whole).contains {
        from < NSMaxRange($0.range) && end > $0.range.location
    }
    if insideMarkup { return refuse(.insideMarkup) }

    let lexemes = rubies(in: text, range: whole)
    let entries = registered.flatMap { item in
        item.readings.map { Entry(id: item.id, surface: item.surface, kind: item.kind, key: readingKey($0)) }
    }.sorted(by: Entry.ordered)
    for at in starts {
        let reading = readingKey(substring(at, end))
        // The nearest source before the range first, then the sources after it in order.
        func rank(_ ruby: Ruby) -> (Int, Int) {
            (ruby.start < at ? 0 : 1, ruby.start < at ? -ruby.start : ruby.start)
        }
        let rubyMatches = lexemes.filter { startsWithCodeUnits($0.key, reading) }.sorted { rank($0) < rank($1) }
        let entryMatches = entries.filter { startsWithCodeUnits($0.key, reading) }
        if rubyMatches.isEmpty && entryMatches.isEmpty { continue }
        return WorkCompletionLookup(
            status: .candidates,
            replace: .init(from: at, to: end, text: substring(at, end)),
            reading: reading,
            candidates: merged(entryMatches, rubyMatches, reading: reading))
    }
    return WorkCompletionLookup(status: .noMatch, replace: .init(from: from, to: end, text: substring(from, end)),
                                reading: readingKey(substring(from, end)))
}
