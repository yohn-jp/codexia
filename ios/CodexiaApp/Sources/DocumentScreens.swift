import CodexiaAPI
import CodexiaTransport
import SwiftUI

/// The committed manuscript of one scene. Reading never changes the source text.
struct ReadingScreen: View {
    let account: AccountSession
    let projectID: String
    let documentID: String

    var body: some View {
        RemoteContent {
            await account.waitForSave(projectID: projectID, documentID: documentID)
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
        } catch is CancellationError {
            return
        } catch {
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
    /// Kept until a definite answer, so that a retry after a lost response replays the same operation.
    @State private var attempt: (key: String, base: String)?

    var body: some View {
        RemoteContent {
            let body = try await account.read { client in
                try await client.persistence_document_get(.init(
                    path: .init(projectId: projectID, documentId: documentID),
                    query: .init(revision: revision.id)
                )).ok.body.json
            }
            return body.revision?.markdown ?? ""
        } content: { text in
            ManuscriptText(text: text)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let message {
                Text(message).font(.callout).padding().frame(maxWidth: .infinity).background(.bar)
            }
        }
        .navigationTitle(revision.createdAt.formatted(date: .abbreviated, time: .shortened))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if allowsRestore, !isCurrent {
                Button("この版を復元") { confirming = true }.disabled(restoring)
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
            if attempt == nil {
                let head = try await account.loadDocument(projectID: projectID, documentID: documentID)
                attempt = (UUID().uuidString, head.revisionID)
            }
            guard let attempt else { return }
            _ = try await account.read { client in
                try await client.persistence_document_restore_post(.init(
                    path: .init(projectId: projectID, documentId: documentID),
                    headers: .init(Idempotency_hyphen_Key: attempt.key),
                    body: .json(.init(baseRevisionId: attempt.base, sourceRevisionId: revision.id))
                )).ok.body.json
            }
            self.attempt = nil
            await onRestored()
            dismiss()
        } catch {
            if let failure = error as? APIFailure, (400..<500).contains(failure.status) {
                attempt = nil
                message = failureMessage(error)
            } else {
                message = "復元の結果を確認できません。もう一度実行すると同じ操作として照合します。"
            }
        }
    }
}
