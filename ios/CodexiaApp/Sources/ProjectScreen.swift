import CodexiaAPI
import CodexiaEditor
import CodexiaTransport
import SwiftUI

struct ProjectScreen: View {
    @Environment(\.scenePhase) private var scenePhase
    let projectID: String
    @ObservedObject var account: AccountSession
    @StateObject private var model: ProjectContentsModel
    @State private var selectedEditorRoute: LoadedEditorRoute?
    @State private var reading: ProjectScene?
    @State private var history: ProjectScene?
    @State private var dictionaryResult: ProjectSearchItem?
    @State private var query = ""
    @State private var results: [ProjectSearchItem] = []
    @State private var searchMessage: String?
    @State private var section: ProjectSection?
    @State private var isPreparingEditorLeave = false
    @State private var showingInbox = false

    private var title: String {
        account.projects.first(where: { $0.id == projectID })?.title ?? "作品"
    }

    private var searchRequest: ProjectReadRequest {
        ProjectReadRequest(query: query, projectVersion: model.projectVersion,
            eventGeneration: account.projectEventGeneration, allowed: account.allows("read", projectID: projectID))
    }

    init(projectID: String, account: AccountSession) {
        self.projectID = projectID
        self.account = account
        _model = StateObject(wrappedValue: ProjectContentsModel(projectID: projectID, account: account))
    }

