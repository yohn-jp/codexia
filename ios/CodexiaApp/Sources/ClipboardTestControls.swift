#if DEBUG
import SwiftUI
import UIKit

/// UI test hook (`--codexia-test-clipboard`): copies and pastes through the focused UIKit editor,
/// because the system edit menu cannot be driven reliably from XCUITest.
struct ClipboardTestControls: ViewModifier {
    let text: String
    @State private var copied = false
    private let isEnabled = ProcessInfo.processInfo.arguments.contains("--codexia-test-clipboard")

    func body(content: Content) -> some View {
        content.safeAreaInset(edge: .bottom, spacing: 0) {
            if isEnabled {
                HStack {
                    Button("選択してコピー") {
                        guard let editor = focusedEditor else { return }
                        UIPasteboard.general.items = []
                        editor.selectAll(nil)
                        editor.copy(nil)
                        copied = UIPasteboard.general.string == text
                    }
                    .accessibilityIdentifier("fixture.clipboard.copy")
                    if copied {
                        Text("ペーストボード照合済み")
                            .accessibilityIdentifier("fixture.clipboard.verified")
                    }
                    Button("末尾に貼り付け") {
                        guard let editor = focusedEditor else { return }
                        editor.selectedRange = NSRange(location: editor.text.utf16.count, length: 0)
                        editor.paste(nil)
                    }
                    .accessibilityIdentifier("fixture.clipboard.paste")
                }
                .padding()
                .background(.bar)
            }
        }
    }

    private var focusedEditor: UITextView? {
        let windows = UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }
        for window in windows {
            if let editor = findFocusedEditor(in: window) { return editor }
        }
        return nil
    }

    private func findFocusedEditor(in view: UIView) -> UITextView? {
        if let editor = view as? UITextView, editor.isFirstResponder, editor.accessibilityLabel == "原稿本文" {
            return editor
        }
        for child in view.subviews {
            if let editor = findFocusedEditor(in: child) { return editor }
        }
        return nil
    }
}
#endif
