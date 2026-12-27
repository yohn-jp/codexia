import Foundation
import XCTest
@testable import CodexiaEditor

/// The same expectations as the web tests, in the same UTF-16 code units.
final class WorkCompletionFixtureTests: XCTestCase {
    private struct Fixture: Decodable { let cases: [Case] }
    private struct Case: Decodable { let id: String; let source: String; let selection: Selection; let expected: Expected }
    private struct Selection: Decodable { let anchor: Int; let head: Int }
    private struct Expected: Decodable {
        let status: String
        let reason: String?
        let reading: String?
        let replace: Replacement?
        let candidates: [Candidate]?
        let accept: Accept?
    }
    private struct Replacement: Decodable { let from: Int; let to: Int; let text: String }
    private struct Candidate: Decodable { let text: String; let reading: String }
    private struct Accept: Decodable { let candidate: Int; let source: String }

    private func loadFixture() throws -> Fixture {
        let url = try XCTUnwrap(Bundle.module.url(forResource: "work-completion", withExtension: "json"))
        let fixture = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
        XCTAssertFalse(fixture.cases.isEmpty)
        return fixture
    }

    func testLookupResolvesEverySharedCase() throws {
        for item in try loadFixture().cases {
            let result = lookupWorkCompletion(source: item.source, anchor: item.selection.anchor, head: item.selection.head)
            let expected = item.expected
            XCTAssertEqual(result.status.rawValue, expected.status, item.id)
            XCTAssertEqual(result.reason?.rawValue, expected.reason, item.id)
            XCTAssertEqual(result.reading.map { Array($0.utf16) }, expected.reading.map { Array($0.utf16) }, item.id)
            XCTAssertEqual(result.replace?.from, expected.replace?.from, item.id)
            XCTAssertEqual(result.replace?.to, expected.replace?.to, item.id)
            XCTAssertEqual(result.replace.map { Array($0.text.utf16) }, expected.replace.map { Array($0.text.utf16) }, item.id)
            XCTAssertEqual(result.candidates.map(\.text), expected.candidates?.map(\.text) ?? [], item.id)
            XCTAssertEqual(result.candidates.map(\.reading), expected.candidates?.map(\.reading) ?? [], item.id)
        }
    }

    func testOriginalGraphemeBoundsAndSourceSets() {
        let source = "｜銀河《ぎんが》\n｜銀河《ギンガ》\nぎん"
        let result = lookupWorkCompletion(source: source, anchor: source.utf16.count, head: source.utf16.count)
        let originals = result.candidates.first?.sources.map {
            (source as NSString).substring(with: NSRange(location: $0.from, length: $0.to - $0.from))
        }
        XCTAssertEqual(originals, ["｜銀河《ギンガ》", "｜銀河《ぎんが》"])
        for invalid in ["あ\u{3099}", "😀"] {
            XCTAssertEqual(lookupWorkCompletion(source: invalid, anchor: 1, head: 1).reason, .invalidRange)
        }
        XCTAssertEqual(lookupWorkCompletion(source: source, anchor: -1, head: 0).reason, .invalidRange)
        let long = String(repeating: "あ", count: 65)
        XCTAssertEqual(lookupWorkCompletion(source: long, anchor: 65, head: 65).reason, .tooLong)
    }

    func testReplacementRangesUseUTF16CodeUnits() throws {
        let fixture = try loadFixture()
        for item in fixture.cases {
            guard let replace = item.expected.replace else { continue }
            let source = item.source as NSString
            let range = NSRange(location: replace.from, length: replace.to - replace.from)
            // String equality accepts canonically equivalent text, so compare code units.
            XCTAssertEqual(Array(source.substring(with: range).utf16), Array(replace.text.utf16), item.id)
            guard let accept = item.expected.accept, let candidates = item.expected.candidates else { continue }
            let applied = source.replacingCharacters(in: range, with: candidates[accept.candidate].text)
            XCTAssertEqual(Array(applied.utf16), Array(accept.source.utf16), item.id)
        }
    }
}