    var body: some View {
        List {
            if query.isEmpty {
                outline
            } else {
                searchResults
            }
        }
        .accessibilityIdentifier("screen.project")
        .listStyle(.plain)
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $query, prompt: "本文と構成を検索")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("受信箱", systemImage: "tray") { showingInbox = true }
                    .accessibilityIdentifier("inbox.entry")
            }
        }
        .jobInboxSheet(isPresented: $showingInbox, account: account)
        .task {
            await model.load()
#if DEBUG
            openInitialScreen()
#endif
        }
        .task(id: searchRequest) { await search(searchRequest) }
        .onChange(of: account.allows("read", projectID: projectID)) { _, allowed in
            results = []
            dictionaryResult = nil
            if allowed {
                Task { await model.load() }
            } else {
                model.invalidateContents()
                searchMessage = nil
            }
        }
        .onChange(of: account.projectEventGeneration) { _, _ in
            results = []
            dictionaryResult = nil
            Task { await model.load() }
        }
        .onChange(of: scenePhase) { _, phase in
            guard phase == .active else { return }
            Task { await model.load() }
        }
        .refreshable { await model.load() }
        .navigationDestination(item: $section) { section in
            switch section {
            case .knowledge(let query, let version):
                KnowledgeScreen(account: account, projectID: projectID, initialQuery: query,
                    expectedProjectVersion: version)
            case .review: ReviewScreen(account: account, projectID: projectID,
                                       allowsActions: account.allows("approve", projectID: projectID))
            }
        }
        .navigationDestination(item: $dictionaryResult) { result in
            ReadingDictionarySearchScreen(account: account, projectID: projectID, query: query,
                projectVersion: result.serverProjectVersion)
        }
        .navigationDestination(item: $reading) { scene in
            ReadingScreen(account: account, projectID: projectID, documentID: scene.id)
        }
        .navigationDestination(item: $history) { scene in
            HistoryScreen(account: account, projectID: projectID, documentID: scene.id,
                          allowsRestore: account.allows("write", projectID: projectID))
        }
        .navigationDestination(isPresented: Binding(
            get: { selectedEditorRoute != nil },
            set: { if !$0 { requestEditorLeave() } }
        )) {
            if let route = selectedEditorRoute {
                if let editor = model.makeEditor(route: route) {
                    ProductEditorScreen(
                        model: editor,
                        onLeave: closeEditor
                    )
                    // The navigation bar has no room beside the editor's actions, so the place gets its own line.
                    .safeAreaInset(edge: .top, spacing: 0) {
                        if let location = model.editorLocation {
                            Text(location)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                                .truncationMode(.head)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal)
                                .padding(.vertical, 4)
                                .background(.bar)
                                .accessibilityIdentifier("editor.location")
                        }
                    }
                } else {
                    ProgressView("下書きを復元しています")
                }
            }
        }
    }

    @ViewBuilder private var outline: some View {
        workHeader
        failureSection
        if model.isLoading, model.chapters.isEmpty {
            ProgressView("構成を読み込んでいます")
                .frame(maxWidth: .infinity)
        } else if !model.loadFailed, model.chapters.isEmpty {
            ContentUnavailableView {
                Label("構成は空です", systemImage: "text.book.closed")
            } description: {
                Text(model.message ?? "この作品に表示できる原稿はありません。")
            }
            .listRowSeparator(.hidden)
        }
        ForEach(model.chapters) { chapter in
            Section {
                ForEach(Array(chapter.scenes.enumerated()), id: \.element.id) { index, scene in
                    sceneRow(scene, number: index + 1)
                }
            } header: {
                VStack(alignment: .leading, spacing: 2) {
                    if let volume = chapter.volumeTitle {
                        Text(volume).font(.footnote).foregroundStyle(Color.secondary)
                    }
                    Text(chapter.title).font(.headline).foregroundStyle(Color.primary)
                }
                .textCase(nil)
            }
        }
    }

    /// The whole title of the work, with reference and review kept apart from the manuscripts.
    private var workHeader: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(title)
                .font(.system(.title2, design: .serif, weight: .semibold))
                .accessibilityAddTraits(.isHeader)
            if !account.allows("write", projectID: projectID) {
                Label("閲覧のみできます", systemImage: "eye")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { referenceActions }
                VStack(alignment: .leading, spacing: 8) { referenceActions }
            }
            .buttonStyle(.bordered)
        }
        .padding(.vertical, 8)
        .listRowSeparator(.hidden)
    }

    @ViewBuilder private var referenceActions: some View {
        Button("知識", systemImage: "person.2.crop.square.stack") {
            section = .knowledge(query: "", version: model.projectVersion)
        }
        .accessibilityIdentifier("project.knowledge")
        Button("提案レビュー", systemImage: "checkmark.bubble") { section = .review }
            .accessibilityIdentifier("project.review")
    }

    private func sceneRow(_ scene: ProjectScene, number: Int) -> some View {
        HStack(spacing: 8) {
            Button { open(scene) } label: {
                HStack(alignment: .firstTextBaseline, spacing: 12) {
                    Text(number, format: .number)
                        .font(.footnote.monospacedDigit())
                        .foregroundStyle(.secondary)
                        .frame(minWidth: 20, alignment: .trailing)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(scene.title)
                            .multilineTextAlignment(.leading)
                        if model.currentSceneID == scene.id {
                            // One Text, not a Label: a Label would pull the row separator in to its title.
                            Text("\(Image(systemName: "bookmark.fill")) 直前に開いた原稿")
                                .font(.footnote)
                                .foregroundStyle(.tint)
                        }
                    }
                    Spacer(minLength: 12)
                    if model.openingSceneID == scene.id {
                        ProgressView().controlSize(.small)
                    }
                }
                .padding(.vertical, 8)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("scene.\(scene.id)")
            .disabled(model.openingSceneID != nil || isPreparingEditorLeave)
            Menu {
                sceneActions(scene)
            } label: {
                Image(systemName: "ellipsis.circle")
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .accessibilityLabel("\(scene.title)の操作")
            .accessibilityIdentifier("scene.actions.\(scene.id)")
        }
        .contextMenu {
            if account.allows("write", projectID: projectID) {
                Button("執筆", systemImage: "square.and.pencil") { open(scene) }
            }
            sceneActions(scene)
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            sceneActions(scene)
        }
    }

    /// Reading or history must not cover a manuscript that is still opening for writing.
    @ViewBuilder private func sceneActions(_ scene: ProjectScene) -> some View {
        Group {
            Button("読む", systemImage: "book") {
                if model.openingSceneID == nil { read(scene) }
            }
            .tint(.indigo)
            Button("履歴", systemImage: "clock.arrow.circlepath") {
                if model.openingSceneID == nil { history = scene }
            }
        }
        .disabled(model.openingSceneID != nil)
    }

    @ViewBuilder private var failureSection: some View {
        if model.loadFailed, let message = model.message {
            Section {
                if model.chapters.isEmpty {
                    ContentUnavailableView {
                        Label(model.accessDenied ? "構成を表示できません" : "構成を読み込めません",
                              systemImage: model.accessDenied ? "lock" : "exclamationmark.triangle")
                    } description: {
                        Text(message)
                    } actions: {
                        Button("再試行", systemImage: "arrow.clockwise") { Task { await model.load() } }
                            .buttonStyle(.bordered)
                            .disabled(model.isLoading)
                    }
                } else {
                    Label(message, systemImage: "exclamationmark.triangle")
                        .foregroundStyle(.secondary)
                    Button("再試行", systemImage: "arrow.clockwise") { Task { await model.load() } }
                        .disabled(model.isLoading)
                }
            }
        } else if !model.chapters.isEmpty, let message = model.message {
            Section {
                Label(message, systemImage: "info.circle")
                    .foregroundStyle(.secondary)
            }
        }
    }

    @ViewBuilder private var searchResults: some View {
        // Opening a result can fail while the outline is hidden.
        failureSection
        if model.openingSceneID != nil {
            ProgressView("原稿を開いています")
        }
        if let searchMessage {
            Text(searchMessage).foregroundStyle(.secondary)
        }
        ForEach(Array(results.enumerated()), id: \.offset) { _, result in
            Button {
                switch result.source {
                case .document:
                    open(ProjectScene(id: result.id, title: result.name),
                        expectedProjectVersion: result.serverProjectVersion)
                case .knowledge:
                    section = .knowledge(query: query, version: result.serverProjectVersion)
                case .dictionary:
                    dictionaryResult = result
                case .outline:
                    break
                }
            } label: {
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Text(result.name)
                        Spacer()
                        Text(result.source.label).font(.caption).foregroundStyle(.secondary)
                    }
                    if case .document = result.source, let location = model.location(
                        ofScene: result.id, projectVersion: result.serverProjectVersion) {
                        Text(location).font(.caption).foregroundStyle(.secondary)
                    }
                    if let snippet = result.snippet, !snippet.isEmpty {
                        Text(snippet).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                    }
                }
            }
            .disabled(result.source == .outline)
        }
    }

