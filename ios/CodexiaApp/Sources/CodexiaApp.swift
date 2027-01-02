import CodexiaTransport
import SwiftUI

@main
struct CodexiaApp: App {
    var body: some Scene {
        WindowGroup {
            LibraryView()
        }
    }
}

#if DEBUG
/// `--initial-screen` (Debug fixture only) opens one screen through the regular navigation, once per launch.
@MainActor
enum DebugLaunch {
    enum Screen: String {
        case library, outline, writing, history, review, knowledge, inbox, settings, reading
    }

    private(set) static var pending: Screen? = {
        let arguments = ProcessInfo.processInfo.arguments
        guard FixtureAPI.isRequested, let flag = arguments.firstIndex(of: "--initial-screen") else { return nil }
        guard flag + 1 < arguments.count, let screen = Screen(rawValue: arguments[flag + 1]) else {
            fatalError("--initial-screen の値が不正です")
        }
        return screen
    }()

    static func take() -> Screen? {
        defer { pending = nil }
        return pending
    }
}
#endif

private struct LibraryView: View {
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var account = AccountSession()
    @State private var path: [String] = []
    @State private var visibleAuthorID: String?
    @State private var showingAccount = false
    @State private var showingInbox = false
    /// Only for this launch: marks the work the author came back from.
    @State private var lastProjectID: String?
#if DEBUG
    @State private var holdsResponse = false
    @State private var holdRound = 0
#endif

    private var restrictedProject: Bool {
        path.last.map { !account.allows("read", projectID: $0) } ?? false
    }

