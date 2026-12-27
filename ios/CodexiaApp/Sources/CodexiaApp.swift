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

private struct LibraryView: View {
    @StateObject private var account = AccountSession()
    @State private var path: [String] = []
    @State private var visibleAuthorID: String?
    @State private var showingAccount = false

    var body: some View {
        NavigationStack(path: $path) {
            library
                .navigationDestination(for: String.self) { projectID in
                    ProjectScreen(projectID: projectID, account: account)
                }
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
            case .signedIn(let subject):
                if let visibleAuthorID, visibleAuthorID != subject { path = [] }
                visibleAuthorID = subject
            default:
                break
            }
        }
        .task { await account.restoreSession() }
        .onOpenURL { url in account.receive(url) }
        .safeAreaInset(edge: .top, spacing: 0) {
            if let notice = account.accountNotice {
                HStack {
                    Text(notice).font(.callout)
                    Spacer()
                    Button("閉じる", action: account.dismissNotice)
                }
                .padding()
                .background(.regularMaterial)
            }
        }
    }

    private var library: some View {
        List {
            switch account.status {
            case .checking:
                ProgressView("セッションを確認しています")
                    .accessibilityIdentifier("account.checking")
            case .signedOut:
                Section("アカウント") {
                    Button("サインイン") { Task { await account.signIn() } }
                        .accessibilityIdentifier("account.signIn")
                    Text("Codexia APIへシステム認証で接続します。")
                        .foregroundStyle(.secondary)
                }
            case .signingIn:
                ProgressView("システム認証を待っています")
            case .signedIn:
                Section("作品") {
                    if account.isLoadingProjects, account.projects.isEmpty {
                        ProgressView()
                    }
                    if let message = account.projectLoadMessage {
                        Text(message).foregroundStyle(.secondary)
                    }
                    ForEach(account.projects, id: \.id) { project in
                        NavigationLink(value: project.id) {
                            Label(project.title, systemImage: "book.closed")
                        }
                        .accessibilityIdentifier("project.\(project.id)")
                    }
                    if account.projectNextCursor != nil {
                        Button("さらに作品を表示") { Task { await account.loadProjects(continuing: true) } }
                            .disabled(account.isLoadingProjects)
                    }
                }

            case .reauthenticationRequired:
                Section("再認証が必要です") {
                    Text("セッションの確認に失敗しました。未送信の下書きがある場合は保持されています。")
                    Button("再認証") { Task { await account.signIn() } }
                        .accessibilityIdentifier("account.reauthenticate")
                }
            case .unavailable(let message):
                Section("接続できません") {
                    Text(message)
                    Button("再試行") { Task { await account.restoreSession() } }
                        .accessibilityIdentifier("account.retry")
                }
            }
        }
        .accessibilityIdentifier("screen.library")
        .navigationTitle("ライブラリ")
        .refreshable { await account.loadProjects() }
        .toolbar {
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
    }
}