#if DEBUG
    private func openInitialScreen() {
        guard let screen = DebugLaunch.take() else { return }
        let scene = model.chapters.first?.scenes.first
        switch screen {
        case .writing: if let scene { open(scene) }
        case .history: history = scene
        case .reading: reading = scene
        case .knowledge: section = .knowledge(query: "", version: model.projectVersion)
        case .review: section = .review
        case .library, .outline, .settings: break
        }
    }
#endif

    private func read(_ scene: ProjectScene) {
        model.markCurrent(scene.id)
        reading = scene
    }

    private func open(_ scene: ProjectScene, expectedProjectVersion: Int64? = nil) {
        // Without the write permission a scene opens for reading.
        guard account.allows("write", projectID: projectID) else {
            read(scene)
            return
        }
        Task { await model.open(scene, expectedProjectVersion: expectedProjectVersion) { selectedEditorRoute = $0 } }
    }

    private func search(_ request: ProjectReadRequest) async {
        guard !Task.isCancelled, request == searchRequest else { return }
        results = []
        guard request.allowed, !request.query.isEmpty else { searchMessage = nil; return }
        searchMessage = "検索しています"
        do {
            try await Task.sleep(for: .milliseconds(300))
            let body = try await account.searchProject(projectID: projectID, query: request.query)
            guard !Task.isCancelled, request == searchRequest else { return }
            results = body.items
            if body.isOfflineSnapshot {
                if body.coverage?.hasCachedResources != true {
                    searchMessage = "検索対象の資料は端末に取得されていません。"
                } else if results.isEmpty {
                    searchMessage = "取得済み資料に一致する内容はありません。未取得の資料は検索できません。"
                } else {
                    searchMessage = "オフラインです。端末に取得済みの資料を検索しています。"
                }
            } else {
                searchMessage = results.isEmpty ? "一致する内容はありません。" : nil
            }
        } catch {
            // A replaced search can also end as a network error.
            guard !Task.isCancelled, request == searchRequest else { return }
            searchMessage = failureMessage(error)
        }
    }

    private func closeEditor() {
        selectedEditorRoute = nil
        model.closeEditor()
    }

    private func requestEditorLeave() {
        guard !isPreparingEditorLeave else { return }
        isPreparingEditorLeave = true
        Task { @MainActor in
            defer { isPreparingEditorLeave = false }
            guard await model.prepareEditorForLeave() else { return }
            closeEditor()
        }
    }
}

