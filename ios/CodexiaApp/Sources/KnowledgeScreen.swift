import CodexiaAPI
import CodexiaTransport
import SwiftUI

private typealias Node = Components.Schemas.KnowledgeNodeBody

private func statusLabel(_ status: Node.statusPayload?) -> String {
    switch status {
    case .proposed: "候補"
    case .confirmed: "作者確定"
    case .retired: "退役"
    case nil: "状態なし"
    }
}

/// Same wording as the Web inspector. The type is a free string, so an unlisted one stays visible.
private func typeLabel(_ type: String?) -> String {
    let labels = [
        "person": "人物", "character": "人物", "place": "場所", "event": "出来事",
        "setting": "設定", "term": "用語", "object": "物・道具",
    ]
    return type.map { labels[$0] ?? $0 } ?? "種類なし"
}

struct KnowledgeScreen: View {
    @Environment(\.scenePhase) private var scenePhase
    @ObservedObject var account: AccountSession
    let projectID: String

    @State private var nodes: [Node] = []
    @State private var nextCursor: String?
    @State private var query = ""
    @State private var message: String?
    @State private var loading = true
    @State private var readGeneration = 0
    @State private var projectVersion: Int64?
    @State private var expectedProjectVersion: Int64?

    init(account: AccountSession, projectID: String, initialQuery: String = "",
         expectedProjectVersion: Int64? = nil) {
        self.account = account
        self.projectID = projectID
        _expectedProjectVersion = State(initialValue: expectedProjectVersion)
        _query = State(initialValue: initialQuery)
        _projectVersion = State(initialValue: expectedProjectVersion)
    }

    var body: some View {
        List {
            if let message {
                Text(message).foregroundStyle(.secondary)
            }
            ForEach(Array(nodes.enumerated()), id: \.offset) { _, node in
                if let id = node.id {
                    NavigationLink {
                        NodeScreen(account: account, projectID: projectID, nodeID: id, projectVersion: projectVersion)
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(node.name ?? "名称なし")
                            Text("\(typeLabel(node._type))・\(statusLabel(node.status))")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    .accessibilityIdentifier("knowledge.\(id)")
                }
            }
            if nextCursor != nil {
                Button("さらに表示") { Task { await load(continuing: true) } }.disabled(loading)
            }
            if loading { ProgressView() }
        }
        .accessibilityIdentifier("screen.knowledge")
        .navigationTitle("知識")
        .searchable(text: $query, prompt: "名前で検索")
        .task(id: query) {
            // Withdraw the previous query and its cursor before the debounce, including an active load-more task.
            readGeneration += 1
            let generation = readGeneration
            nodes = []
            nextCursor = nil
            projectVersion = expectedProjectVersion
            message = nil
            loading = true
            try? await Task.sleep(for: .milliseconds(query.isEmpty ? 0 : 300))
            guard !Task.isCancelled, generation == readGeneration else { return }
            await load(continuing: false)
        }
        .refreshable { await load(continuing: false) }
        .onChange(of: account.allows("read", projectID: projectID)) { _, allowed in
            readGeneration += 1
            nodes = []
            nextCursor = nil
            loading = false
            if allowed { Task { await load(continuing: false) } }
        }
        .onChange(of: account.projectEventGeneration) { _, _ in
            expectedProjectVersion = nil
            projectVersion = nil
            Task { await load(continuing: false) }
        }
        .onChange(of: scenePhase) { _, phase in
            guard phase == .active else { return }
            expectedProjectVersion = nil
            projectVersion = nil
            Task { await load(continuing: false) }
        }
    }

    private func load(continuing: Bool) async {
        guard account.allows("read", projectID: projectID),
              !continuing || (!loading && nextCursor != nil) else { return }
        readGeneration += 1
        let generation = readGeneration
        let requestedQuery = query
        loading = true
        defer {
            if generation == readGeneration { loading = false }
        }
        let cursor = continuing ? nextCursor : nil
        let text = requestedQuery.isEmpty ? nil : requestedQuery
        do {
            let page = try await account.loadKnowledge(projectID: projectID, query: text, cursor: cursor,
                projectVersion: projectVersion ?? expectedProjectVersion)
            guard !Task.isCancelled, generation == readGeneration, requestedQuery == query,
                  account.allows("read", projectID: projectID) else { return }
            nodes = continuing ? nodes + page.nodes : page.nodes
            nextCursor = page.nextCursor
            projectVersion = page.projectVersion > 0 ? page.projectVersion : nil
            if page.isOfflineSnapshot && !page.knowledgeAvailable {
                message = "知識は端末に取得されていません。"
            } else if page.isOfflineSnapshot && nodes.isEmpty {
                message = "取得済みの知識に一致する内容はありません。未取得の知識は表示されません。"
            } else if page.isOfflineSnapshot {
                message = "オフラインです。端末に取得済みの知識を表示しています。"
            } else {
                message = nodes.isEmpty ? (text == nil ? "登録された知識はありません。" : "一致する知識はありません。") : nil
            }
        } catch {
            guard !Task.isCancelled, generation == readGeneration, requestedQuery == query,
                  account.allows("read", projectID: projectID) else { return }
            message = failureMessage(error)
        }
    }
}

private struct NodeDetail: Sendable {
    let body: Components.Schemas.PersistenceNodeBody
    let evidence: [Components.Schemas.EvidenceAnchorDetailBody]
}

private struct NodeScreen: View {
    let account: AccountSession
    let projectID: String
    let nodeID: String
    let projectVersion: Int64?

    var body: some View {
        RemoteContent {
            try await account.read { client in
                let body = try await client.persistence_node_get(.init(
                    path: .init(projectId: projectID, nodeId: nodeID),
                    query: .init(projectVersion: projectVersion.flatMap(Int32.init(exactly:)))
                )).ok.body.json
                let evidence = try await client.persistence_node_evidence_get(.init(
                    path: .init(projectId: projectID, nodeId: nodeID),
                    query: .init(projectVersion: projectVersion.flatMap(Int32.init(exactly:)))
                )).ok.body.json
                return NodeDetail(body: body, evidence: evidence.evidence ?? [])
            }
        } content: { detail in
            List {
                if let node = detail.body.node {
                    Section {
                        LabeledContent("種類", value: typeLabel(node._type))
                        LabeledContent("状態", value: statusLabel(node.status))
                    }
                }
                if let aliases = detail.body.aliases, !aliases.isEmpty {
                    Section("別名") {
                        ForEach(Array(aliases.enumerated()), id: \.offset) { _, alias in
                            Text(alias.surface ?? "")
                        }
                    }
                }
                if let relations = detail.body.relations, !relations.isEmpty {
                    Section("関係") {
                        ForEach(Array(relations.enumerated()), id: \.offset) { _, relation in
                            let other = relation.sourceId == nodeID ? relation.targetId : relation.sourceId
                            if let other {
                                NavigationLink(relation._type ?? "関係") {
                                    NodeScreen(account: account, projectID: projectID, nodeID: other,
                                        projectVersion: projectVersion)
                                }
                            }
                        }
                    }
                }
                if !detail.evidence.isEmpty {
                    Section("本文の根拠") {
                        ForEach(Array(detail.evidence.enumerated()), id: \.offset) { _, item in
                            Text(item.quote ?? "引用を取得できません").textSelection(.enabled)
                        }
                    }
                }
            }
            .navigationTitle(detail.body.node?.name ?? "知識")
        }
        .navigationBarTitleDisplayMode(.inline)
    }
}
