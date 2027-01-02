import CodexiaAPI
import CodexiaAppCore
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
                        NavigationLink("現在の版と比較") {
                            RevisionComparisonScreen(account: account, projectID: projectID,
                                                     documentID: documentID, summary: revision)
                        }
                        .buttonStyle(.bordered)
                        .disabled(restoring)
                        .accessibilityIdentifier("revision.compare")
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

private struct RevisionComparisonScreen: View {
    @ObservedObject var account: AccountSession
    let projectID: String
    let documentID: String
    let summary: Components.Schemas.PersistenceDocumentRevisionSummary

    @State private var load = RevisionComparisonLoad()
    @State private var builder = RevisionComparisonBuilder()
    /// A retry restarts the screen's task, which cancels the read it replaces.
    @State private var attempt = 0

    var body: some View {
        // One stable container: a modifier on the branches would restart the read at every phase change.
        ZStack {
            if case .failed(let failure) = load.phase {
                unavailable(failure)
            } else if !account.allows("read", projectID: projectID) {
                // A revoked permission withdraws text that is already on screen.
                unavailable(.permissionDenied)
            } else if case .loaded(let comparison) = load.phase {
                comparisonList(comparison)
            } else {
                ProgressView("2つの版を読み込んでいます")
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityIdentifier("screen.comparison")
        .navigationTitle("版の比較")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: attempt) { await reload() }
    }

    private func comparisonList(_ comparison: RevisionComparison) -> some View {
        List {
            Section {
                LabeledContent("作品", value: account.projects.first { $0.id == projectID }?.title ?? "作品名未取得")
                LabeledContent("原稿", value: comparison.title)
                versionRow("履歴の版", comparison.selected)
                versionRow("現在の版", comparison.current)
            } footer: {
                Text("サーバーの版どうしの比較です。端末の未保存の入力は含みません。本文は変更されません。")
            }
            Section("本文") {
                if comparison.isSameRevision {
                    Label("選んだ版は現在の版と同じです", systemImage: "equal.circle")
                } else if comparison.hasSameText {
                    Label("別の版ですが、本文は同じです", systemImage: "equal.circle")
                }
                if comparison.lines == nil {
                    Label("変更が多いため、行ごとの差分は表示しません。各版の本文は履歴と読書画面で確認してください。",
                          systemImage: "doc.badge.ellipsis")
                }
                ForEach(comparison.lines ?? []) { line in
                    VStack(alignment: .leading, spacing: 4) {
                        switch line.change {
                        case .unchanged: EmptyView()
                        case .onlyInSelected:
                            Label("履歴の版のみ", systemImage: "minus.circle")
                                .font(.footnote.weight(.semibold))
                        case .onlyInCurrent:
                            Label("現在の版のみ", systemImage: "plus.circle")
                                .font(.footnote.weight(.semibold))
                        }
                        Text(line.text.isEmpty ? "（空行）" : line.text)
                            .foregroundStyle(line.change == .unchanged ? .secondary : .primary)
                    }
                    .accessibilityElement(children: .combine)
                }
            }
        }
        .refreshable { await reload() }
    }

    private func versionRow(_ label: String, _ version: RevisionComparison.Version) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label).font(.headline)
            Text(version.createdAt, format: .dateTime.year().month().day().hour().minute())
            Text("作者: \(version.authorID)\n版ID: \(version.id)")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .textSelection(.enabled)
        }
        .accessibilityElement(children: .combine)
    }

    private func unavailable(_ failure: RevisionComparisonFailure) -> some View {
        let (title, detail, retries) = switch failure {
        case .signInRequired: ("再認証が必要です", "サインインし直してから比較してください。", false)
        case .permissionDenied: ("閲覧権限を確認できません", "この作品を読む権限がある場合は、再試行してください。", true)
        case .notFetched: ("版を取得できません", "版が見つからないか、接続できません。接続と履歴を確認してください。", true)
        case .mismatch: ("比較できません", "応答が選んだ原稿の版と一致しません。", true)
        case .failed(let status):
            ("読み込みに失敗しました",
             status.map { "サーバーが要求を処理できませんでした（HTTP \($0)）。" } ?? "サーバーの応答を確認できません。", true)
        }
        return ContentUnavailableView {
            Label(title, systemImage: "exclamationmark.triangle")
        } description: {
            Text(detail)
        } actions: {
            if retries {
                Button("再試行") {
                    Task {
                        // A refused read also dropped the account's permissions; only this reads them again.
                        if failure == .permissionDenied { await account.loadProjects() }
                        attempt += 1
                    }
                }
            }
        }
    }

    private func reload() async {
        let ticket = load.begin()
        do {
            // A save in flight from this device settles first, so that "current" includes it.
            try await account.waitForSave(projectID: projectID, documentID: documentID)
            // Server reads only: a cached snapshot is never presented as the current version.
            let path = Operations.persistence_document_get.Input.Path(projectId: projectID, documentId: documentID)
            let current = try await account.read { client in
                try await client.persistence_document_get(.init(path: path)).ok.body.json
            }
            let selected = try await account.read { client in
                try await client.persistence_document_get(.init(
                    path: path, query: .init(revision: summary.id))).ok.body.json
            }
            // The line difference of a long manuscript takes seconds: it runs off the main actor, and not
            // at all once this read is cancelled.
            let comparison = try await builder.build(current: current, selected: selected, summary: summary,
                                                     projectID: projectID, documentID: documentID)
            guard !Task.isCancelled else { return }
            load.finish(ticket, .success(comparison))
        } catch {
            // A cancelled read can also end as a network error.
            guard !Task.isCancelled else { return }
            load.finish(ticket, .failure(RevisionComparisonFailure(error)))
        }
    }
}
