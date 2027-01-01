// Preview only (#2553). SQLite is not available. The draft journal keeps its two tables in memory
// for the life of the page, and the offline snapshot store keeps nothing. Durability, offline
// display and offline search are therefore unverified.
import Foundation

public final class Database {
    fileprivate var records: [String: [Data]] = [:]
    fileprivate var receipts: [String: Data] = [:]

    func execute(sql: String, arguments: [Any] = []) throws {
        guard let key = arguments.first as? String else { return }
        if sql.contains("DELETE FROM draft_records") { records[key] = [] }
        if sql.contains("INSERT INTO draft_records"), let payload = arguments.last as? Data { records[key, default: []].append(payload) }
        if sql.contains("INSERT INTO draft_receipts"), let payload = arguments.last as? Data { receipts[key] = payload }
    }
}

struct Row {
    fileprivate let payload: Data

    subscript(column: String) -> Data { payload }

    static func fetchAll(_ db: Database, sql: String, arguments: [Any] = []) throws -> [Row] {
        guard let key = arguments.first as? String else { return [] }
        if sql.contains("FROM draft_receipts") { return db.receipts[key].map { [Row(payload: $0)] } ?? [] }
        return (db.records[key] ?? []).map { Row(payload: $0) }
    }

    static func fetchOne(_ db: Database, sql: String, arguments: [Any] = []) throws -> Row? {
        try fetchAll(db, sql: sql, arguments: arguments).first
    }
}

public final class DatabaseQueue: @unchecked Sendable {
    private let database = Database()

    init(path: String = "") throws {}

    func read<T>(_ body: (Database) throws -> T) throws -> T { try body(database) }
    func write<T>(_ body: (Database) throws -> T) throws -> T { try body(database) }
}

struct DatabaseMigrator {
    private var migrations: [(Database) throws -> Void] = []

    mutating func registerMigration(_ name: String, migrate: @escaping (Database) throws -> Void) {
        migrations.append(migrate)
    }

    func migrate(_ queue: DatabaseQueue) throws {
        for migration in migrations { try queue.write(migration) }
    }
}

struct LocalPersistenceScope: Sendable, Hashable {
    let authorID: String
    let apiOrigin: String
    let projectID: String
}

enum LocalResourceKind: String, Sendable, Codable {
    case projectList, authorization, outline, document, knowledge, dictionary
}

struct LocalResourceSnapshot: Sendable, Equatable {
    let kind: LocalResourceKind
    let resourceID: String
    let generation: Int64
    let serverProjectVersion: Int64?
    let serverRevisionID: String?
    let payload: Data
    let searchTitle: String
    let searchText: String
}

struct LocalSearchResult: Sendable, Equatable {
    let kind: LocalResourceKind
    let resourceID: String
    let generation: Int64
    let serverProjectVersion: Int64?
    let serverRevisionID: String?
    let searchTitle: String
    let excerpt: String
}

struct LocalResourceCoverage: Sendable, Equatable {
    let projectVersion: Int64
    let outlineComplete: Bool
    let knowledgeComplete: Bool
    let dictionaryComplete: Bool
    let outlineAvailable: Bool
    let documentsAvailable: Bool
    let knowledgeAvailable: Bool
    let dictionaryAvailable: Bool
    let hasCachedResources: Bool
    var allSearchSourcesComplete: Bool { outlineComplete && knowledgeComplete && dictionaryComplete }
}

actor LocalPersistence {
    nonisolated let journal: ProtectedDraftJournal

    init(directory: URL? = nil, fileManager: FileManager = .default) throws {
        let root = directory ?? fileManager.temporaryDirectory
        journal = try ProtectedDraftJournal(databaseQueue: DatabaseQueue(), directory: root, fileManager: fileManager)
    }

    func store(_ payload: Data, scope: LocalPersistenceScope, kind: LocalResourceKind, resourceID: String,
               serverRevisionID: String? = nil, serverProjectVersion: Int64? = nil,
               searchTitle: String = "", searchText: String = "") throws -> Int64 { 0 }
    func snapshot(scope: LocalPersistenceScope, kind: LocalResourceKind, resourceID: String) throws -> LocalResourceSnapshot? { nil }
    func snapshots(scope: LocalPersistenceScope, kind: LocalResourceKind) throws -> [LocalResourceSnapshot] { [] }
    func removeSnapshots(scope: LocalPersistenceScope, kind: LocalResourceKind? = nil) throws {}
    func confirmedProjectVersion(scope: LocalPersistenceScope) throws -> Int64? { nil }
    func latestProjectVersion(scope: LocalPersistenceScope) throws -> Int64? { nil }
    func storePage(scope: LocalPersistenceScope, kind: LocalResourceKind, projectVersion: Int64,
                   resources: [(resourceID: String, payload: Data, searchTitle: String, searchText: String)],
                   complete: Bool, cursor: String? = nil, nextCursor: String? = nil) throws {}
    func coverage(scope: LocalPersistenceScope) throws -> LocalResourceCoverage? { nil }
    static func storeConfirmedDocument(in db: Database, record: DraftRecord,
                                       receipt: Components.Schemas.SaveDocumentResponse) throws {}
    func markAuthenticated(ownerID: String, apiOrigin: String) throws {}
    func offlineOwner(apiOrigin: String) throws -> String? { nil }
    func clearOfflineOwner(ownerID: String, apiOrigin: String) throws {}
    func clearOfflineOwner(apiOrigin: String) throws {}
    func search(scope: LocalPersistenceScope, query: String, limit: Int = 50) throws -> [LocalSearchResult] { [] }
}

enum LocalPersistenceError: Error, Equatable {
    case invalidScope, invalidProjectVersion, staleProjectVersion, invalidResource
}
