// Preview only (#2553). CoreText is not available, so vertical typesetting and ruby are unverified:
// this shows the Markdown source horizontally.
import SwiftUI

struct ManuscriptReader: View {
    private let text: String

    init(text: String) { self.text = text }

    var body: some View {
        ScrollView {
            Text(text)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding()
        }
        .safeAreaInset(edge: .top) {
            Text("プレビュー代替表示: 縦書き・ルビは未検証")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }
}
