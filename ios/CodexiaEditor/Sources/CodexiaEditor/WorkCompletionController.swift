#if canImport(UIKit) && canImport(SwiftUI)
import SwiftUI
import UIKit

/// Binds one explicit completion request to the text view it read. Showing or cancelling candidates changes nothing.
@MainActor
final class WorkCompletionController: ObservableObject {
    struct Target {
        let id: Int
        let sessionID: UUID
        let text: String
        let selection: NSRange
    }

    struct Offer {
        let target: Target
        let range: NSRange
        let candidates: [WorkCompletionLookup.Candidate]
        let generation: Int
    }

    @Published private(set) var offer: Offer?
    @Published private(set) var notice: String?
    private weak var textView: UITextView?
    private weak var coordinator: ManuscriptEditor.Coordinator?
    private var requestGeneration = 0
    private var pending: Target?
    private var dictionary = ReadingDictionary.disabled
    /// The owner's latest read. It can move on before the view hands over the new dictionary.
    var latestReading: () -> Int = { 0 }

    func attach(_ textView: UITextView, _ coordinator: ManuscriptEditor.Coordinator) {
        if self.textView !== textView || self.coordinator !== coordinator {
            cancel()
            self.coordinator?.completion = nil
        }
        self.textView = textView
        self.coordinator = coordinator
        coordinator.completion = self
    }

    func detach(_ textView: UITextView, _ coordinator: ManuscriptEditor.Coordinator) {
        guard self.textView === textView, self.coordinator === coordinator else { return }
        cancel()
        coordinator.completion = nil
        self.textView = nil
        self.coordinator = nil
    }

    /// A new dictionary ends the requests that used entries of the old one: cancelling advances the request
    /// generation, which both display and accept check. Ruby-only candidates stay, as every save reads again.
    func use(_ dictionary: ReadingDictionary) {
        guard dictionary != self.dictionary else { return }
        let lookupUsesEntries = pending != nil && !self.dictionary.entries.isEmpty
        self.dictionary = dictionary
        let withdrawn = offer?.candidates.contains { !$0.entryIds.isEmpty } ?? false
        guard withdrawn || lookupUsesEntries else { return }
        cancel()
        if withdrawn { notice = Self.dictionaryChanged }
    }

    private static let dictionaryChanged = "登録した読みを取り直すため候補を閉じました。もう一度呼び出してください。"

    private func isOutdated(_ candidates: [WorkCompletionLookup.Candidate], _ generation: Int) -> Bool {
        generation != latestReading() && candidates.contains { !$0.entryIds.isEmpty }
    }

    /// The author scrolling ends the request. UIKit also scrolls on its own while it settles the caret or the
    /// layout; that only withdraws a candidate whose target left the screen. Display and accept check it again.
    func positionDidChange() {
        guard let textView else { return }
        if textView.isTracking || textView.isDragging || textView.isDecelerating {
            if pending != nil || offer != nil { cancel() }
        } else if let offer, visibleTextRange(offer.range, in: textView) == nil {
            cancel()
        }
    }

    /// The manuscript is parsed off the main thread; every intervening edit or selection change invalidates the request.
    func request(lookup: (@Sendable (String, Int, Int) async -> WorkCompletionLookup)? = nil) async {
        let dictionary = dictionary
        let lookup = lookup ?? { text, anchor, head in
            await Task.detached(priority: .userInitiated) {
                lookupWorkCompletion(source: text, anchor: anchor, head: head, registered: dictionary.entries)
            }.value
        }
        cancel()
        guard let textView, let coordinator, coordinator.hasCurrentBinding,
              textView.isEditable, textView.markedTextRange == nil else { return }
        let target = Target(id: requestGeneration, sessionID: coordinator.sessionID,
                            text: textView.text, selection: textView.selectedRange)
        pending = target
        let result = await lookup(target.text, target.selection.location, NSMaxRange(target.selection))
        guard target.id == requestGeneration else { return }
        pending = nil
        guard isCurrent(target, textView, coordinator) else { return }
        let degraded = dictionary.isUnavailable ? "登録した読みを取得できないため、原稿のルビだけを引いています。" : nil
        let waiting = dictionary.isPending ? "登録した読みを取得中です。" : nil
        guard result.status == .candidates, let replace = result.replace else {
            let explanation = Self.explanation(result, hasEntries: !dictionary.entries.isEmpty)
            notice = result.status == .noMatch ? (degraded ?? waiting ?? "") + explanation : explanation
            return
        }
        let range = NSRange(location: replace.from, length: replace.to - replace.from)
        // An explicit request shows both ends before offering a candidate.
        reveal(range, in: textView)
        guard target.id == requestGeneration, isCurrent(target, textView, coordinator),
              visibleTextRange(range, in: textView) != nil else {
            if target.id == requestGeneration {
                notice = "対象が画面に収まらないため補完を表示できません。"
            }
            return
        }
        guard !isOutdated(result.candidates, dictionary.generation) else {
            notice = Self.dictionaryChanged
            return
        }
        notice = degraded
        offer = Offer(target: target, range: range, candidates: result.candidates, generation: dictionary.generation)
    }

    /// A delayed button event must not consume or apply a candidate from a different request.
    func accept(_ index: Int, requestID: Int) {
        guard let offer, offer.target.id == requestID, offer.candidates.indices.contains(index) else { return }
        self.offer = nil
        let candidate = offer.candidates[index]
        guard !isOutdated([candidate], offer.generation) else {
            notice = Self.dictionaryChanged
            return
        }
        guard let textView, let coordinator, isCurrent(offer.target, textView, coordinator),
              let target = visibleTextRange(offer.range, in: textView) else {
            notice = "原稿が変わったか、対象が画面外のため適用しませんでした。もう一度呼び出してください。"
            return
        }
        guard !(textView.text as NSString).substring(with: offer.range).utf16.elementsEqual(candidate.text.utf16) else { return }
        textView.replace(target, withText: candidate.text)
        coordinator.synchronize(textView)
    }

