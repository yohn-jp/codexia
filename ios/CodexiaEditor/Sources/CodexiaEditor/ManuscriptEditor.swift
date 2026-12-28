#if canImport(UIKit) && canImport(SwiftUI)
import SwiftUI
import UIKit

/// A single TextKit 2 editing surface. UIKit owns composition, selection and undo.
public struct ManuscriptEditor: UIViewRepresentable {
    @Binding private var state: EditorState

    private var completion: WorkCompletionController?

    public init(state: Binding<EditorState>) { self._state = state }

    init(state: Binding<EditorState>, completion: WorkCompletionController) {
        self.init(state: state)
        self.completion = completion
    }

    public func makeCoordinator() -> Coordinator { Coordinator(state: $state) }

    public func makeUIView(context: Context) -> UITextView {
        let view = Self.makeTextView(text: state.text, coordinator: context.coordinator)
        completion?.attach(view, context.coordinator)
        return view
    }

    static func makeTextView(text: String, coordinator: Coordinator) -> UITextView {
        let view = UITextView(usingTextLayoutManager: true)
        view.delegate = coordinator
        view.text = text
        view.font = UIFont.preferredFont(forTextStyle: .body)
        view.adjustsFontForContentSizeCategory = true
        view.accessibilityLabel = "原稿本文"
        view.textContainerInset = UIEdgeInsets(top: 12, left: 12, bottom: 12, right: 12)
        view.alwaysBounceVertical = true
        view.keyboardDismissMode = .interactive
        return view
    }

    public func updateUIView(_ view: UITextView, context: Context) {
        guard context.coordinator.prepareForUpdate(with: $state, in: view) else { return }
        // Never replace a live input session. The model rejects stale responses,
        // and the text view remains the owner of IME and selection while focused.
        guard view.markedTextRange == nil, !view.isFirstResponder,
              !view.text.utf8.elementsEqual(state.text.utf8) else { return }
        context.coordinator.completion?.cancel()
        Self.applyText(state.text, to: view)
    }

    public static func dismantleUIView(_ view: UITextView, coordinator: Coordinator) {
        coordinator.completion?.detach(view, coordinator)
    }

    private static func applyText(_ text: String, to view: UITextView) {
        let selection = view.selectedRange
        let offset = view.contentOffset
        view.text = text
        let length = (text as NSString).length
        let location = min(selection.location, length)
        view.selectedRange = NSRange(location: location, length: min(selection.length, length - location))
        view.setContentOffset(offset, animated: false)
    }

    public final class Coordinator: NSObject, UITextViewDelegate {
        fileprivate var state: Binding<EditorState>
        private(set) var documentID: String
        private(set) var sessionID: UUID
        private var deferredReplacement: Binding<EditorState>?
        var hasCurrentBinding: Bool {
            deferredReplacement == nil && state.wrappedValue.documentID == documentID && state.wrappedValue.sessionID == sessionID
        }
        weak var completion: WorkCompletionController?
        init(state: Binding<EditorState>) {
            self.state = state
            self.documentID = state.wrappedValue.documentID
            self.sessionID = state.wrappedValue.sessionID
        }

        /// Keeps a live UITextView attached to its original document session.
        /// Returns false while a new identity is deferred or installed.
        @discardableResult
        func prepareForUpdate(with incoming: Binding<EditorState>, in textView: UITextView) -> Bool {
            let next = incoming.wrappedValue
            guard next.documentID == documentID, next.sessionID == sessionID else {
                // Hosts should pass their navigation protection gate first. This
                // fallback prevents focused keystrokes from crossing identities.
                completion?.cancel()
                deferredReplacement = incoming
                if textView.markedTextRange == nil, !textView.isFirstResponder {
                    finishDeferredReplacement(in: textView)
                }
                return false
            }
            state = incoming
            deferredReplacement = nil
            return true
        }

        func finishDeferredReplacement(in textView: UITextView) {
            guard let replacement = deferredReplacement else { return }
            deferredReplacement = nil
            state = replacement
            documentID = replacement.wrappedValue.documentID
            sessionID = replacement.wrappedValue.sessionID
            textView.text = replacement.wrappedValue.text
            textView.selectedRange = NSRange(location: 0, length: 0)
            textView.setContentOffset(.zero, animated: false)
            completion?.cancel()
        }

        @discardableResult
        func synchronize(_ textView: UITextView) -> Bool {
            var current = state.wrappedValue
            // A SwiftUI binding can keep the same storage location while its
            // value is replaced. Never write the old TextView into that new session.
            guard current.documentID == documentID, current.sessionID == sessionID else { return false }
            if textView.markedTextRange != nil {
                current.updateComposition(textView.text)
            } else {
                current.edit(textView.text)
                current.setComposing(false)
            }
            state.wrappedValue = current
            return true
        }

        public func textViewDidChange(_ textView: UITextView) {
            completion?.cancel()
            synchronize(textView)
        }
        public func textViewDidChangeSelection(_ textView: UITextView) {
            completion?.invalidate()
            if textView.markedTextRange != nil || state.wrappedValue.isComposing {
                synchronize(textView)
            }
        }
        public func scrollViewDidScroll(_ scrollView: UIScrollView) {
            completion?.positionDidChange()
        }
        public func textViewDidBeginEditing(_ textView: UITextView) {
            var current = state.wrappedValue
            guard current.documentID == documentID, current.sessionID == sessionID else { return }
            current.setFocused(true)
            state.wrappedValue = current
        }
        public func textViewDidEndEditing(_ textView: UITextView) {
            guard synchronize(textView) else {
                finishDeferredReplacement(in: textView)
                return
            }
            var current = state.wrappedValue
            guard current.documentID == documentID, current.sessionID == sessionID else {
                finishDeferredReplacement(in: textView)
                return
            }
            current.setFocused(false)
            // Install a deferred response before focus can return to this view.
            if textView.markedTextRange == nil, !textView.text.utf8.elementsEqual(current.text.utf8) {
                completion?.cancel()
                ManuscriptEditor.applyText(current.text, to: textView)
            }
            state.wrappedValue = current
            finishDeferredReplacement(in: textView)
        }
    }
}
#endif
