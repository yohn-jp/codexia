import CodexiaAPI
import CodexiaAppCore
import CodexiaTransport
import SwiftUI

private typealias Job = Components.Schemas.PublicJobBody
private typealias Notice = Components.Schemas.InboxItemBody

/// Finished-job notices and job history. It is presented over the current screen, so closing it returns
/// to the work that was open with its draft untouched.
struct JobInboxScreen: View {
    @ObservedObject var account: AccountSession
    @State private var inbox = JobInboxState()
    @State private var marking = false
    @State private var markFailure: String?
    @State private var streamFailure: String?

    var body: some View {
        List {
            if account.sessionScope == nil {
                ContentUnavailableView("再認証が必要です", systemImage: "person.crop.circle.badge.exclamationmark",
                                       description: Text("受信箱はサインイン中の作者にだけ表示します。"))
                Button("再認証") { Task { await account.signIn() } }
            } else {
                failures
                if let content = inbox.content {
                    notices(content)
                    jobs(content.jobs)
                } else if inbox.isLoading {
                    ProgressView("受信箱を読み込んでいます")
                }
            }
        }
        .accessibilityIdentifier("screen.inbox")
        .navigationTitle("受信箱")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .bottomBar) {
                Button("更新", systemImage: "arrow.clockwise") { Task { await reload() } }
                    .labelStyle(.titleAndIcon)
                    .disabled(inbox.isLoading || account.sessionScope == nil)
                    .accessibilityIdentifier("inbox.refresh")
            }
            ToolbarItem(placement: .bottomBar) {
                Button("すべて既読") { Task { await markRead(nil) } }
                    .disabled(marking || (inbox.content?.unreadCount ?? 0) == 0)
                    .accessibilityIdentifier("inbox.readAll")
            }
        }
        .refreshable { await reload() }
        .task(id: account.sessionScope) { await follow(account.sessionScope) }
        // A permission change arrives as a project event; the server decides again what is listed.
        .onChange(of: account.projectEventGeneration) { _, _ in Task { await reload() } }
    }

    @ViewBuilder private var failures: some View {
        if let failure = inbox.failure {
            Section {
                Label(failure, systemImage: "exclamationmark.triangle")
                    .accessibilityIdentifier("inbox.failure")
                if inbox.content != nil {
                    Text("前回読み込んだ内容を表示しています。").foregroundStyle(.secondary)
                }
                Button("再試行") { Task { await reload() } }.disabled(inbox.isLoading)
            }
        }
        if let markFailure {
            Section {
                Label("既読にできませんでした", systemImage: "exclamationmark.triangle")
                Text(markFailure).foregroundStyle(.secondary)
            }
        }
        if let streamFailure {
            Section {
                Text(streamFailure).font(.footnote).foregroundStyle(.secondary)
            }
        }
    }

    @ViewBuilder private func notices(_ content: JobInboxState.Content) -> some View {
        Section {
            if content.items.isEmpty {
                Text("通知はまだありません。").foregroundStyle(.secondary)
            }
            ForEach(content.items, id: \.id) { item in
                NoticeRow(item: item, marking: marking) { Task { await markRead(item.id) } }
            }
        } header: {
            Text("通知（未読 \(content.unreadCount) 件）")
        }
    }

    @ViewBuilder private func jobs(_ jobs: [Job]) -> some View {
        Section("ジョブ履歴") {
            if jobs.isEmpty {
                Text("ジョブはまだありません。").foregroundStyle(.secondary)
            }
            ForEach(jobs, id: \.id) { JobRow(job: $0) }
        }
    }

    /// Reads once, then keeps the list current while the job event stream is open. A broken stream is
    /// read again after a growing pause, and a refused one is left to the refresh button.
    private func follow(_ scope: SessionScope?) async {
        markFailure = nil
        streamFailure = nil
        guard scope != nil else {
            inbox.reset()
            return
        }
        await reload()
        var pause = 2
        while !Task.isCancelled, account.sessionScope == scope {
            do {
                try await account.followJobEvents(opened: {
                    streamFailure = nil
                    pause = 2
                    Task { await reload() }
                }, changed: { Task { await reload() } })
            } catch {
                guard !Task.isCancelled else { return }
                if case .rejected(let status)? = error as? EventStreamError, status == 401 || status == 403 {
                    streamFailure = "進行状況を自動では受け取れません。「更新」で読み直してください。"
                    // The read reports the lapsed session or the lost permission through the account.
                    await reload()
                    return
                }
            }
            streamFailure = "進行状況の接続が切れています。再接続します。"
            do { try await Task.sleep(for: .seconds(pause)) } catch { return }
            pause = min(pause * 2, 30)
            await reload()
        }
    }

    private func reload() async {
        guard let scope = account.sessionScope else { return }
        var request = inbox.begin(scope)
        while let current = request {
            do {
                let content = try await account.read { client in
                    let jobs = try await client.jobs_list_get().ok.body.json
                    let list = try await client.inbox_list_get().ok.body.json
                    return JobInboxState.Content(jobs: jobs, items: list.items, unreadCount: Int(list.unreadCount))
                }
                request = inbox.succeed(current, with: content, current: account.sessionScope)
            } catch {
                guard !Task.isCancelled else {
                    inbox.cancel(current)
                    return
                }
                let status = (error as? APIFailure)?.status
                request = inbox.fail(current, message: failureMessage(error), denied: status == 401 || status == 403,
                                     current: account.sessionScope)
            }
        }
    }

    /// Marks one notice, or all of them. The list changes only by what the server reports afterwards.
    private func markRead(_ itemID: String?) async {
        guard !marking, let scope = account.sessionScope else { return }
        marking = true
        markFailure = nil
        defer { marking = false }
        do {
            try await account.read { client in
                if let itemID {
                    _ = try await client.inbox_item_read_post(.init(path: .init(inboxId: itemID))).ok
                } else {
                    _ = try await client.inbox_read_all_post().ok
                }
            }
        } catch {
            guard account.sessionScope == scope else { return }
            markFailure = failureMessage(error)
        }
        guard account.sessionScope == scope else { return }
        await reload()
    }
}

