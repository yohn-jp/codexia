import Foundation
import GRDB
import CodexiaEditor

/// The server-confirmed identity and API origin that own one local project area.
public struct LocalPersistenceScope: Sendable, Hashable {
    public let authorID: String
    public let apiOrigin: String
    public let projectID: String

    public init(authorID: String, apiOrigin: String, projectID: String) {
        self.authorID = authorID
        self.apiOrigin = apiOrigin
        self.projectID = projectID
    }
}

public enum LocalResourceKind: String, Sendable, Codable {
    case projectList
    case authorization
    case outline
    case document
    case knowledge
    case dictionary
}

/// One active server snapshot. Each resource advances independently and records its own revision.
public struct LocalResourceSnapshot: Sendable, Equatable {
    public let kind: LocalResourceKind
    public let resourceID: String
    public let generation: Int64
    public let serverRevisionID: String?
    public let payload: Data
    public let searchTitle: String
    public let searchText: String

    public init(kind: LocalResourceKind, resourceID: String, generation: Int64,
                serverRevisionID: String?, payload: Data, searchTitle: String, searchText: String) {
        self.kind = kind
        self.resourceID = resourceID
        self.generation = generation
        self.serverRevisionID = serverRevisionID
        self.payload = payload
        self.searchTitle = searchTitle
        self.searchText = searchText
    }
}

public struct LocalSearchResult: Sendable, Equatable {
    public let kind: LocalResourceKind
    public let resourceID: String
    public let generation: Int64
    public let serverRevisionID: String?
    public let searchTitle: String
    public let excerpt: String
}

