import SwiftUI

struct SettingsScreen: View {
    @ObservedObject var account: AccountSession
    @Environment(\.dismiss) private var dismiss
    @State private var showingSignOutConfirmation = false
    @State private var serverVersion: String?

    init(account: AccountSession) { self.account = account }

    var body: some View {
        Form {
            Section("アカウント") {
                switch account.status {
                case .signedIn(let subject):
                    VStack(alignment: .leading, spacing: 4) {
                        Text("作者").font(.subheadline).foregroundStyle(.secondary)
                        Text(subject).textSelection(.enabled)
                    }
                    .accessibilityElement(children: .combine)
                    Button("サインアウト", role: .destructive) { showingSignOutConfirmation = true }
                        .accessibilityIdentifier("account.signOut")
                case .reauthenticationRequired:
                    Label("再認証が必要です", systemImage: "person.crop.circle.badge.exclamationmark")
                    Button("再認証") { Task { await account.signIn() } }
                case .checking:
                    ProgressView("セッションを確認しています")
                case .signingIn:
                    ProgressView("システム認証を待っています")
                case .unavailable(let message):
                    Label("接続できません", systemImage: "wifi.exclamationmark")
                    Text(message).font(.subheadline).foregroundStyle(.secondary)
                    // Signing in cannot replace a stored grant; only reading it again can succeed.
                    if account.serverOrigin != nil {
                        Button("再試行") { Task { await account.restoreSession() } }
                    }
                case .signedOut:
                    Label("サインインしていません", systemImage: "person.crop.circle")
                    Button("サインイン") { Task { await account.signIn() } }
                }
            }
            Section {
                LabeledContent("接続先", value: account.serverOrigin?.host() ?? "未設定")
                LabeledContent("サーバーの版", value: serverVersion ?? "—")
                LabeledContent("アプリの版", value: Self.appVersion)
            } header: {
                Text("接続")
            } footer: {
                Text("パスキー、ログイン方法、作品の書き出し、運用の管理はWebの管理画面で行います。")
            }
            if let notice = account.accountNotice {
                Section("通知") {
                    Text(notice).font(.callout)
                    Button("通知を閉じる", action: account.dismissNotice)
                }
            }
        }
        .accessibilityIdentifier("screen.settings")
        .navigationTitle("設定")
        .task(id: account.status) {
            serverVersion = nil
            let status = account.status
            guard status.isSignedIn else { return }
            let version = try? await account.read { try await $0.api_browser_version_get().ok.body.json.version }
            guard !Task.isCancelled, account.status == status else { return }
            serverVersion = version
        }
        .confirmationDialog("サインアウトしますか？", isPresented: $showingSignOutConfirmation, titleVisibility: .visible) {
            Button("サインアウト", role: .destructive) {
                Task {
                    await account.signOut()
                    if case .signedOut = account.status { dismiss() }
                }
            }
            Button("キャンセル", role: .cancel) { }
        } message: {
            Text("端末に保護した下書きは、サインアウトしても削除しません。")
        }
    }

    private static var appVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "—"
    }
}
