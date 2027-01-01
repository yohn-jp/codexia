# Codexia Tether preview captures

Screenshots captured from the isolated Codexia SwiftUI target in Tether using Playwright and Chromium. Each PNG is 1440×960 and includes the Tether preview shell around the simulated iPhone.

- [Library](codexia-polished-library.png)
- [Account sheet](codexia-polished-account.png)
- [Debug project](codexia-polished-project.png)
- [Outline](codexia-polished-outline.png)
- [Writing](codexia-polished-writing.png)
- [Reference menu](codexia-polished-reference-menu.png)
- [Reading sheet](codexia-polished-reading.png)
- [Unprotected input state](codexia-polished-writing-typed.png)
- [Back navigation protection guard](codexia-polished-back-guard.png)

The Tether target reuses Codexia's existing `LibraryView`, `AccountScreen`, debug fixture, `AuthoringView`, and `EditorState`. Its API/authentication owner and UIKit `UITextView` are replaced by isolated preview adapters. Long-text line spacing in Tether's `TextEditor` differs from the native UIKit editor, so these captures are for SwiftUI structure and navigation review, not native editor acceptance.

These files are retained on the `codexia/tether-preview-artifacts` branch, separately from the UI polish pull request.
