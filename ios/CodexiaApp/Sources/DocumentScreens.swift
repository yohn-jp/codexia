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
            ManuscriptReader(text: document.text)
                .safeAreaInset(edge: .top, spacing: 0) {
                    if document.isOfflineSnapshot {
                        Label("端末に取得済みの版を表示しています", systemImage: "wifi.slash")
                            .font(.footnote)
                            .padding(.vertical, 8)
                            .frame(maxWidth: .infinity)
                            .background(.bar)
                    }
                }
                .navigationTitle(document.title)
        }
        .accessibilityIdentifier("screen.reading")
        .navigationBarTitleDisplayMode(.inline)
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
    @State private var readGeneration = 0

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
                    Button("再試行", systemImage: "arrow.clockwise") {
                        Task { await load(continuing: false) }
                    }
                    .disabled(loading)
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
                        Text(revision.createdAt, format: .dateTime.year().month().day().hour().minute())
                            .font(.headline)
                        if revision.id == revisions.first?.id {
                            Label("現在", systemImage: "checkmark.circle")
                                .font(.subheadline)
                        }
                        Text(revision.preview).font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
                    }
                    .accessibilityElement(children: .combine)
                }
                .accessibilityIdentifier("history.revision.\(revision.id)")
            }
            if nextBefore != nil {
                Button("さらに表示", systemImage: "chevron.down") {
                    Task { await load(continuing: true) }
                }
                .disabled(loading)
            }
            if loading { ProgressView("履歴を読み込んでいます") }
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
        guard !continuing || (!loading && nextBefore != nil) else { return }
        // A first-page refresh, especially after restoring a revision, supersedes an older page.
        readGeneration += 1
        let generation = readGeneration
        let before = continuing ? nextBefore : nil
        loading = true
        defer { if generation == readGeneration { loading = false } }
        do {
            let page = try await account.read { client in
                try await client.persistence_document_revisions_get(.init(
                    path: .init(projectId: projectID, documentId: documentID),
                    query: .init(limit: 50, before: before)
                )).ok.body.json
            }
            guard !Task.isCancelled, generation == readGeneration else { return }
            revisions = continuing ? revisions + page.revisions : page.revisions
            nextBefore = page.nextBefore
            message = nil
        } catch {
            guard !Task.isCancelled, generation == readGeneration else { return }
            message = failureMessage(error)
        }
    }
}

private struct RevisionScreen: View {
    @ObservedObject var account: AccountSession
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
    private var canRestore: Bool {
        allowsRestore && !isCurrent && account.allows("read", projectID: projectID)
            && account.allows("write", projectID: projectID)
    }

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
            ManuscriptReader(text: markdown)
                .safeAreaInset(edge: .bottom, spacing: 0) {
                    VStack(alignment: .leading, spacing: 8) {
                        if isCurrent {
                            Label("現在の版", systemImage: "checkmark.circle").font(.callout)
                        } else {
                            Label("履歴の版", systemImage: "clock.arrow.circlepath").font(.callout)
                        }
                        if restoring {
                            ProgressView("復元しています")
                        } else if let message {
                            Text(message).font(.callout)
                        }
                        if allowsRestore, !isCurrent {
                            if !canRestore {
                                Text("復元権限を確認できません。")
                                    .font(.callout).foregroundStyle(.secondary)
                            }
                            Button("この版を復元") { confirming = true }
                                .buttonStyle(.borderedProminent)
                                .disabled(!canRestore || restoring)
                        }
                    }
                    .padding()
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(.bar)
                }
                .confirmationDialog("この版の本文を復元しますか？", isPresented: $confirming, titleVisibility: .visible) {
                    Button("復元する") { Task { await restore(sourceText: markdown) } }
                    Button("キャンセル", role: .cancel) { }
                } message: {
                    Text("復元は新しい版として追加します。現在の版は履歴に残ります。")
                }
        }
        .navigationTitle(revision.createdAt.formatted(date: .abbreviated, time: .shortened))
        .navigationBarTitleDisplayMode(.inline)
    }

    private func restore(sourceText: String) async {
        guard canRestore, !restoring else { return }
        restoring = true
        defer { restoring = false }
        do {
            let result = try await account.restore(projectID: projectID, documentID: documentID,
                                                   sourceRevisionID: revision.id, sourceText: sourceText)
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
