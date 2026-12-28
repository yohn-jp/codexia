import CodexiaAPI
import CodexiaEditor
import CodexiaTransport
import SwiftUI

/// The committed manuscript of one scene. Reading never changes the source text.
struct ReadingScreen: View {
    let account: AccountSession
    let projectID: String
    let documentID: String

    var body: some View {
        RemoteContent {
            try await account.waitForSave(projectID: projectID, documentID: documentID)
            return try await account.loadDocument(projectID: projectID, documentID: documentID)
        } content: { document in
            ManuscriptText(text: document.text)
                .navigationTitle(document.title)
        }
        .accessibilityIdentifier("screen.reading")
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct ManuscriptText: View {
    let text: String

    var body: some View {
        ScrollView {
            // Lines are laid out lazily so that a long manuscript opens promptly.
            LazyVStack(alignment: .leading, spacing: 8) {
                ForEach(Array(text.components(separatedBy: "\n").enumerated()), id: \.offset) { _, line in
                    Text(verbatim: line.isEmpty ? " " : line)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .fontDesign(.serif)
            .padding()
            .frame(maxWidth: 640)
            .frame(maxWidth: .infinity)
        }
    }
}

struct HistoryScreen: View {
    let account: AccountSession
    let projectID: String
    let documentID: String
    let allowsRestore: Bool

    @State private var revisions: [Components.Schemas.PersistenceDocumentRevisionSummary] = []
    @State private var nextBefore: String?
    @State private var message: String?
    @State private var loading = true

    init(account: AccountSession, projectID: String, documentID: String, allowsRestore: Bool) {
        self.account = account
        self.projectID = projectID
        self.documentID = documentID
        self.allowsRestore = allowsRestore
    }

    var body: some View {
        List {
            if let message {
                Section {
                    Text(message).foregroundStyle(.secondary)
                    Button("再試行") { Task { await load(continuing: false) } }
                }
            }
            ForEach(revisions, id: \.id) { revision in
                NavigationLink {
                    RevisionScreen(account: account, projectID: projectID, documentID: documentID,
                                   revision: revision, isCurrent: revision.id == revisions.first?.id,
                                   allowsRestore: allowsRestore) {
                        await load(continuing: false)
                    }
                } label: {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text(revision.createdAt, format: .dateTime.year().month().day().hour().minute())
                            if revision.id == revisions.first?.id {
                                Text("現在").font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        Text(revision.preview).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                    }
                }
                .accessibilityIdentifier("history.revision.\(revision.id)")
            }
            if nextBefore != nil {
                Button("さらに表示") { Task { await load(continuing: true) } }.disabled(loading)
            }
            if loading { ProgressView() }
        }
        .overlay {
            if !loading, message == nil, revisions.isEmpty {
                ContentUnavailableView("履歴はまだありません", systemImage: "clock.arrow.circlepath")
            }
        }
        .accessibilityIdentifier("screen.history")
        .navigationTitle("履歴")
        .task { await load(continuing: false) }
        .refreshable { await load(continuing: false) }
    }

    private func load(continuing: Bool) async {
        loading = true
        defer { loading = false }
        let before = continuing ? nextBefore : nil
        do {
            let page = try await account.read { client in
                try await client.persistence_document_revisions_get(.init(
                    path: .init(projectId: projectID, documentId: documentID),
                    query: .init(limit: 50, before: before)
                )).ok.body.json
            }
            revisions = continuing ? revisions + page.revisions : page.revisions
            nextBefore = page.nextBefore
            message = nil
        } catch {
            guard !Task.isCancelled else { return }
            message = failureMessage(error)
        }
    }
}

private struct RevisionScreen: View {
    let account: AccountSession
    let projectID: String
    let documentID: String
    let revision: Components.Schemas.PersistenceDocumentRevisionSummary
    let isCurrent: Bool
    let allowsRestore: Bool
    let onRestored: () async -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var confirming = false
    @State private var restoring = false
    @State private var message: String?
    @State private var text = ""
    @State private var loaded = false

    var body: some View {
        RemoteContent {
            let body = try await account.read { client in
                try await client.persistence_document_get(.init(
                    path: .init(projectId: projectID, documentId: documentID),
                    query: .init(revision: revision.id)
                )).ok.body.json
            }
            guard let markdown = body.revision?.markdown else { throw ProductAPIError.unexpectedResponse }
            return markdown
        } content: { markdown in
            ManuscriptText(text: markdown).onAppear { text = markdown; loaded = true }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if restoring {
                ProgressView("復元しています").padding().frame(maxWidth: .infinity).background(.bar)
            } else if let message {
                Text(message).font(.callout).padding().frame(maxWidth: .infinity).background(.bar)
            }
        }
        .navigationTitle(revision.createdAt.formatted(date: .abbreviated, time: .shortened))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if allowsRestore, !isCurrent {
                Button("この版を復元") { confirming = true }.disabled(restoring || !loaded)
            }
        }
        .confirmationDialog("この版の本文を復元しますか？", isPresented: $confirming, titleVisibility: .visible) {
            Button("復元する") { Task { await restore() } }
            Button("キャンセル", role: .cancel) { }
        } message: {
            Text("復元は新しい版として追加します。現在の版は履歴に残ります。")
        }
    }

    private func restore() async {
        guard !restoring else { return }
        restoring = true
        defer { restoring = false }
        do {
            let result = try await account.restore(projectID: projectID, documentID: documentID,
                                                   sourceRevisionID: revision.id, sourceText: text)
            switch result {
            case .saved:
                await onRestored()
                dismiss()
            case .conflict, .preconditionFailed:
                message = "別の版が保存されたため、復元しませんでした。履歴を更新してください。"
            case .rejected(let status), .rejectedBeforeWrite(let status, _):
                message = "サーバーが復元を拒否しました（HTTP \(status)）。"
            default:
                message = "復元の結果を確認できません。もう一度実行するか原稿を開くと、同じ操作として照合します。"
            }
        } catch DraftJournalError.unresolvedDraft {
            message = "この原稿には未確定の保存があります。原稿を開いて保存または照合してから復元してください。"
        } catch {
            message = failureMessage(error)
        }
    }
}
