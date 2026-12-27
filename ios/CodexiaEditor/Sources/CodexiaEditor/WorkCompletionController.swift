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
    private var requestGeneration = 0

    func attach(_ textView: UITextView, _ coordinator: ManuscriptEditor.Coordinator) {
        self.textView = textView
        self.coordinator = coordinator
        coordinator.completion = self
    }

    /// The manuscript is parsed off the main thread; a result for text or a selection that moved is dropped.
    func request() async {
        cancel()
        let generation = requestGeneration
        guard let textView, let coordinator, textView.isEditable, textView.markedTextRange == nil else { return }
        let selection = textView.selectedRange
        let text: String = textView.text
        let sessionID = coordinator.sessionID
        let result = await Task.detached(priority: .userInitiated) {
            lookupWorkCompletion(source: text, anchor: selection.location, head: NSMaxRange(selection))
        }.value
        let pending = Offer(sessionID: sessionID, text: text, selection: selection,
                            range: NSRange(location: result.replace?.from ?? 0,
                                           length: (result.replace?.to ?? 0) - (result.replace?.from ?? 0)),
                            candidates: result.candidates)
        guard generation == requestGeneration, isCurrent(pending, textView, coordinator) else { return }
        guard result.status == .candidates else {
            notice = Self.explanation(result)
            return
        }
        // An explicit request shows the target first.
        textView.scrollRangeToVisible(pending.range)
        offer = pending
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
        requestGeneration += 1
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
