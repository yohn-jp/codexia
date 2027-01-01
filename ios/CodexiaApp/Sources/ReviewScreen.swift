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

/// The current and historical review records share the server's ordered cursor.
struct ReviewScreen: View {
    @ObservedObject var account: AccountSession
    let projectID: String
    let allowsActions: Bool

    @State private var items: [Components.Schemas.DesktopReviewFeedItem] = []
    @State private var nextCursor: String?
    @State private var loaded = false
    @State private var loading = false
    @State private var failure: String?
    @State private var readGeneration = 0

    private var canRead: Bool { account.allows("read", projectID: projectID) }

    var body: some View {
        List {
            if !canRead {
                ContentUnavailableView("作品の閲覧権限を確認できません。", systemImage: "lock")
            } else {
                if let failure {
                    Text(failure).foregroundStyle(.secondary)
                    if nextCursor == nil {
                        Button("再試行") { Task { await load(continuing: false) } }.disabled(loading)
                    }
                }
                if loaded && items.isEmpty && nextCursor == nil && failure == nil {
                    ContentUnavailableView("提案の記録はありません", systemImage: "checkmark.bubble")
                }
                // Keep native changes and old records in the exact server order.
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    if let changeSet = item.value2?.changeSet {
                        NavigationLink {
                            ChangeSetScreen(account: account, projectID: projectID,
                                            changeSetID: changeSet.id, allowsActions: allowsActions)
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(changeSet.operations.first.map { OperationSummary($0).title } ?? "変更なし")
                                    .font(.headline)
                                Text(stateLabel(changeSet.status))
                                    .font(.subheadline)
                                Text("\(changeSet.operations.count)件の変更")
                                    .font(.subheadline).foregroundStyle(.secondary)
                            }
                            .accessibilityElement(children: .combine)
                        }
                        .accessibilityIdentifier("review.\(changeSet.id)")
                    } else if let proposal = item.value1 {
                        LegacyReview(proposal: proposal)
                    }
                }
                if nextCursor != nil {
                    Button("さらに読み込む", systemImage: "chevron.down") { Task { await load(continuing: true) } }.disabled(loading)
                        .accessibilityIdentifier("review.loadMore")
                }
                if loading { ProgressView("提案を読み込んでいます") }
            }
        }
        .accessibilityIdentifier("screen.review")
        .navigationTitle("提案レビュー")
        .task(id: canRead) {
            readGeneration += 1
            items = []
            nextCursor = nil
            loaded = false
            failure = nil
            loading = false
            if canRead { await load(continuing: false) }
        }
        .refreshable { await load(continuing: false) }
    }

    private func load(continuing: Bool) async {
        guard canRead, !continuing || (!loading && nextCursor != nil) else { return }
        readGeneration += 1
        let generation = readGeneration
        let cursor = continuing ? nextCursor : nil
        loading = true
        defer { if generation == readGeneration { loading = false } }
        do {
            let page = try await account.read { client in
                try await client.persistence_review_feed_get(.init(
                    path: .init(projectId: projectID), query: .init(limit: 100, cursor: cursor)
                )).ok.body.json
            }
            guard !Task.isCancelled, generation == readGeneration, canRead else { return }
            var seen = Set((continuing ? items : []).compactMap(reviewIdentity))
            // The feed may change between pages. Distinguish record kinds even when old and new IDs coincide.
            items = (continuing ? items : []) + page.items.filter { item in
                guard let id = reviewIdentity(item) else { return true }
                return seen.insert(id).inserted
            }
            nextCursor = page.nextCursor
            loaded = true
            failure = nil
        } catch {
            guard !Task.isCancelled, generation == readGeneration, canRead else { return }
            failure = failureMessage(error)
        }
    }

    private func reviewIdentity(_ item: Components.Schemas.DesktopReviewFeedItem) -> String? {
        if let record = item.value1 { return "core-proposal:" + record.id }
        if let record = item.value2 { return "native-change-set:" + record.id }
        return nil
    }
}

/// A retired proposal record is history, never a second writable proposal engine.
private struct LegacyReview: View {
    let proposal: Components.Schemas.DesktopCoreReviewFeedItem

    private var status: Components.Schemas.CoreProposalStatusBody { proposal.status }

