#if canImport(UIKit) && canImport(SwiftUI)
import SwiftUI
import UIKit

/// Binds one explicit completion request to the text view it read. Showing or cancelling candidates changes nothing.
@MainActor
final class WorkCompletionController: ObservableObject {
    struct Offer {
        let sessionID: UUID
        let text: String
        let selection: NSRange
        let range: NSRange
        let candidates: [WorkCompletionLookup.Candidate]
    }

    @Published private(set) var offer: Offer?
    @Published private(set) var notice: String?
    private weak var textView: UITextView?
    private weak var coordinator: ManuscriptEditor.Coordinator?

    func attach(_ textView: UITextView, _ coordinator: ManuscriptEditor.Coordinator) {
        self.textView = textView
        self.coordinator = coordinator
        coordinator.completion = self
    }

    func request() {
        cancel()
        guard let textView, let coordinator, textView.isEditable, textView.markedTextRange == nil else { return }
        let selection = textView.selectedRange
        let result = lookupWorkCompletion(source: textView.text, anchor: selection.location, head: NSMaxRange(selection))
        guard result.status == .candidates, let replace = result.replace else {
            notice = Self.explanation(result)
            return
        }
        let range = NSRange(location: replace.from, length: replace.to - replace.from)
        // An explicit request shows the target first.
        textView.scrollRangeToVisible(range)
        offer = Offer(sessionID: coordinator.sessionID, text: textView.text, selection: selection, range: range,
                      candidates: result.candidates)
    }

    /// The offer is consumed first, so a second tap finds nothing to apply.
    func accept(_ candidate: WorkCompletionLookup.Candidate) {
        guard let offer else { return }
        self.offer = nil
        guard let textView, let coordinator, isCurrent(offer, textView, coordinator), textView.isEditable,
              let start = textView.position(from: textView.beginningOfDocument, offset: offer.range.location),
              let end = textView.position(from: start, offset: offer.range.length),
              let target = textView.textRange(from: start, to: end),
              textView.bounds.intersects(textView.firstRect(for: target)) else {
            notice = "原稿が変わったか、対象が画面外のため適用しませんでした。もう一度呼び出してください。"
            return
        }
        guard !(textView.text as NSString).substring(with: offer.range).utf16.elementsEqual(candidate.text.utf16) else { return }
        textView.replace(target, withText: candidate.text)
        coordinator.synchronize(textView)
    }

    func cancel() {
        offer = nil
        notice = nil
    }

    /// Ends a request whose text, selection, session or composition has moved.
    func invalidate() {
        guard let offer else { return }
        guard let textView, let coordinator, isCurrent(offer, textView, coordinator) else {
            self.offer = nil
            return
        }
    }

    private func isCurrent(_ offer: Offer, _ textView: UITextView, _ coordinator: ManuscriptEditor.Coordinator) -> Bool {
        coordinator.sessionID == offer.sessionID && textView.markedTextRange == nil
            && textView.selectedRange == offer.selection && textView.text.utf16.elementsEqual(offer.text.utf16)
    }

    private static func explanation(_ result: WorkCompletionLookup) -> String {
        switch result.reason {
        case .noReading: return "カーソルの直前にかながありません。引きたい読みを選択してください。"
        case .insideMarkup: return "ルビや傍点の中、またはまたぐ位置では作品補完を使えません。"
        case .multiline: return "1行の中の読みを選択してください。"
        case .tooLong: return "読みが長すぎます。引きたい部分だけを選択してください。"
        case nil: return "この原稿のルビに、一致する読みはありません。"
        }
    }
}

/// Candidates below the manuscript. Tapping them does not resign the text view, so the keyboard stays.
struct WorkCompletionCandidates: View {
    @ObservedObject var completion: WorkCompletionController

    var body: some View {
        if completion.offer != nil || completion.notice != nil {
            VStack(alignment: .leading, spacing: 8) {
                if let offer = completion.offer {
                    ForEach(Array(offer.candidates.enumerated()), id: \.offset) { index, candidate in
                        Button { completion.accept(candidate) } label: {
                            Text("\(candidate.text)（ルビ由来・\(candidate.reading)）")
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .accessibilityIdentifier("completion.candidate.\(index)")
                    }
                }
                if let notice = completion.notice {
                    Text(notice).font(.caption)
                }
                Button("閉じる") { completion.cancel() }
                    .keyboardShortcut(.cancelAction)
                    .accessibilityIdentifier("completion.close")
            }
            .padding()
        }
    }
}
#endif