    /// Only the candidate whose native focus is active handles hardware navigation.
    func handleCandidateKey(_ key: KeyEquivalent, focus: inout Int?, requestID: Int) -> KeyPress.Result {
        guard let index = focus, let offer, offer.target.id == requestID, offer.candidates.indices.contains(index),
              let textView, let coordinator, isCurrent(offer.target, textView, coordinator),
              visibleTextRange(offer.range, in: textView) != nil else { return .ignored }
        switch key {
        case .upArrow:
            focus = max(0, index - 1)
        case .downArrow:
            focus = min(offer.candidates.count - 1, index + 1)
        case .return:
            accept(index, requestID: requestID)
            focus = nil
            textView.becomeFirstResponder()
        case .escape:
            cancel()
            focus = nil
            textView.becomeFirstResponder()
        default:
            return .ignored
        }
        return .handled
    }

    func cancel() {
        requestGeneration += 1
        pending = nil
        // A @Published write publishes even without a change, and `attach` runs inside a view update.
        if offer != nil { offer = nil }
        if notice != nil { notice = nil }
    }

    /// Invalidates pending computation as well as displayed results. Returning to the old text or selection cannot revive it.
    func invalidate() {
        guard let target = pending ?? offer?.target else { return }
        guard let textView, let coordinator, isCurrent(target, textView, coordinator) else {
            cancel()
            return
        }
    }

    private func isCurrent(_ target: Target, _ textView: UITextView, _ coordinator: ManuscriptEditor.Coordinator) -> Bool {
        self.textView === textView && self.coordinator === coordinator && coordinator.hasCurrentBinding
            && coordinator.sessionID == target.sessionID && textView.isEditable && textView.markedTextRange == nil
            && textView.selectedRange == target.selection && textView.text.utf16.elementsEqual(target.text.utf16)
    }

    /// `scrollRangeToVisible` may animate or leave the target under an inset, so the offset is settled at once.
    private func reveal(_ range: NSRange, in textView: UITextView) {
        textView.scrollRangeToVisible(range)
        textView.layoutIfNeeded()
        guard visibleTextRange(range, in: textView) == nil, let target = textRange(range, in: textView) else { return }
        let ends = textView.caretRect(for: target.start).union(textView.caretRect(for: target.end))
        let inset = textView.adjustedContentInset
        var offset = textView.contentOffset
        offset.y = max(min(offset.y, ends.minY - inset.top), ends.maxY + inset.bottom - textView.bounds.height)
        textView.setContentOffset(offset, animated: false)
        textView.layoutIfNeeded()
    }

    private func textRange(_ range: NSRange, in textView: UITextView) -> UITextRange? {
        guard let start = textView.position(from: textView.beginningOfDocument, offset: range.location),
              let end = textView.position(from: start, offset: range.length) else { return nil }
        return textView.textRange(from: start, to: end)
    }

    private func visibleTextRange(_ range: NSRange, in textView: UITextView) -> UITextRange? {
        guard let target = textRange(range, in: textView) else { return nil }
        // The offset is rounded to pixels, so an end that touches the edge still counts.
        let visible = textView.bounds.inset(by: textView.adjustedContentInset).insetBy(dx: -1, dy: -1)
        guard visible.contains(textView.caretRect(for: target.start)), visible.contains(textView.caretRect(for: target.end)) else { return nil }
        return target
    }

    private static func explanation(_ result: WorkCompletionLookup, hasEntries: Bool) -> String {
        switch result.reason {
        case .noReading: return "カーソルの直前にかながありません。引きたい読みを選択してください。"
        case .insideMarkup: return "ルビや傍点の中、またはまたぐ位置では作品補完を使えません。"
        case .multiline: return "1行の中の読みを選択してください。"
        case .tooLong: return "読みが長すぎます。引きたい部分だけを選択してください。"
        case .invalidRange: return "文字の途中では作品補完を使えません。範囲を選び直してください。"
        case nil:
            return hasEntries
                ? "この原稿のルビと登録した読みに、一致する読みはありません。"
                : "この原稿のルビに、一致する読みはありません。"
        }
    }
}

/// Candidates below the manuscript. Tapping them does not resign the text view, so the keyboard stays.
struct WorkCompletionCandidates: View {
    @ObservedObject var completion: WorkCompletionController
    @FocusState private var focusedCandidate: Int?

    var body: some View {
        if completion.offer != nil || completion.notice != nil {
            VStack(alignment: .leading, spacing: 8) {
                if let offer = completion.offer {
                    ForEach(Array(offer.candidates.enumerated()), id: \.offset) { index, candidate in
                        Button { completion.accept(index, requestID: offer.target.id) } label: {
                            Text("\(candidate.text)（\(candidate.reading)\(candidate.kind.map { "・\($0)" } ?? "")）")
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .accessibilityIdentifier("completion.candidate.\(index)")
                        .focusable()
                        .focused($focusedCandidate, equals: index)
                        .onKeyPress(keys: [.upArrow, .downArrow, .return, .escape], phases: .down) { press in
                            var focus = focusedCandidate
                            let result = completion.handleCandidateKey(press.key, focus: &focus, requestID: offer.target.id)
                            focusedCandidate = focus
                            return result
                        }
                    }
                }
                if let notice = completion.notice {
                    Text(notice).font(.caption)
                }
                Button("閉じる") { completion.cancel() }
                    .accessibilityIdentifier("completion.close")
            }
            .padding()
            .onChange(of: completion.offer?.target.id) { _, _ in focusedCandidate = nil }
        }
    }
}
#endif