    var body: some View {
        DisclosureGroup {
            Text("以前の方式の提案記録です。閲覧のみ可能です。")
            LabeledContent("状態", value: proposalLabel)
            LabeledContent("提案元", value: status.proposal.source.rawValue)
            if let actor = status.createdBy {
                LabeledContent("提案主体", value: actor.subject)
                if let clientID = actor.clientId { LabeledContent("クライアント", value: clientID) }
            }
            if status.payloadComplete == false {
                Text("元の提案内容は完全には保存されていません。").foregroundStyle(.secondary)
            }
            if proposal.state != .applied {
                Text("保存されている未適用の変更を確認できます。必要な変更は通常の編集か、新しい識別子の提案で出し直して改めて承認してください。")
                    .foregroundStyle(.secondary)
                ForEach(Array(unappliedOperations.enumerated()), id: \.offset) { _, operation in
                    Text(operation).textSelection(.enabled)
                }
            }
            DisclosureGroup("保存済みの承認状態と適用receipt") {
                LabeledContent("承認済み操作", value: status.approvedOperationIds.joined(separator: ", "))
                LabeledContent("適用済み操作", value: status.appliedOperationIds.joined(separator: ", "))
                if let data = try? JSONEncoder().encode(proposal.receipts),
                   let object = try? JSONSerialization.jsonObject(with: data),
                   let pretty = try? JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys]) {
                    Text(String(decoding: pretty, as: UTF8.self)).textSelection(.enabled)
                }
            }
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                Text("過去の提案記録")
                Text("\(proposal.createdAt.formatted(date: .abbreviated, time: .shortened))・\(proposalLabel)")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
        .accessibilityIdentifier("review.legacy.\(proposal.id)")
    }

    private var proposalLabel: String {
        switch proposal.state {
        case .proposed: "未適用"
        case .partially_approved: "一部承認・未適用"
        case .approved: "承認済み・未適用"
        case .applied: "適用済み"
        }
    }

    private var unappliedOperations: [String] {
        let applied = Set(status.appliedOperationIds)
        return status.proposal.operations.compactMap { operation in
            guard let data = try? JSONEncoder().encode(operation),
                  let value = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                return "保存されている変更内容を読み取れません。"
            }
            if let id = value["id"] as? String, applied.contains(id) { return nil }
            let message = value["message"] as? String ?? "変更内容"
            let writes = (value["writes"] as? [[String: Any]] ?? []).map { write in
                let path = write["path"] as? String ?? "対象不明"
                let content = write["content"] is NSNull ? "（削除）"
                    : write["encoding"] as? String == "base64" ? "（バイナリ内容）"
                    : write["content"] as? String ?? "（内容不明）"
                return "--- \(path)\n\(content)"
            }
            return ([message] + writes).joined(separator: "\n")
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

    @ObservedObject var account: AccountSession
    let projectID: String
    let changeSetID: String
    let allowsActions: Bool

    @State private var generation = 0
    @State private var pending: Action?
    @State private var working = false
    @State private var message: String?

    private var canRead: Bool { account.allows("read", projectID: projectID) }
    private var canApprove: Bool { allowsActions && account.allows("approve", projectID: projectID) }

    var body: some View {
        Group {
            if canRead {
                detailContent
            } else {
                ContentUnavailableView("作品の閲覧権限を確認できません。", systemImage: "lock")
            }
        }
        .navigationTitle("提案の内容")
        .navigationBarTitleDisplayMode(.inline)
    }

    private var detailContent: some View {
        RemoteContent {
            try await load()
        } content: { detail in
            let titles = OperationSummary.createdTitles(detail.changeSet.operations)
            List {
                Section {
                    Text(stateLabel(detail.changeSet.status)).font(.title2.weight(.semibold))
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
                                    Text("削除").font(.subheadline).foregroundStyle(.secondary)
                                    Text(hunk.removed).strikethrough().foregroundStyle(.primary)
                                }
                                if !hunk.inserted.isEmpty {
                                    Text("追加").font(.subheadline).foregroundStyle(.secondary)
                                    Text(hunk.inserted).foregroundStyle(.primary)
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
                if working { ProgressView("処理しています") }
                if canApprove { actions(detail.changeSet) }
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
                HStack(alignment: .top, spacing: 8) {
                    Text(message).font(.callout)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("review.message")
                    Button {
                        self.message = nil
                    } label: {
                        Label("結果を閉じる", systemImage: "xmark")
                            .labelStyle(.iconOnly)
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                }
                .padding()
                .background(.bar)
            }
        }
    }

    @ViewBuilder private func actions(_ changeSet: ChangeSet) -> some View {
        switch changeSet.status {
        case .proposed:
            Section {
                Button("承認") { pending = .approve }
                    .buttonStyle(.borderedProminent)
                    .accessibilityIdentifier("review.approve")
                Button("却下", role: .destructive) { pending = .reject }
            } footer: {
                Text("承認しても原稿は変わりません。適用は別の操作です。")
            }
            .disabled(working)
        case .approved:
            Section {
                Button("適用") { pending = .apply }
                    .buttonStyle(.borderedProminent)
                    .accessibilityIdentifier("review.apply")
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
        guard canRead, canApprove, !working else { return }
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
