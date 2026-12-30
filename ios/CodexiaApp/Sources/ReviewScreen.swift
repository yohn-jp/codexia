import CodexiaAPI
import CodexiaTransport
import SwiftUI

private typealias ChangeSet = Components.Schemas.PersistenceChangeSetDesktopBody

private func stateLabel(_ status: ChangeSet.statusPayload) -> String {
    switch status {
    case .proposed: "承認待ち"
    case .approved: "承認済み・未適用"
    case .applied: "適用済み"
    case .rejected: "却下"
    }
}

/// Proposed changes of one work. Approval and application stay two separate author actions.
struct ReviewScreen: View {
    let account: AccountSession
    let projectID: String
    let allowsActions: Bool

    var body: some View {
        RemoteContent {
            try await account.read { client in
                try await client.persistence_review_feed_get(.init(
                    path: .init(projectId: projectID), query: .init(limit: 100)
                )).ok.body.json.items
            }
        } content: { items in
            List {
                let changeSets = items.compactMap { $0.value2?.changeSet }
                ForEach(changeSets, id: \.id) { changeSet in
                    NavigationLink {
                        ChangeSetScreen(account: account, projectID: projectID,
                                        changeSetID: changeSet.id, allowsActions: allowsActions)
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(changeSet.operations.first.map { OperationSummary($0).title } ?? "変更なし")
                            Text("\(stateLabel(changeSet.status))・\(changeSet.operations.count)件")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    .accessibilityIdentifier("review.\(changeSet.id)")
                }
                let proposals = items.compactMap(\.value1)
                if !proposals.isEmpty {
                    Section {
                        ForEach(proposals, id: \.id) { proposal in
                            LabeledContent(proposal.createdAt.formatted(date: .abbreviated, time: .shortened),
                                           value: proposalLabel(proposal.state))
                        }
                    } header: {
                        Text("操作ごとに承認する提案")
                    } footer: {
                        Text("内容の照合が必要な提案は、Webのレビュー画面で承認します。")
                    }
                }
            }
            .overlay {
                if items.isEmpty {
                    ContentUnavailableView("確認待ちの提案はありません", systemImage: "checkmark.bubble")
                }
            }
        }
        .accessibilityIdentifier("screen.review")
        .navigationTitle("提案レビュー")
    }

    private func proposalLabel(_ state: Components.Schemas.DesktopCoreReviewFeedItem.statePayload) -> String {
        switch state {
        case .proposed: "承認待ち"
        case .partially_approved: "一部承認済み"
        case .approved: "承認済み・適用待ち"
        case .applied: "適用済み"
        }
    }
}

/// Text of one operation as the author reviews it before approving.
private struct OperationSummary {
    let title: String
    let fields: [(String, String)]

    init(_ operation: Components.Schemas.PersistenceChangeSetDesktopOperation, parents: [String: String] = [:]) {
        let object = (try? JSONSerialization.jsonObject(with: JSONEncoder().encode(operation))) as? [String: Any]
        let type = object?["type"] as? String ?? ""
        title = Self.titles[type] ?? type
        let command = object?["command"] as? [String: Any] ?? [:]
        let internalKeys: Set = ["projectId", "authorId", "idempotencyKey", "clientId", "actorId", "resultingSha256", "changes"]
        fields = command.filter { !internalKeys.contains($0.key) && !($0.value is NSNull) }
            .sorted { $0.key < $1.key }
            .map { key, value in
                let display = key == "parentId" ? (parents[Self.text(value)] ?? Self.text(value)) : Self.text(value)
                return (key, display)
            }
    }

    static func createdTitles(_ operations: [Components.Schemas.PersistenceChangeSetDesktopOperation]) -> [String: String] {
        operations.reduce(into: [:]) { titles, operation in
            guard let object = (try? JSONSerialization.jsonObject(with: JSONEncoder().encode(operation))) as? [String: Any],
                  object["type"] as? String == "document.create",
                  let command = object["command"] as? [String: Any],
                  let id = command["documentId"] as? String,
                  let title = command["title"] as? String else { return }
            titles[id] = title
        }
    }

    private static func text(_ value: Any) -> String {
        if let text = value as? String { return text }
        if JSONSerialization.isValidJSONObject(value),
           let data = try? JSONSerialization.data(withJSONObject: value, options: [.prettyPrinted, .sortedKeys]) {
            return String(decoding: data, as: UTF8.self)
        }
        return "\(value)"
    }

    private static let titles = [
        "document.create": "原稿の作成", "document.update": "構成の変更", "document.delete": "原稿の削除",
        "document.save": "本文の変更", "document.restore": "版の復元", "module.record.save": "拡張機能の記録",
        "story.artifact.save": "人物・設定の記録", "module.artifact.save": "モジュールの資料", "story.hierarchy.save": "目次の設定", "scratch.file.save": "メモの保存",
        "knowledge.node.save": "知識の登録・更新", "knowledge.alias.save": "別名の登録・更新",
        "knowledge.relation.save": "関係の登録・更新", "knowledge.merge": "知識の統合",
        "evidence.anchor.save": "根拠の位置", "evidence.mention.save": "根拠の言及",
        "evidence.assertion.save": "事実の登録・更新", "evidence.assertion.link": "事実と根拠の対応",
        "evidence.fact-review.save": "事実の確認結果",
    ]
}

private struct TextHunk: Sendable {
    let removed: String
    let inserted: String
}

private struct ChangeSetDetail: Sendable {
    let changeSet: ChangeSet
    /// Replaced passages per operation index, read from the proposal's base revision.
    let hunks: [Int: [TextHunk]]
}

private struct ChangeSetScreen: View {
    private enum Action: String {
        case approve = "承認", reject = "却下", apply = "適用"