    var body: some View {
        NavigationStack(path: $path) {
            library
                .navigationTitle("ライブラリ")
                .navigationBarTitleDisplayMode(.large)
                .accessibilityIdentifier("screen.library")
                .toolbar {
                    if account.status.isSignedIn {
                        ToolbarItem(placement: .topBarTrailing) {
                            Button("受信箱", systemImage: "tray") { showingInbox = true }
                                .accessibilityIdentifier("inbox.entry")
                        }
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("設定", systemImage: "gearshape") { showingAccount = true }
                            .accessibilityIdentifier("account.entry")
                    }
                }
                .sheet(isPresented: $showingAccount) {
                    NavigationStack {
                        SettingsScreen(account: account)
                            .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("閉じる") { showingAccount = false } } }
                    }
                }
                .jobInboxSheet(isPresented: $showingInbox, account: account)
                .navigationDestination(for: String.self) { projectID in
                    // A link to another work replaces the path in place; the new identity drops the old work's state.
                    ProjectScreen(projectID: projectID, account: account)
                        .id(projectID)
                }
        }
        .allowsHitTesting(!restrictedProject)
        .accessibilityHidden(restrictedProject)
        .overlay {
            if restrictedProject {
                ContentUnavailableView {
                    Label("作品を開けません", systemImage: "lock")
                } description: {
                    Text("作品の閲覧権限を確認できません。")
                } actions: {
                    if account.status == .reauthenticationRequired {
                        Button("再認証") { Task { await account.signIn() } }
                            .buttonStyle(.borderedProminent)
                    } else {
                        Button("再読み込み") { Task { await account.loadProjects() } }
                            .buttonStyle(.borderedProminent)
                            .disabled(account.isLoadingProjects)
                    }
                    Button("作品一覧へ戻る") {
                        Task {
                            if await account.protectBeforeLeavingProject() { path = [] }
                        }
                    }
                    .buttonStyle(.bordered)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Color(uiColor: .systemBackground))
            }
        }
        .onChange(of: path) { _, path in
            if let projectID = path.last { lastProjectID = projectID }
        }
        .onChange(of: account.pendingProjectID) { _, projectID in
            guard let projectID else { return }
            path = [projectID]
            account.pendingProjectID = nil
        }
        .onChange(of: account.status) { _, status in
            switch status {
            case .signedOut, .signingIn:
                path = []
                visibleAuthorID = nil
                lastProjectID = nil
            case .signedIn(let subject):
                if let visibleAuthorID, visibleAuthorID != subject {
                    path = []
                    lastProjectID = nil
                }
                visibleAuthorID = subject
            default:
                break
            }
        }
        .onChange(of: scenePhase) { _, phase in
            guard phase == .active else { return }
            guard case .signedIn = account.status else { return }
            Task { await account.restoreSession() }
        }
        .task {
            await account.restoreSession()
#if DEBUG
            openInitialScreen()
#endif
        }
        .onOpenURL { url in account.receive(url) }
        .safeAreaInset(edge: .top, spacing: 0) {
            // A pushed screen has no other way to sign in again.
            if account.status == .reauthenticationRequired, !path.isEmpty, !restrictedProject {
                VStack(alignment: .leading, spacing: 8) {
                    Label("再認証が必要です", systemImage: "person.crop.circle.badge.exclamationmark")
                        .font(.callout)
                    Button("再認証") { Task { await account.signIn() } }
                        .buttonStyle(.borderedProminent)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding()
                .background(.regularMaterial)
            }
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            if let notice = account.accountNotice {
                HStack(alignment: .top, spacing: 8) {
                    Text(notice).font(.callout)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Button(action: account.dismissNotice) {
                        Label("通知を閉じる", systemImage: "xmark")
                            .labelStyle(.iconOnly)
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                }
                .padding()
                .background(.regularMaterial)
            }
        }
#if DEBUG
        // The slow-network scenario holds save responses until a test releases them here.
        .safeAreaInset(edge: .top, spacing: 0) {
            if FixtureAPI.isRequested, ProcessInfo.processInfo.arguments.contains("slow-network") {
                Button("保留した応答を解除") {
                    holdsResponse = false
                    Task {
                        await FixtureControl.releaseHeldRequests()
                        holdRound += 1
                    }
                }
                .disabled(!holdsResponse)
                .accessibilityIdentifier("fixture.release-held")
                .task(id: holdRound) {
                    // Enabled only once a response is really held. A save that ended unheld is waited past.
                    while !Task.isCancelled {
                        if (try? await FixtureControl.waitForHeldRequest()) != nil {
                            holdsResponse = true
                            return
                        }
                    }
                }
            }
        }
#endif
    }

#if DEBUG
    /// Screens inside a work are finished by `ProjectScreen` once its outline has loaded.
    private func openInitialScreen() {
        switch DebugLaunch.pending {
        case nil:
            return
        case .library:
            _ = DebugLaunch.take()
        case .settings:
            _ = DebugLaunch.take()
            showingAccount = true
        case .inbox:
            _ = DebugLaunch.take()
            showingInbox = true
        default:
            if let project = account.projects.first { path = [project.id] }
        }
    }
#endif

    @ViewBuilder private var library: some View {
        switch account.status {
        case .checking:
            ProgressView("セッションを確認しています")
                .accessibilityIdentifier("account.checking")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        case .signedOut:
            ContentUnavailableView {
                Label("サインインして作品を表示", systemImage: "books.vertical")
            } description: {
                Text("Codexia APIへシステム認証で接続します。")
            } actions: {
                Button("サインイン") { Task { await account.signIn() } }
                    .buttonStyle(.borderedProminent)
                    .accessibilityIdentifier("account.signIn")
            }
        case .signingIn:
            ProgressView("システム認証を待っています")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        case .signedIn:
            signedInLibrary
        case .reauthenticationRequired:
            ContentUnavailableView {
                Label("再認証が必要です", systemImage: "person.crop.circle.badge.exclamationmark")
            } description: {
                Text("セッションの確認に失敗しました。未送信の下書きがある場合は保持されています。")
            } actions: {
                Button("再認証") { Task { await account.signIn() } }
                    .buttonStyle(.borderedProminent)
                    .accessibilityIdentifier("account.reauthenticate")
            }
        case .unavailable(let message):
            ContentUnavailableView {
                Label("接続できません", systemImage: "wifi.exclamationmark")
            } description: {
                Text(message)
            } actions: {
                if account.serverOrigin != nil {
                    Button("再試行", systemImage: "arrow.clockwise") {
                        Task { await account.restoreSession() }
                    }
                    .buttonStyle(.borderedProminent)
                    .accessibilityIdentifier("account.retry")
                }
            }
        }
    }

    private var signedInLibrary: some View {
        List {
            if account.projects.isEmpty {
                emptyLibrary
                    .listRowSeparator(.hidden)
            } else if !account.projectLoadFailed, let message = account.projectLoadMessage {
                Label(message, systemImage: "wifi.slash")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            let titles = Dictionary(account.projects.map { ($0.title, 1) }, uniquingKeysWith: +)
            ForEach(account.projects, id: \.id) { project in
                NavigationLink(value: project.id) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(project.title)
                            .font(.system(.title3, design: .serif, weight: .semibold))
                        // The creation date is shown only where titles alone cannot tell works apart.
                        if titles[project.title, default: 0] > 1 {
                            Text("作成 \(project.createdAt.formatted(date: .long, time: .shortened))")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                        if project.id == lastProjectID {
                            // One Text, not a Label: a Label would pull the row separator in to its title.
                            Text("\(Image(systemName: "bookmark.fill")) 直前に開いた作品")
                                .font(.footnote)
                                .foregroundStyle(.tint)
                        }
                    }
                    .padding(.vertical, 12)
                }
                .accessibilityIdentifier("project.\(project.id)")
            }
            if !account.projects.isEmpty, account.isLoadingProjects {
                ProgressView("作品を読み込んでいます")
            }
            if !account.projects.isEmpty, account.projectLoadFailed,
               let message = account.projectLoadMessage {
                Label(message, systemImage: "exclamationmark.triangle")
                    .foregroundStyle(.secondary)
                Button("再試行", systemImage: "arrow.clockwise") {
                    Task { await account.retryProjectLoad() }
                }
                .disabled(account.isLoadingProjects)
            } else if account.projectNextCursor != nil {
                Button("さらに作品を表示", systemImage: "chevron.down") {
                    Task { await account.loadProjects(continuing: true) }
                }
                .disabled(account.isLoadingProjects)
            }
        }
        .listStyle(.plain)
        .refreshable { await account.loadProjects() }
    }

    @ViewBuilder private var emptyLibrary: some View {
        if account.isLoadingProjects {
            ProgressView("作品を読み込んでいます")
                .frame(maxWidth: .infinity)
        } else if account.projectsAreOfflineSnapshot || (account.projectLoadFailed && account.isOfflineOnly) {
            ContentUnavailableView {
                Label("端末に取得済みの作品はありません", systemImage: "wifi.slash")
            } description: {
                Text("オフラインです。接続すると作品一覧を読み込めます。")
            } actions: {
                Button("接続を再確認", systemImage: "arrow.clockwise") {
                    Task { await account.restoreSession() }
                }
                .buttonStyle(.borderedProminent)
            }
        } else if account.projectLoadFailed {
            ContentUnavailableView {
                Label("作品を読み込めません", systemImage: "exclamationmark.triangle")
            } description: {
                Text(account.projectLoadMessage ?? "接続を確認して再試行してください。")
            } actions: {
                Button("再試行", systemImage: "arrow.clockwise") {
                    Task { await account.retryProjectLoad() }
                }
                .buttonStyle(.borderedProminent)
            }
        } else {
            ContentUnavailableView {
                Label("作品はまだありません", systemImage: "books.vertical")
            } description: {
                Text("このアカウントに表示できる作品はありません。")
            }
        }
    }
}