private enum ProjectSection: Hashable {
    case knowledge(query: String, version: Int64?)
    case review
}

private extension ProjectSearchSource {
    var label: String {
        switch self {
        case .document: "原稿"
        case .knowledge: "知識"
        case .dictionary: "辞書"
        case .outline: "構成"
        }
    }
}

private struct ProjectReadRequest: Equatable {
    let query: String
    let projectVersion: Int64?
    let eventGeneration: Int
    let allowed: Bool
}

private struct ReadingDictionarySearchScreen: View {
    @ObservedObject var account: AccountSession
    let projectID: String
    let query: String
    let projectVersion: Int64
    @State private var entries: [RegisteredReading]?

    private var request: ProjectReadRequest {
        ProjectReadRequest(query: query, projectVersion: projectVersion,
            eventGeneration: account.projectEventGeneration, allowed: account.allows("read", projectID: projectID))
    }

    var body: some View {
        List {
            if !account.allows("read", projectID: projectID) {
                Text("作品の閲覧権限を確認できません。")
            } else if let entries {
                if entries.isEmpty {
                    Text("取得済みの辞書に一致する語彙はありません。")
                        .foregroundStyle(.secondary)
                } else {
                    ForEach(entries, id: \.id) { entry in
                        VStack(alignment: .leading, spacing: 4) {
                            Text(entry.surface)
                            Text(entry.readings.joined(separator: "・"))
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
            } else {
                Text("作品辞書は端末に取得されていません。")
                    .foregroundStyle(.secondary)
            }
        }
        .navigationTitle("作品辞書")
        .task(id: request) {
            let current = request
            entries = nil
            guard current.allowed, !Task.isCancelled else { return }
            let fetched = await account.cachedReadingDictionary(projectID: projectID, query: query,
                expectedProjectVersion: projectVersion)
            guard !Task.isCancelled, request == current else { return }
            entries = fetched
        }
    }
}

struct ProjectChapter: Identifiable {
    let id: String
    let volumeTitle: String?
    let title: String
    let scenes: [ProjectScene]
}

struct ProjectScene: Identifiable, Hashable {
    let id: String
    let title: String
}

@MainActor
final class ProjectContentsModel: ObservableObject {
    @Published private(set) var chapters: [ProjectChapter] = []
    @Published private(set) var message: String?
    @Published private(set) var loadFailed = false
    @Published private(set) var accessDenied = false
    /// The manuscript last opened from this outline, for as long as the work stays open.
    @Published private(set) var currentSceneID: String?
    /// Fixed when the manuscript opens: its own saves advance the work version while it stays in place.
    @Published private(set) var editorLocation: String?
    @Published private var activeLoadID: UUID?
    var isLoading: Bool { activeLoadID != nil }
    @Published private(set) var openingSceneID: String?
    @Published private(set) var projectVersion: Int64?
    private let projectID: String
    private let account: AccountSession
    private var editor: ProductEditorModel?

    init(projectID: String, account: AccountSession) {
        self.projectID = projectID
        self.account = account
    }

    func invalidateContents() {
        activeLoadID = nil
        chapters = []
        projectVersion = nil
        loadFailed = false
        accessDenied = false
        currentSceneID = nil
        editorLocation = nil
    }

    func markCurrent(_ sceneID: String) { currentSceneID = sceneID }

    /// Nil unless the held outline is the same work version as the thing being placed.
    func location(ofScene sceneID: String, projectVersion: Int64) -> String? {
        guard projectVersion == self.projectVersion else { return nil }
        return chapters.first { $0.scenes.contains { $0.id == sceneID } }
            .map { [$0.volumeTitle, $0.title].compactMap { $0 }.joined(separator: " › ") }
    }

    func load() async {
        guard !Task.isCancelled else { return }
        let id = UUID()
        activeLoadID = id
        defer { if activeLoadID == id { activeLoadID = nil } }
        var isCurrent: Bool { activeLoadID == id && !Task.isCancelled }
        loadFailed = false
        accessDenied = false
        message = nil
        do {
            let loaded = try await account.loadProjectDocuments(projectID: projectID)
            guard isCurrent, account.allows("read", projectID: projectID) else { return }
            let documents = loaded.documents
            projectVersion = loaded.projectVersion
            let sceneDocs = documents.filter { $0.kind == "scene" }
            let documentByID = Dictionary(uniqueKeysWithValues: documents.map { ($0.id, $0) })
            let grouped = Dictionary(grouping: sceneDocs) { $0.parentId ?? "root" }
            func order(_ id: String) -> (String, String, String) {
                let chapter = documentByID[id]
                let volumeOrder = chapter?.parentId.flatMap { documentByID[$0]?.orderKey } ?? ""
                return (volumeOrder, chapter?.orderKey ?? "", id)
            }
            chapters = grouped.keys.sorted { order($0) < order($1) }.compactMap { parentID in
                guard let scenes = grouped[parentID] else { return nil }
                let parent = documentByID[parentID]
                let title = parent?.title ?? "原稿"
                let volume = parent?.parentId.flatMap { documentByID[$0] }
                return ProjectChapter(
                    id: parentID,
                    volumeTitle: volume?.kind == "volume" ? volume?.title : nil,
                    title: title,
                    scenes: scenes.sorted { ($0.orderKey, $0.id) < ($1.orderKey, $1.id) }
                        .map { ProjectScene(id: $0.id, title: $0.title) }
                )
            }
            message = loaded.isOfflineSnapshot
                ? "オフラインです。端末に取得済みの構成を表示しています。"
                : (chapters.isEmpty ? "この作品には表示できる原稿がありません。" : nil)
            loadFailed = false
        } catch is CancellationError {
            return
        } catch OAuthError.signInRequired {
            guard isCurrent else { return }
            message = "再認証が必要です。未保護の入力は端末に保存されていません。"
            loadFailed = true
        } catch {
            guard isCurrent else { return }
            accessDenied = (APIFailure.unwrap(error) as? APIFailure)?.status == 403
            message = accessDenied
                ? failureMessage(error) : "構成を読み込めませんでした。再試行してください。"
            loadFailed = true
        }
    }

    func open(_ scene: ProjectScene, expectedProjectVersion: Int64? = nil,
              onOpen: @escaping (LoadedEditorRoute) -> Void) async {
        guard openingSceneID == nil, editor == nil else { return }
        openingSceneID = scene.id
        defer { openingSceneID = nil }
        message = nil
        loadFailed = false
        do {
            try await account.waitForSave(projectID: projectID, documentID: scene.id)
            let prepared = try await account.prepareCoordinator(projectID: projectID)
            guard try await account.settlePendingRestore(prepared, documentID: scene.id) else {
                message = "履歴の復元結果を確認できません。接続を確認して原稿を開き直してください。"
                return
            }
            let document = try await account.loadDocument(projectID: projectID, documentID: scene.id,
                expectedProjectVersion: expectedProjectVersion ?? projectVersion)
            try Task.checkCancellation()
            let route = LoadedEditorRoute(document: document, prepared: prepared)
            editor = ProductEditorModel(route: route, account: account)
            currentSceneID = scene.id
            editorLocation = location(ofScene: scene.id, projectVersion: document.projectVersion)
            onOpen(route)
        } catch is CancellationError {
            return
        } catch ProductAPIError.staleProjectVersion {
            message = "作品版が更新されました。構成を再読み込みしてから原稿を開いてください。"
        } catch {
            message = "原稿を読み込めませんでした。構成から再度開いてください。"
        }
    }

    func makeEditor(route: LoadedEditorRoute) -> ProductEditorModel? {
        editor?.documentID == route.document.id ? editor : nil
    }

    func closeEditor() {
        editor = nil
        editorLocation = nil
    }

    func prepareEditorForLeave() async -> Bool {
        guard let editor else { return true }
        return await editor.prepareForNavigation()
    }

}