        var confirmation: String { "\(rawValue)する" }
    }

    let account: AccountSession
    let projectID: String
    let changeSetID: String
    let allowsActions: Bool

    @State private var generation = 0
    @State private var pending: Action?
    @State private var working = false
    @State private var message: String?

    var body: some View {
        RemoteContent {
            try await load()
        } content: { detail in
            let titles = OperationSummary.createdTitles(detail.changeSet.operations)
            List {
                Section {
                    LabeledContent("状態", value: stateLabel(detail.changeSet.status))
                    LabeledContent("提案元", value: detail.changeSet.provenance.source)
                    if let actorID = detail.changeSet.provenance.actorId {
                        LabeledContent("提案主体", value: actorID)
                    }
                }
                ForEach(Array(detail.changeSet.operations.enumerated()), id: \.offset) { index, operation in
                    let summary = OperationSummary(operation, parents: titles)
                    Section(summary.title) {
                        ForEach(Array((detail.hunks[index] ?? []).enumerated()), id: \.offset) { _, hunk in
                            VStack(alignment: .leading, spacing: 8) {
                                if !hunk.removed.isEmpty {
                                    Label(hunk.removed, systemImage: "minus.circle").foregroundStyle(.red)
                                }
                                if !hunk.inserted.isEmpty {
                                    Label(hunk.inserted, systemImage: "plus.circle").foregroundStyle(.green)
                                }
                            }
                            .textSelection(.enabled)
                        }
                        ForEach(summary.fields, id: \.0) { field in
                            VStack(alignment: .leading) {
                                Text(field.0).font(.caption).foregroundStyle(.secondary)
                                Text(field.1).textSelection(.enabled)
                            }
                        }
                    }
                }
                if allowsActions { actions(detail.changeSet) }
            }
            .confirmationDialog("この提案を\(pending?.rawValue ?? "")しますか？", isPresented: Binding(
                get: { pending != nil }, set: { if !$0 { pending = nil } }
            ), titleVisibility: .visible, presenting: pending) { action in
                Button(action.confirmation, role: action == .reject ? .destructive : nil) {
                    Task { await perform(action, version: detail.changeSet.version) }
                }
                Button("キャンセル", role: .cancel) { }
            }
        }
        // A new identity reads the server state again after an action.
        .id(generation)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let message {
                Text(message).font(.callout).padding().frame(maxWidth: .infinity).background(.bar)
                    .accessibilityIdentifier("review.message")
            }
        }
        .navigationTitle("提案の内容")
        .navigationBarTitleDisplayMode(.inline)
    }

    @ViewBuilder private func actions(_ changeSet: ChangeSet) -> some View {
        switch changeSet.status {
        case .proposed:
            Section {
                Button("承認") { pending = .approve }.accessibilityIdentifier("review.approve")
                Button("却下", role: .destructive) { pending = .reject }
            } footer: {
                Text("承認しても原稿は変わりません。適用は別の操作です。")
            }
            .disabled(working)
        case .approved:
            Section {
                Button("適用") { pending = .apply }.accessibilityIdentifier("review.apply")
            }
            .disabled(working)
        case .applied, .rejected:
            EmptyView()
        }
    }

    private func load() async throws -> ChangeSetDetail {
        try await account.read { client in
            let changeSet = try await client.persistence_changeset_get(.init(
                path: .init(projectId: projectID, changeSetId: changeSetID)
            )).ok.body.json.changeSet
            var hunks: [Int: [TextHunk]] = [:]
            for (index, operation) in changeSet.operations.enumerated() {
                guard let command = operation.value4?.command else { continue }
                let base = try await client.persistence_document_get(.init(
                    path: .init(projectId: projectID, documentId: command.documentId),
                    query: .init(revision: command.baseRevisionId)
                )).ok.body.json.revision?.markdown ?? ""
                let units = Array(base.utf16)
                hunks[index] = command.changes.map { change in
                    let from = max(0, min(Int(change.fromUtf16), units.count))
                    let to = max(from, min(Int(change.toUtf16), units.count))
                    return TextHunk(removed: String(decoding: units[from..<to], as: UTF16.self),
                                    inserted: change.insert)
                }
            }
            return ChangeSetDetail(changeSet: changeSet, hunks: hunks)
        }
    }

    private func perform(_ action: Action, version: Int32) async {
        guard !working else { return }
        working = true
        defer { working = false }
        let body = Components.Schemas.ChangeSetActionRequest(expectedVersion: version)
        do {
            try await account.read { client in
                switch action {
                case .approve:
                    _ = try await client.persistence_changeset_approve_post(.init(
                        path: .init(projectId: projectID, changeSetId: changeSetID), body: .json(body))).ok
                case .reject:
                    _ = try await client.persistence_changeset_reject_post(.init(
                        path: .init(projectId: projectID, changeSetId: changeSetID), body: .json(body))).ok
                case .apply:
                    _ = try await client.persistence_changeset_apply_post(.init(
                        path: .init(projectId: projectID, changeSetId: changeSetID), body: .json(body))).ok
                }
            }
            message = "\(action.rawValue)しました。"
        } catch {
            message = error is APIFailure
                ? failureMessage(error)
                : "\(action.rawValue)の結果を確認できません。表示された状態を確認してください。"
        }
        // The server state is the only evidence of what happened.
        generation += 1
    }
}
