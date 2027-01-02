#if canImport(UIKit) && canImport(SwiftUI)
import SwiftUI
import UIKit

public typealias EditorProtectionHandler = @Sendable (EditorState.Snapshot) async throws -> Void

public enum ReferenceScreen: String, CaseIterable, Identifiable {
    case reading, history, review, knowledge, inbox, settings
    public var id: String { rawValue }
    public var systemImage: String {
        switch self {
        case .reading: return "book"
        case .history: return "clock.arrow.circlepath"
        case .review: return "checklist"
        case .knowledge: return "books.vertical"
        case .inbox: return "tray"
        case .settings: return "gearshape"
        }
    }
    public var title: String {
        switch self {
        case .reading: return "読む"
        case .history: return "履歴"
        case .review: return "レビュー"
        case .knowledge: return "知識"
        case .inbox: return "受信箱"
        case .settings: return "設定"
        }
    }
    public var uxControlID: String? {
        switch self {
        case .reading: return "CTRL-WRT-01.B"
        case .history, .review, .knowledge, .inbox, .settings: return nil
        }
    }
}

/// An editor surface that delegates durable protection to its host before leaving.
public struct AuthoringView: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Binding private var state: EditorState
    private let documentTitle: String?
    private let onProtect: EditorProtectionHandler?
    private let readingDictionary: ReadingDictionary
    private let latestReading: () -> Int
    private let referenceContent: ((ReferenceScreen) -> AnyView)?
    @State private var showingProtectionNotice = false
    @State private var reference: ReferenceScreen?
    @StateObject private var completion = WorkCompletionController()
    @State private var isProtecting = false
    @State private var protectionAlertTitle = "原稿はまだ保護されていません"
    @State private var protectionAlertMessage = "保存機能はまだ利用できません。この画面を離れると入力内容が失われる可能性があります。"

    public init(
        state: Binding<EditorState>,
        documentTitle: String? = nil,
        onProtect: EditorProtectionHandler? = nil,
        readingDictionary: ReadingDictionary = .disabled,
        latestReading: @escaping () -> Int = { 0 },
        referenceContent: ((ReferenceScreen) -> AnyView)? = nil
    ) {
        self._state = state
        self.documentTitle = documentTitle
        self.onProtect = onProtect
        self.readingDictionary = readingDictionary
        self.latestReading = latestReading
        self.referenceContent = referenceContent
    }

    public var body: some View {
        VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 4) {
                if let documentTitle {
                    Text(documentTitle)
                        .font(.headline)
                        // Leave the manuscript room above the keyboard at accessibility sizes.
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? 1 : 2)
                        .accessibilityAddTraits(.isHeader)
                        .accessibilityIdentifier("editor.document-title")
                }
                Label {
                    Text(protectionStatus)
                        .foregroundStyle(isAtRisk ? Color.primary : Color.secondary)
                } icon: {
                    Image(systemName: protectionSymbol)
                        .foregroundStyle(isAtRisk ? Color.orange : Color.secondary)
                }
                .font(.footnote)
                .accessibilityIdentifier("editor.protection-status")
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .background(Color(uiColor: .secondarySystemBackground))
            if let recovered = state.recoveredComposition {
                VStack(spacing: 8) {
                    ScrollView {
                        Text(recovered).frame(maxWidth: .infinity, alignment: .leading)
                            .textSelection(.enabled)
                    }
                    Button("復元した入力を確定") { state.resolveRecoveredComposition(keepingText: true) }
                    if state.canDiscardRecoveredComposition {
                        Button("復元した変換を取り消す", role: .destructive) {
                            state.resolveRecoveredComposition(keepingText: false)
                        }
                    }
                }
                .padding()
            } else {
                ManuscriptEditor(state: $state, completion: completion)
                WorkCompletionCandidates(completion: completion)
            }
        }
        .navigationTitle("原稿")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .navigationBarTrailing) {
                Menu("参照") {
                    ForEach(referenceContent == nil ? [.reading] : ReferenceScreen.allCases) { screen in
                        Button(screen.title, systemImage: screen.systemImage) { reference = screen }
                            .accessibilityIdentifier(screen.uxControlID ?? "reference.\(screen.rawValue)")
                    }
                }
                .disabled(state.isComposing)
            }
            ToolbarItem(placement: .navigationBarTrailing) {
                Button("作品補完") { Task { await completion.request() } }
                    .disabled(state.isComposing || state.recoveredComposition != nil)
                    .accessibilityIdentifier("editor.work-completion")
            }
            ToolbarItem(placement: .navigationBarTrailing) {
                if onProtect != nil {
                    Button("保護") { protectCurrentSnapshot() }
                        .disabled(state.isCurrentVersionProtected || isProtecting)
                        .accessibilityIdentifier("editor.protect")
                }
            }
        }
        // Candidates made from an earlier list of registered readings are withdrawn with it.
        .onChange(of: readingDictionary, initial: true) { _, value in
            completion.latestReading = latestReading
            completion.use(value)
        }
        .accessibilityIdentifier("screen.writing")
        .sheet(item: $reference) { screen in
            NavigationStack {
                Group {
                    if screen != .reading, let referenceContent {
                        referenceContent(screen)
                    } else {
                        ManuscriptReader(text: state.text)
                            // The sheet reads the editor's buffer, which can be ahead of the saved revision.
                            .safeAreaInset(edge: .top, spacing: 0) {
                                if state.hasLocalEdits {
                                    Label("サーバー未確定の変更を含む本文です", systemImage: "pencil.line")
                                        .font(.footnote)
                                        .padding(.vertical, 8)
                                        .frame(maxWidth: .infinity)
                                        .background(.bar)
                                }
                            }
                            .navigationTitle(documentTitle ?? screen.title)
                            .navigationBarTitleDisplayMode(.inline)
                    }
                }
                .accessibilityIdentifier("screen.\(screen.rawValue)")
                .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("閉じる") { reference = nil } } }
            }
        }
        .alert(protectionAlertTitle, isPresented: $showingProtectionNotice) {
            Button("編集を続ける", role: .cancel) { }
        } message: {
            Text(protectionAlertMessage)
        }
    }

    private var protectionStatus: String {
        if isProtecting { return "端末に保護中…" }
        if state.isComposing {
            return state.isCurrentVersionProtected
                ? "変換中の原稿を端末に保護済み — サーバー保存は入力確定後に行います"
                : "日本語入力中 — この端末には未保護です"
        }
        if state.hasLocalEdits {
            return state.canLeave
                ? "端末に保護済み — サーバー未確定"
                : "未保護 — この端末にも保存されていません"
        }
        return onProtect == nil ? "未編集" : "保存済み"
    }

    /// Input that would be lost if the app ended now.
    private var isAtRisk: Bool { !isProtecting && !state.isCurrentVersionProtected }

    private var protectionSymbol: String {
        if isProtecting { return "lock.fill" }
        if state.isComposing { return "keyboard" }
        if state.hasLocalEdits { return state.canLeave ? "lock.fill" : "exclamationmark.triangle.fill" }
        return onProtect == nil ? "pencil.line" : "checkmark.circle.fill"
    }

    private func protectCurrentSnapshot() {
        guard let onProtect else { return }
        let snapshot = state.snapshot
        isProtecting = true
        Task { @MainActor in
            defer { isProtecting = false }
            do {
                try await onProtect(snapshot)
                guard state.isCurrent(snapshot) else {
                    showProtectionNotice(
                        title: "別の原稿が開かれています",
                        message: "保護処理が完了しましたが、現在の原稿は変わっています。現在の原稿を確認してください。"
                    )
                    return
                }
                var current = state
                current.markProtected(snapshot)
                state = current
            } catch {
                showProtectionNotice(
                    title: "原稿を保護できませんでした",
                    // The thrown values are internal codes, not wording for the author.
                    message: "入力は画面に残っています。端末の空き容量とロック状態を確認して、もう一度保護してください。"
                )
            }
        }
    }

    private func showProtectionNotice(title: String, message: String) {
        protectionAlertTitle = title
        protectionAlertMessage = message
        showingProtectionNotice = true
    }
}
#endif