private struct NoticeRow: View {
    let item: Notice
    let marking: Bool
    let markRead: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            VStack(alignment: .leading, spacing: 4) {
                Text(item.title).font(.headline)
                HStack(spacing: 8) {
                    Label(item.status == .error ? "失敗" : "完了",
                          systemImage: item.status == .error ? "xmark.circle" : "checkmark.circle")
                    if !item.read {
                        Label("未読", systemImage: "circle.fill").foregroundStyle(.tint)
                    }
                }
                .font(.subheadline)
                Text(item.body)
                Text(item.createdAt.formatted(date: .abbreviated, time: .shortened))
                    .font(.footnote).foregroundStyle(.secondary)
            }
            .accessibilityElement(children: .combine)
            if !item.read {
                Button("既読にする", action: markRead)
                    .buttonStyle(.bordered)
                    .disabled(marking)
                    .accessibilityIdentifier("inbox.read.\(item.id)")
            }
        }
    }
}

private struct JobRow: View {
    let job: Job
    @State private var showsResult = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(job._type).font(.headline)
            Text("\(statusLabel)・\(job.updatedAt.formatted(date: .abbreviated, time: .shortened))")
                .font(.subheadline).foregroundStyle(.secondary)
            if job.status == .queued || job.status == .running {
                if let progress = job.progress {
                    ProgressView(value: progress) { Text("進行状況") } currentValueLabel: {
                        Text(progress, format: .percent.precision(.fractionLength(0)))
                    }
                    .font(.footnote)
                } else {
                    Text("進行状況はありません").font(.footnote).foregroundStyle(.secondary)
                }
            }
            if let error = job.error {
                Label(error, systemImage: "exclamationmark.triangle")
            }
            if let code = job.errorCode {
                Text(job.retryable == true ? "\(code)・再試行できます" : code)
                    .font(.footnote.monospaced()).foregroundStyle(.secondary)
            }
            if let result = job.result {
                DisclosureGroup("結果を表示", isExpanded: $showsResult) {
                    if showsResult {
                        Text(formatted(result)).font(.footnote.monospaced()).textSelection(.enabled)
                    }
                }
            }
        }
        .accessibilityIdentifier("inbox.job.\(job.id)")
    }

    private var statusLabel: String {
        switch job.status {
        case .queued: "待機中"
        case .running: "実行中"
        case .done: "完了"
        case .error: "失敗"
        }
    }

    private func formatted(_ result: some Encodable) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        guard let data = try? encoder.encode(result) else { return "結果を表示できません。" }
        return String(decoding: data, as: UTF8.self)
    }
}

extension View {
    /// Presents the inbox over this screen, which stays mounted underneath.
    func jobInboxSheet(isPresented: Binding<Bool>, account: AccountSession) -> some View {
        sheet(isPresented: isPresented) {
            NavigationStack {
                JobInboxScreen(account: account)
                    .toolbar {
                        ToolbarItem(placement: .topBarTrailing) { Button("閉じる") { isPresented.wrappedValue = false } }
                    }
            }
        }
    }
}
