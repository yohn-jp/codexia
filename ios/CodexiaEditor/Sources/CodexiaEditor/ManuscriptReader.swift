#if canImport(UIKit) && canImport(SwiftUI)
import SwiftUI
import UIKit

/// Presentation only. The caller chooses the draft, saved scene or historical revision.
public struct ManuscriptReader: View {
    private let text: String
    @ScaledMetric(relativeTo: .body) private var bodySize: CGFloat = 18
    @State private var percent = 100
    @GestureState private var pinch: CGFloat = 1
    @State private var layout: ManuscriptReaderLayout = .horizontal
    @State private var showsControls = false

    public init(text: String) {
        self.text = text
    }

    private func adjustedPercent(_ scale: CGFloat) -> Int {
        let steps = (CGFloat(percent) * scale / 10).rounded()
        return Int(min(20, max(8, steps))) * 10
    }

    public var body: some View {
        let displayedPercent = adjustedPercent(pinch)
        let size = bodySize * CGFloat(percent) / 100

        ManuscriptReaderTextView(text: text, size: size, layout: layout)
            .frame(maxWidth: 680)
            .frame(maxWidth: .infinity)
            .scaleEffect(pinch, anchor: .top)
            .simultaneousGesture(
                MagnifyGesture()
                    .updating($pinch) { value, scale, _ in scale = value.magnification }
                    .onEnded { percent = adjustedPercent($0.magnification) }
            )
            .overlay(alignment: .top) {
                if pinch != 1 && !showsControls {
                    Text("\(displayedPercent)%")
                        .font(.callout.monospacedDigit())
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(.regularMaterial, in: Capsule())
                        .padding(.top, 8)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(layout == .horizontal ? "縦書きにする" : "横書きにする", systemImage: "rectangle.portrait.rotate") {
                        layout = layout == .horizontal ? .vertical : .horizontal
                    }
                    .accessibilityIdentifier("reader.layout")
                    .accessibilityValue(layout.title)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("文字サイズ", systemImage: "textformat.size") {
                        showsControls.toggle()
                    }
                    .accessibilityIdentifier("reader.size")
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if showsControls {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 12) { sizeButtons }
                        VStack(spacing: 4) { sizeButtons }
                    }
                    .labelStyle(.iconOnly)
                    .buttonStyle(.bordered)
                    .controlSize(.large)
                    .padding(.vertical, 8)
                    .frame(maxWidth: .infinity)
                    .background(.bar)
                }
            }
            .sensoryFeedback(.selection, trigger: percent)
    }

    @ViewBuilder private var sizeButtons: some View {
        Button("小さくする", systemImage: "minus") { percent -= 10 }
            .disabled(percent <= 80)
        Button { percent = 100 } label: {
            Text("\(adjustedPercent(pinch))%").monospacedDigit()
        }
        .accessibilityLabel("標準に戻す")
        .accessibilityValue("\(adjustedPercent(pinch))%")
        Button("大きくする", systemImage: "plus") { percent += 10 }
            .disabled(percent >= 200)
    }
}

enum ManuscriptReaderLayout: Equatable {
    case horizontal
    case vertical

    var title: String { self == .horizontal ? "横書き" : "縦書き" }
}
#endif