/// Owns the protected SQLite store used by both local snapshots and the editor's draft journal.
public actor LocalPersistence {
    public nonisolated let journal: ProtectedDraftJournal
    private let databaseQueue: DatabaseQueue

    public init(directory: URL? = nil, fileManager: FileManager = .default) throws {
        let root: URL
        if let directory { root = directory }
        else {
            guard let support = fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
                throw LocalPersistenceError.invalidScope
            }
            root = support.appendingPathComponent("Codexia", isDirectory: true)
        }
        try fileManager.createDirectory(at: root, withIntermediateDirectories: true)
        #if os(iOS)
        try fileManager.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: root.path)
        #endif
        let databaseURL = root.appendingPathComponent("Codexia.sqlite", isDirectory: false)
        let queue = try DatabaseQueue(path: databaseURL.path)
        #if os(iOS)
        try fileManager.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: databaseURL.path)
        #endif
        try Self.createSchema(in: queue)
        self.databaseQueue = queue
        self.journal = try ProtectedDraftJournal(databaseQueue: queue, directory: root, fileManager: fileManager)
    }

    public func store(_ payload: Data, scope: LocalPersistenceScope, kind: LocalResourceKind,
                      resourceID: String, serverRevisionID: String? = nil,
                      searchTitle: String = "", searchText: String = "") throws -> Int64 {
        try Self.validate(scope, resourceID: resourceID)
        return try databaseQueue.write { db in
            let row = try Row.fetchOne(db, sql: """
                SELECT generation FROM local_resources
                WHERE author_id = ? AND api_origin = ? AND project_id = ? AND kind = ? AND resource_id = ?
                """, arguments: [scope.authorID, scope.apiOrigin, scope.projectID, kind.rawValue, resourceID])
            let generation: Int64 = (row?["generation"] as Int64? ?? 0) + 1
            try db.execute(sql: """
                INSERT INTO local_resources(author_id, api_origin, project_id, kind, resource_id,
                    generation, server_revision_id, payload, search_title, search_text)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(author_id, api_origin, project_id, kind, resource_id) DO UPDATE SET
                    generation = excluded.generation,
                    server_revision_id = excluded.server_revision_id,
                    payload = excluded.payload,
                    search_title = excluded.search_title,
                    search_text = excluded.search_text
                """, arguments: [scope.authorID, scope.apiOrigin, scope.projectID, kind.rawValue,
                    resourceID, generation, serverRevisionID, payload, searchTitle, searchText])
            try Self.replaceSearchIndex(db, scope: scope, kind: kind, resourceID: resourceID,
                generation: generation, title: searchTitle, text: searchText)
            return generation
        }
    }

    public func snapshot(scope: LocalPersistenceScope, kind: LocalResourceKind,
                         resourceID: String) throws -> LocalResourceSnapshot? {
        try Self.validate(scope, resourceID: resourceID)
        return try databaseQueue.read { db in
            guard let row = try Row.fetchOne(db, sql: """
                SELECT generation, server_revision_id, payload, search_title, search_text
                FROM local_resources
                WHERE author_id = ? AND api_origin = ? AND project_id = ? AND kind = ? AND resource_id = ?
                """, arguments: [scope.authorID, scope.apiOrigin, scope.projectID, kind.rawValue, resourceID]) else { return nil }
            return LocalResourceSnapshot(kind: kind, resourceID: resourceID, generation: row["generation"],
                serverRevisionID: row["server_revision_id"], payload: row["payload"],
                searchTitle: row["search_title"], searchText: row["search_text"])
        }
    }

    public func snapshots(scope: LocalPersistenceScope, kind: LocalResourceKind) throws -> [LocalResourceSnapshot] {
        try Self.validate(scope, resourceID: "_")
        return try databaseQueue.read { db in
            let rows = try Row.fetchAll(db, sql: """
                SELECT resource_id, generation, server_revision_id, payload, search_title, search_text
                FROM local_resources
                WHERE author_id = ? AND api_origin = ? AND project_id = ? AND kind = ?
                ORDER BY resource_id
                """, arguments: [scope.authorID, scope.apiOrigin, scope.projectID, kind.rawValue])
            return rows.map { row in
                LocalResourceSnapshot(kind: kind, resourceID: row["resource_id"], generation: row["generation"],
                    serverRevisionID: row["server_revision_id"], payload: row["payload"],
                    searchTitle: row["search_title"], searchText: row["search_text"])
            }
        }
    }

    /// Invalidates only re-fetchable data. Drafts and operation receipts are separate tables.
    public func removeSnapshots(scope: LocalPersistenceScope, kind: LocalResourceKind? = nil) throws {
        try Self.validate(scope, resourceID: "_")
        try databaseQueue.write { db in
            if let kind {
                try db.execute(sql: "DELETE FROM local_resources WHERE author_id = ? AND api_origin = ? AND project_id = ? AND kind = ?",
                    arguments: [scope.authorID, scope.apiOrigin, scope.projectID, kind.rawValue])
                try db.execute(sql: "DELETE FROM local_search WHERE author_id = ? AND api_origin = ? AND project_id = ? AND kind = ?",
                    arguments: [scope.authorID, scope.apiOrigin, scope.projectID, kind.rawValue])
            } else {
                try db.execute(sql: "DELETE FROM local_resources WHERE author_id = ? AND api_origin = ? AND project_id = ?",
                    arguments: [scope.authorID, scope.apiOrigin, scope.projectID])
                try db.execute(sql: "DELETE FROM local_search WHERE author_id = ? AND api_origin = ? AND project_id = ?",
                    arguments: [scope.authorID, scope.apiOrigin, scope.projectID])
            }
        }
    }

    /// SQLite FTS5 is derived data. This can recreate it from the active snapshots after corruption.
    public func rebuildSearchIndex(scope: LocalPersistenceScope) throws {
        try Self.validate(scope, resourceID: "_")
        try databaseQueue.write { db in
            try db.execute(sql: "DELETE FROM local_search WHERE author_id = ? AND api_origin = ? AND project_id = ?",
                arguments: [scope.authorID, scope.apiOrigin, scope.projectID])
            let rows = try Row.fetchAll(db, sql: """
                SELECT kind, resource_id, generation, search_title, search_text FROM local_resources
                WHERE author_id = ? AND api_origin = ? AND project_id = ?
                """, arguments: [scope.authorID, scope.apiOrigin, scope.projectID])
            for row in rows {
                guard let kind = LocalResourceKind(rawValue: row["kind"]) else { continue }
                try Self.replaceSearchIndex(db, scope: scope, kind: kind, resourceID: row["resource_id"],
                    generation: row["generation"], title: row["search_title"], text: row["search_text"])
            }
        }
    }

    /// Records only the last server-confirmed local identity; it is not an authorization token.
    public func markAuthenticated(ownerID: String, apiOrigin: String) throws {
        guard !ownerID.isEmpty, Self.validOrigin(apiOrigin) else { throw LocalPersistenceError.invalidScope }
        try databaseQueue.write { db in
            try db.execute(sql: "INSERT INTO local_offline_owner(api_origin, author_id) VALUES (?, ?) ON CONFLICT(api_origin) DO UPDATE SET author_id = excluded.author_id",
                arguments: [apiOrigin, ownerID])
        }
    }

    /// Enables offline display for a previously confirmed session until logout or a known denial.
    public func offlineOwner(apiOrigin: String) throws -> String? {
        guard Self.validOrigin(apiOrigin) else { throw LocalPersistenceError.invalidScope }
        return try databaseQueue.read { db in
            try String.fetchOne(db, sql: "SELECT author_id FROM local_offline_owner WHERE api_origin = ?", arguments: [apiOrigin])
        }
    }

    public func clearOfflineOwner(ownerID: String, apiOrigin: String) throws {
        guard !ownerID.isEmpty, Self.validOrigin(apiOrigin) else { throw LocalPersistenceError.invalidScope }
        try databaseQueue.write { db in
            try db.execute(sql: "DELETE FROM local_offline_owner WHERE api_origin = ? AND author_id = ?",
                arguments: [apiOrigin, ownerID])
        }
    }

    public func search(scope: LocalPersistenceScope, query: String, limit: Int = 50) throws -> [LocalSearchResult] {
        try Self.validate(scope, resourceID: "_")
        let terms = query.split(whereSeparator: \.isWhitespace).map { term in
            "\"" + term.replacingOccurrences(of: "\"", with: "\"\"") + "\""
        }.joined(separator: " AND ")
        guard !terms.isEmpty else { return [] }
        do {
            return try databaseQueue.read { db in
                let rows = try Row.fetchAll(db, sql: """
                    SELECT s.kind, s.resource_id, s.generation, r.server_revision_id,
                        s.search_title AS search_title, snippet(local_search, 7, '', '', ' … ', 24) AS excerpt
                    FROM local_search AS s
                    JOIN local_resources AS r ON r.author_id = s.author_id AND r.api_origin = s.api_origin
                        AND r.project_id = s.project_id AND r.kind = s.kind AND r.resource_id = s.resource_id
                        AND r.generation = s.generation
                    WHERE local_search MATCH ? AND s.author_id = ? AND s.api_origin = ? AND s.project_id = ?
                    LIMIT ?
                    """, arguments: [terms, scope.authorID, scope.apiOrigin, scope.projectID, max(1, min(limit, 100))])
                return rows.compactMap { row in
                    guard let kind = LocalResourceKind(rawValue: row["kind"]) else { return nil }
                    return LocalSearchResult(kind: kind, resourceID: row["resource_id"], generation: row["generation"],
                        serverRevisionID: row["server_revision_id"], searchTitle: row["search_title"], excerpt: row["excerpt"])
                }
            }
        } catch {
            try rebuildSearchIndex(scope: scope)
            return try databaseQueue.read { db in
                let rows = try Row.fetchAll(db, sql: """
                    SELECT s.kind, s.resource_id, s.generation, r.server_revision_id,
                        s.search_title AS search_title, snippet(local_search, 7, '', '', ' … ', 24) AS excerpt
                    FROM local_search AS s
                    JOIN local_resources AS r ON r.author_id = s.author_id AND r.api_origin = s.api_origin
                        AND r.project_id = s.project_id AND r.kind = s.kind AND r.resource_id = s.resource_id
                        AND r.generation = s.generation
                    WHERE local_search MATCH ? AND s.author_id = ? AND s.api_origin = ? AND s.project_id = ?
                    LIMIT ?
                    """, arguments: [terms, scope.authorID, scope.apiOrigin, scope.projectID, max(1, min(limit, 100))])
                return rows.compactMap { row in
                    guard let kind = LocalResourceKind(rawValue: row["kind"]) else { return nil }
                    return LocalSearchResult(kind: kind, resourceID: row["resource_id"], generation: row["generation"],
                        serverRevisionID: row["server_revision_id"], searchTitle: row["search_title"], excerpt: row["excerpt"])
                }
            }
        }
    }

    private static func createSchema(in queue: DatabaseQueue) throws {
        var migrator = DatabaseMigrator()
        migrator.registerMigration("codexia-local-resources-v1") { db in
            try db.execute(sql: """
                CREATE TABLE local_resources (
                    author_id TEXT NOT NULL,
                    api_origin TEXT NOT NULL,
                    project_id TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    resource_id TEXT NOT NULL,
                    generation INTEGER NOT NULL,
                    server_revision_id TEXT,
                    payload BLOB NOT NULL,
                    search_title TEXT NOT NULL DEFAULT '',
                    search_text TEXT NOT NULL DEFAULT '',
                    PRIMARY KEY (author_id, api_origin, project_id, kind, resource_id)
                )
                """)
            try db.execute(sql: """
                CREATE VIRTUAL TABLE local_search USING fts5(
                    author_id UNINDEXED, api_origin UNINDEXED, project_id UNINDEXED,
                    kind UNINDEXED, resource_id UNINDEXED, generation UNINDEXED,
                    search_title, search_text, tokenize = 'unicode61'
                )
                """)
            try db.execute(sql: "CREATE INDEX local_resources_scope ON local_resources(author_id, api_origin, project_id, kind)")
            try db.execute(sql: "CREATE TABLE local_offline_owner (api_origin TEXT PRIMARY KEY NOT NULL, author_id TEXT NOT NULL)")
        }
        try migrator.migrate(queue)
    }

    private static func replaceSearchIndex(_ db: Database, scope: LocalPersistenceScope,
        kind: LocalResourceKind, resourceID: String, generation: Int64, title: String, text: String) throws {
        try db.execute(sql: "DELETE FROM local_search WHERE author_id = ? AND api_origin = ? AND project_id = ? AND kind = ? AND resource_id = ?",
            arguments: [scope.authorID, scope.apiOrigin, scope.projectID, kind.rawValue, resourceID])
        guard !title.isEmpty || !text.isEmpty else { return }
        try db.execute(sql: """
            INSERT INTO local_search(author_id, api_origin, project_id, kind, resource_id, generation, search_title, search_text)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """, arguments: [scope.authorID, scope.apiOrigin, scope.projectID, kind.rawValue,
                resourceID, generation, title, text])
    }

    private static func validate(_ scope: LocalPersistenceScope, resourceID: String) throws {
        guard !scope.authorID.isEmpty, !scope.projectID.isEmpty,
              validOrigin(scope.apiOrigin),
              !resourceID.isEmpty else { throw LocalPersistenceError.invalidScope }
    }

    private static func validOrigin(_ value: String) -> Bool {
        guard let origin = URL(string: value) else { return false }
        return origin.scheme == "https" && origin.host != nil && origin.absoluteString == value
    }
}

public enum LocalPersistenceError: Error, Equatable {
    case invalidScope
}
