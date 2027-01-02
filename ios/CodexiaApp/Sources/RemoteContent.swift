import CodexiaTransport
import SwiftUI

/// Loading, failure with retry and pull-to-refresh for one server read.
struct RemoteContent<Value: Sendable, Content: View>: View {
    private let load: @MainActor () async throws -> Value
    private let content: (Value) -> Content
    @State private var value: Value?
    @State private var failure: String?
    @State private var readGeneration = 0

    init(load: @escaping @MainActor () async throws -> Value,
         @ViewBuilder content: @escaping (Value) -> Content) {
        self.load = load
        self.content = content
    }

    var body: some View {
        Group {
            if let value {
                content(value)
                    .safeAreaInset(edge: .top, spacing: 0) {
                        if let failure {
                            VStack(alignment: .leading, spacing: 8) {
                                Label("前回読み込んだ内容を表示しています", systemImage: "exclamationmark.triangle")
                                    .font(.callout.weight(.semibold))
                                Text(failure).font(.callout)
                                Button("再試行") { Task { await reload() } }
                                    .buttonStyle(.bordered)
                            }
                            .padding()
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(.regularMaterial)
                        }
                    }
            } else if let failure {
                ContentUnavailableView {
                    Label("読み込めません", systemImage: "exclamationmark.triangle")
                } description: {
                    Text(failure)
                } actions: {
                    Button("再試行") { Task { await reload() } }
                }
            } else {
                ProgressView("読み込んでいます")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .task { await reload() }
        .refreshable { await reload() }
    }

    private func reload() async {
        // A newer read, such as a repeated retry, supersedes this one.
        readGeneration += 1
        let generation = readGeneration
        do {
            let loaded = try await load()
            guard generation == readGeneration else { return }
            value = loaded
            failure = nil
        } catch {
            // A cancelled read can also end as a network error.
            guard !Task.isCancelled, generation == readGeneration else { return }
            failure = failureMessage(error)
        }
    }
}

/// What the author can do about a failed request.
func failureMessage(_ error: any Error) -> String {
    if error is OAuthError { return "セッションの再認証が必要です。" }
    guard let failure = error as? APIFailure else {
        return "サーバーの応答を確認できません。接続を確認して再試行してください。"
    }
    switch failure.status {
    case 401: return "セッションの再認証が必要です。"
    case 403: return "このアカウントには許可されていません。"
    case 404: return "対象が見つかりません。一覧を読み直してください。"
    case 409, 412: return "サーバー側の内容が更新されています。読み直してから操作してください。"
    default: return "サーバーが要求を処理できませんでした（HTTP \(failure.status)）。"
    }
}
