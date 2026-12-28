import CodexiaEditor

/// What an editor adopts from the journal when it opens a manuscript.
public struct DraftRecovery {
    public let editor: EditorState
    public let baseRevisionID: String
    public let baseText: String
    public let pendingState: DraftRecord.State?
    public let canReconcile: Bool
    public let message: String

    /// `records` are the unresolved records including a local baseline; the loaded values are the
    /// confirmed manuscript just read. Returns nil when the journal holds nothing to adopt.
    public init?(records: [DraftRecord], loadedRevisionID: String, loadedText: String) {
        guard let latest = records.last else { return nil }
        // A lone baseline holds no author input: the confirmed manuscript replaces it.
        if records.count == 1, latest.isLocalBaseline {
            editor = latest.restoreEditor(confirmedText: loadedText)
            baseRevisionID = loadedRevisionID
            baseText = loadedText
            pendingState = nil
            canReconcile = false
            message = ""
            return
        }
        let unresolved = records.contains { $0.state == .unknown || $0.state == .inFlight }
        let conflicted = records.contains { $0.state == .conflict }
        editor = latest.restoreEditor()
        baseRevisionID = latest.baseRevisionID
        baseText = latest.baseText
        pendingState = conflicted ? .conflict : latest.state
        canReconcile = unresolved
        message = if unresolved {
            "端末の下書きを復元しました。送信結果を照合してください。"
        } else if conflicted {
            "Revision競合の下書きを復元しました。現行本文と比較してください。"
        } else {
            switch latest.state {
            case .protected: "端末に保護済み。サーバーへの保存は未確認です。"
            case .conflict: "revision競合の下書きを復元しました。内容確認が必要です。"
            case .inFlight, .unknown: "送信結果を確認できません。下書きを復元しました。照合してください。"
            case .committed: "保存済みrevisionを確認しました。"
            }
        }
    }
}
