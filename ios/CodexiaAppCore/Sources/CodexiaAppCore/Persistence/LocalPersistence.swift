import Foundation
import GRDB
import CodexiaAPI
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
    public let serverProjectVersion: Int64?
    public let serverRevisionID: String?
    public let payload: Data
    public let searchTitle: String
    public let searchText: String

    public init(kind: LocalResourceKind, resourceID: String, generation: Int64, serverProjectVersion: Int64? = nil,
                serverRevisionID: String?, payload: Data, searchTitle: String, searchText: String) {
        self.kind = kind
        self.resourceID = resourceID
        self.generation = generation
        self.serverProjectVersion = serverProjectVersion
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
    public let serverProjectVersion: Int64?
    public let serverRevisionID: String?
    public let searchTitle: String
    public let excerpt: String
}

public struct LocalResourceCoverage: Sendable, Equatable {
    public let projectVersion: Int64
    public let outlineComplete: Bool
    public let knowledgeComplete: Bool
    public let dictionaryComplete: Bool
    public let outlineAvailable: Bool
    public let documentsAvailable: Bool
    public let knowledgeAvailable: Bool
    public let dictionaryAvailable: Bool

    public let hasCachedResources: Bool
    public var allSearchSourcesComplete: Bool { outlineComplete && knowledgeComplete && dictionaryComplete }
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
                      serverProjectVersion: Int64? = nil,
                      searchTitle: String = "", searchText: String = "") throws -> Int64 {
        try Self.validate(scope, resourceID: resourceID)
        if Self.requiresProjectVersion(kind) {
            guard let serverProjectVersion, serverProjectVersion > 0 else { throw LocalPersistenceError.invalidProjectVersion }
        } else if serverProjectVersion != nil {
            throw LocalPersistenceError.invalidProjectVersion
        }
        return try databaseQueue.write { db in
            if let serverProjectVersion {
                try Self.advanceProjectVersion(db, scope: scope, to: serverProjectVersion)
            }
            return try Self.store(db, payload, scope: scope, kind: kind, resourceID: resourceID,
                serverRevisionID: serverRevisionID, serverProjectVersion: serverProjectVersion,
                searchTitle: searchTitle, searchText: searchText)
        }
    }

    public func snapshot(scope: LocalPersistenceScope, kind: LocalResourceKind,
                         resourceID: String) throws -> LocalResourceSnapshot? {
        try Self.validate(scope, resourceID: resourceID)
        return try databaseQueue.read { db in
            guard let row = try Row.fetchOne(db, sql: """
                SELECT generation, server_revision_id, server_project_version, payload, search_title, search_text
                FROM local_resources
                WHERE author_id = ? AND api_origin = ? AND project_id = ? AND kind = ? AND resource_id = ?
                """, arguments: [scope.authorID, scope.apiOrigin, scope.projectID, kind.rawValue, resourceID]) else { return nil }
            return LocalResourceSnapshot(kind: kind, resourceID: resourceID, generation: row["generation"],
                serverProjectVersion: row["server_project_version"],
                serverRevisionID: row["server_revision_id"], payload: row["payload"],
                searchTitle: row["search_title"], searchText: row["search_text"])
        }
    }

    public func snapshots(scope: LocalPersistenceScope, kind: LocalResourceKind) throws -> [LocalResourceSnapshot] {
        try Self.validate(scope, resourceID: "_")
        return try databaseQueue.read { db in
            let rows = try Row.fetchAll(db, sql: """
                SELECT resource_id, generation, server_revision_id, server_project_version, payload, search_title, search_text
                FROM local_resources
                WHERE author_id = ? AND api_origin = ? AND project_id = ? AND kind = ?
                ORDER BY resource_id
                """, arguments: [scope.authorID, scope.apiOrigin, scope.projectID, kind.rawValue])
            return rows.map { row in
                LocalResourceSnapshot(kind: kind, resourceID: row["resource_id"], generation: row["generation"],
                    serverProjectVersion: row["server_project_version"],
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
                let coverageColumn: String?
                switch kind {
                case .outline: coverageColumn = "outline_complete"
                case .knowledge: coverageColumn = "knowledge_complete"
                case .dictionary: coverageColumn = "dictionary_complete"
                case .document, .projectList, .authorization: coverageColumn = nil
                }
                if let coverageColumn {
                    try db.execute(sql: "UPDATE local_project_versions SET \(coverageColumn) = 0\(kind == .knowledge ? ", knowledge_next_cursor = NULL" : "") WHERE author_id = ? AND api_origin = ? AND project_id = ?",
                        arguments: [scope.authorID, scope.apiOrigin, scope.projectID])
                }
            } else {
                try db.execute(sql: "DELETE FROM local_resources WHERE author_id = ? AND api_origin = ? AND project_id = ?",
                    arguments: [scope.authorID, scope.apiOrigin, scope.projectID])
                try db.execute(sql: "DELETE FROM local_search WHERE author_id = ? AND api_origin = ? AND project_id = ?",
                    arguments: [scope.authorID, scope.apiOrigin, scope.projectID])
                try db.execute(sql: "UPDATE local_project_versions SET outline_complete = 0, knowledge_complete = 0, dictionary_complete = 0, knowledge_next_cursor = NULL WHERE author_id = ? AND api_origin = ? AND project_id = ?",
                    arguments: [scope.authorID, scope.apiOrigin, scope.projectID])
            }
        }
    }

    /// Verifies the cached identity and version in one database read.
    public func confirmedProjectVersion(scope: LocalPersistenceScope) throws -> Int64? {
        try Self.validate(scope, resourceID: "_")
        return try databaseQueue.read { db in
            try Int64.fetchOne(db, sql: """
                SELECT p.server_project_version FROM local_project_versions AS p
                JOIN local_offline_owner AS o ON o.api_origin = p.api_origin AND o.author_id = p.author_id
                WHERE p.author_id = ? AND p.api_origin = ? AND p.project_id = ?
                """, arguments: [scope.authorID, scope.apiOrigin, scope.projectID])
        }
    }

    public func latestProjectVersion(scope: LocalPersistenceScope) throws -> Int64? {
        try Self.validate(scope, resourceID: "_")
        return try databaseQueue.read { db in
            try Int64.fetchOne(db, sql: """
                SELECT server_project_version FROM local_project_versions
                WHERE author_id = ? AND api_origin = ? AND project_id = ?
                """, arguments: [scope.authorID, scope.apiOrigin, scope.projectID])
        }
    }

    /// Commits fetched resources and the coverage they prove in one transaction.
    /// A continuation can only complete a knowledge scan if every preceding page was stored.
    public func storePage(scope: LocalPersistenceScope, kind: LocalResourceKind, projectVersion: Int64,
                          resources: [(resourceID: String, payload: Data, searchTitle: String, searchText: String)],
                          complete: Bool, cursor: String? = nil, nextCursor: String? = nil) throws {
        try Self.validate(scope, resourceID: "_")
        guard projectVersion > 0 else { throw LocalPersistenceError.invalidProjectVersion }
        let column: String
        switch kind {
        case .outline: column = "outline_complete"
        case .knowledge: column = "knowledge_complete"
        case .dictionary: column = "dictionary_complete"
        case .document, .projectList, .authorization: throw LocalPersistenceError.invalidProjectVersion
        }
        guard kind == .knowledge || (cursor == nil && nextCursor == nil),
              !complete || nextCursor == nil else { throw LocalPersistenceError.invalidProjectVersion }
        try databaseQueue.write { db in
            try Self.advanceProjectVersion(db, scope: scope, to: projectVersion)
            if let cursor {
                let expected = try String.fetchOne(db, sql: """
                    SELECT knowledge_next_cursor FROM local_project_versions
                    WHERE author_id = ? AND api_origin = ? AND project_id = ?
                    """, arguments: [scope.authorID, scope.apiOrigin, scope.projectID])
                guard expected == cursor else { throw LocalPersistenceError.staleProjectVersion }
            }
            for resource in resources {
                try Self.validate(scope, resourceID: resource.resourceID)
                _ = try Self.store(db, resource.payload, scope: scope, kind: kind, resourceID: resource.resourceID,
                    serverRevisionID: nil, serverProjectVersion: projectVersion,
                    searchTitle: resource.searchTitle, searchText: resource.searchText)
            }
            if kind == .knowledge {
                try db.execute(sql: """
                    UPDATE local_project_versions SET knowledge_complete = ?, knowledge_next_cursor = ?
                    WHERE author_id = ? AND api_origin = ? AND project_id = ?
                    """, arguments: [complete, nextCursor, scope.authorID, scope.apiOrigin, scope.projectID])
            } else {
                try db.execute(sql: "UPDATE local_project_versions SET \(column) = ? WHERE author_id = ? AND api_origin = ? AND project_id = ?",
                    arguments: [complete, scope.authorID, scope.apiOrigin, scope.projectID])
            }
        }
    }

    public func coverage(scope: LocalPersistenceScope) throws -> LocalResourceCoverage? {
        try Self.validate(scope, resourceID: "_")
        return try databaseQueue.read { db in
            guard let row = try Row.fetchOne(db, sql: """
                SELECT server_project_version, outline_complete, knowledge_complete, dictionary_complete
                FROM local_project_versions WHERE author_id = ? AND api_origin = ? AND project_id = ?
                """, arguments: [scope.authorID, scope.apiOrigin, scope.projectID]) else { return nil }
            let counts = try Row.fetchOne(db, sql: """
                SELECT COUNT(*) FILTER (WHERE kind = 'outline') AS outlines,
                    COUNT(*) FILTER (WHERE kind = 'document') AS documents,
                    COUNT(*) FILTER (WHERE kind = 'knowledge') AS knowledge,
                    COUNT(*) FILTER (WHERE kind = 'dictionary') AS dictionary
                FROM local_resources WHERE author_id = ? AND api_origin = ? AND project_id = ?
                """, arguments: [scope.authorID, scope.apiOrigin, scope.projectID])!
            let outlineComplete: Bool = row["outline_complete"]
            let knowledgeComplete: Bool = row["knowledge_complete"]
            let dictionaryComplete: Bool = row["dictionary_complete"]
            let outlineCount: Int64 = counts["outlines"]
            let documentCount: Int64 = counts["documents"]
            let knowledgeCount: Int64 = counts["knowledge"]
            let dictionaryCount: Int64 = counts["dictionary"]
            let outlineAvailable = outlineComplete || outlineCount > 0
            let documentsAvailable = documentCount > 0
            let knowledgeAvailable = knowledgeComplete || knowledgeCount > 0
            let dictionaryAvailable = dictionaryComplete || dictionaryCount > 0
            return LocalResourceCoverage(projectVersion: row["server_project_version"],
                outlineComplete: outlineComplete, knowledgeComplete: knowledgeComplete,
                dictionaryComplete: dictionaryComplete, outlineAvailable: outlineAvailable,
                documentsAvailable: documentsAvailable,
                knowledgeAvailable: knowledgeAvailable, dictionaryAvailable: dictionaryAvailable,
                hasCachedResources: documentsAvailable || knowledgeAvailable || dictionaryAvailable)
        }
    }

    /// Applies a server receipt to the confirmed resource row in the journal's SQLite transaction.
    /// A late receipt for an older Project Version cannot replace a newer local snapshot.
    public static func storeConfirmedDocument(in db: Database, record: DraftRecord,
                                              receipt: Components.Schemas.SaveDocumentResponse) throws {
        guard let projectVersion = receipt.projectVersion else { return }
        let scope = LocalPersistenceScope(authorID: record.authorID, apiOrigin: record.apiOrigin, projectID: record.projectID)
        try validate(scope, resourceID: record.documentID)
        if let current = try Int64.fetchOne(db, sql: """
            SELECT server_project_version FROM local_project_versions
            WHERE author_id = ? AND api_origin = ? AND project_id = ?
            """, arguments: [scope.authorID, scope.apiOrigin, scope.projectID]), Int64(projectVersion) < current {
            return
        }
        try advanceProjectVersion(db, scope: scope, to: Int64(projectVersion))
        let revision = Components.Schemas.PersistenceDocumentGetResponse.revisionPayload(
            id: receipt.revision.id, projectId: receipt.revision.projectId,
            documentId: receipt.revision.documentId,
            parentRevisionId: receipt.revision.parentRevisionId,
            markdown: receipt.revision.markdown, sha256: receipt.revision.sha256,
            authorId: receipt.revision.authorId, createdAt: receipt.revision.createdAt)
        let payload = try JSONEncoder().encode(Components.Schemas.PersistenceDocumentGetResponse(
            document: receipt.document, revision: revision, projectVersion: projectVersion))
        try store(db, payload, scope: scope, kind: .document, resourceID: record.documentID,
            serverRevisionID: receipt.revision.id, serverProjectVersion: Int64(projectVersion),
            searchTitle: receipt.document.title, searchText: receipt.revision.markdown)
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
            try db.execute(sql: "DELETE FROM local_resources WHERE api_origin = ? AND author_id = ? AND project_id = '@authorization' AND kind = 'authorization'",
                arguments: [apiOrigin, ownerID])
        }
    }

    /// Invalidates a previously confirmed offline owner before the current owner is known.
    /// Only authorization markers and permission snapshots are removed; drafts remain isolated.
    public func clearOfflineOwner(apiOrigin: String) throws {
        guard Self.validOrigin(apiOrigin) else { throw LocalPersistenceError.invalidScope }
        try databaseQueue.write { db in
            try db.execute(sql: "DELETE FROM local_offline_owner WHERE api_origin = ?", arguments: [apiOrigin])
            try db.execute(sql: "DELETE FROM local_resources WHERE api_origin = ? AND project_id = '@authorization' AND kind = 'authorization'",
                arguments: [apiOrigin])
        }
    }

    public func search(scope: LocalPersistenceScope, query: String, limit: Int = 50) throws -> [LocalSearchResult] {
        try Self.validate(scope, resourceID: "_")
        let terms = query.split(whereSeparator: \.isWhitespace).map(String.init)
        guard let first = terms.first else { return [] }
        // Trigram LIKE supports Japanese substrings. SQLite scans for short patterns; literal
        // wildcard characters use instr so that user input never acquires pattern semantics.
        let predicates = terms.map { term in
            term.contains("%") || term.contains("_")
                ? "(instr(lower(s.search_title), lower(?)) > 0 OR instr(lower(s.search_text), lower(?)) > 0)"
                : "(s.search_title LIKE ? OR s.search_text LIKE ?)"
        }.joined(separator: " AND ")
        var arguments: StatementArguments = [first, scope.authorID, scope.apiOrigin, scope.projectID]
        for term in terms {
            let value = term.contains("%") || term.contains("_") ? term : "%\(term)%"
            arguments += StatementArguments([value, value])
        }
        arguments += StatementArguments([max(1, min(limit, 100))])
        let sql = """
            SELECT s.kind, s.resource_id, s.generation, r.server_revision_id, r.server_project_version,
                s.search_title AS search_title,
                substr(s.search_text, max(1, instr(lower(s.search_text), lower(?)) - 36), 96) AS excerpt
            FROM local_search AS s
            JOIN local_resources AS r ON r.author_id = s.author_id AND r.api_origin = s.api_origin
                AND r.project_id = s.project_id AND r.kind = s.kind AND r.resource_id = s.resource_id
                AND r.generation = s.generation
            WHERE s.author_id = ? AND s.api_origin = ? AND s.project_id = ? AND \(predicates)
            LIMIT ?
            """
        let queryArguments = arguments
        func read() throws -> [LocalSearchResult] {
            try databaseQueue.read { db in
                try Row.fetchAll(db, sql: sql, arguments: queryArguments).compactMap { row in
                    guard let kind = LocalResourceKind(rawValue: row["kind"]) else { return nil }
                    return LocalSearchResult(kind: kind, resourceID: row["resource_id"], generation: row["generation"],
                        serverProjectVersion: row["server_project_version"], serverRevisionID: row["server_revision_id"],
                        searchTitle: row["search_title"], excerpt: row["excerpt"])
                }
            }
        }
        do { return try read() }
        catch {
            try rebuildSearchIndex(scope: scope)
            return try read()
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
        migrator.registerMigration("codexia-local-resources-v2") { db in
            try db.execute(sql: "ALTER TABLE local_resources ADD COLUMN server_project_version INTEGER")
            try db.execute(sql: """
                CREATE TABLE local_project_versions (
                    author_id TEXT NOT NULL,
                    api_origin TEXT NOT NULL,
                    project_id TEXT NOT NULL,
                    server_project_version INTEGER NOT NULL CHECK (server_project_version > 0),
                    outline_complete INTEGER NOT NULL DEFAULT 0 CHECK (outline_complete IN (0, 1)),
                    knowledge_complete INTEGER NOT NULL DEFAULT 0 CHECK (knowledge_complete IN (0, 1)),
                    dictionary_complete INTEGER NOT NULL DEFAULT 0 CHECK (dictionary_complete IN (0, 1)),
                    PRIMARY KEY (author_id, api_origin, project_id)
                )
                """)
        }
        migrator.registerMigration("codexia-local-resources-v3") { db in
            try db.execute(sql: "ALTER TABLE local_project_versions ADD COLUMN knowledge_next_cursor TEXT")
            try db.execute(sql: "DROP TABLE local_search")
            try db.execute(sql: """
                CREATE VIRTUAL TABLE local_search USING fts5(
                    author_id UNINDEXED, api_origin UNINDEXED, project_id UNINDEXED,
                    kind UNINDEXED, resource_id UNINDEXED, generation UNINDEXED,
                    search_title, search_text, tokenize = 'trigram'
                )
                """)
            try db.execute(sql: """
                INSERT INTO local_search(author_id, api_origin, project_id, kind, resource_id, generation, search_title, search_text)
                SELECT author_id, api_origin, project_id, kind, resource_id, generation, search_title, search_text
                FROM local_resources WHERE search_title <> '' OR search_text <> ''
                """)
        }
        try migrator.migrate(queue)
    }

    private static func store(_ db: Database, _ payload: Data, scope: LocalPersistenceScope,
                              kind: LocalResourceKind, resourceID: String, serverRevisionID: String?,
                              serverProjectVersion: Int64?, searchTitle: String, searchText: String) throws -> Int64 {
        let row = try Row.fetchOne(db, sql: """
            SELECT generation FROM local_resources
            WHERE author_id = ? AND api_origin = ? AND project_id = ? AND kind = ? AND resource_id = ?
            """, arguments: [scope.authorID, scope.apiOrigin, scope.projectID, kind.rawValue, resourceID])
        let generation: Int64 = (row?["generation"] as Int64? ?? 0) + 1
        try db.execute(sql: """
            INSERT INTO local_resources(author_id, api_origin, project_id, kind, resource_id,
                generation, server_revision_id, server_project_version, payload, search_title, search_text)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(author_id, api_origin, project_id, kind, resource_id) DO UPDATE SET
                generation = excluded.generation,
                server_revision_id = excluded.server_revision_id,
                server_project_version = excluded.server_project_version,
                payload = excluded.payload,
                search_title = excluded.search_title,
                search_text = excluded.search_text
            """, arguments: [scope.authorID, scope.apiOrigin, scope.projectID, kind.rawValue,
                resourceID, generation, serverRevisionID, serverProjectVersion, payload, searchTitle, searchText])
        try replaceSearchIndex(db, scope: scope, kind: kind, resourceID: resourceID,
            generation: generation, title: searchTitle, text: searchText)
        return generation
    }

    private static func advanceProjectVersion(_ db: Database, scope: LocalPersistenceScope, to version: Int64) throws {
        guard version > 0 else { throw LocalPersistenceError.invalidProjectVersion }
        let current = try Int64.fetchOne(db, sql: """
            SELECT server_project_version FROM local_project_versions
            WHERE author_id = ? AND api_origin = ? AND project_id = ?
            """, arguments: [scope.authorID, scope.apiOrigin, scope.projectID])
        if let current {
            guard version >= current else { throw LocalPersistenceError.staleProjectVersion }
            guard version > current else { return }
            try db.execute(sql: "DELETE FROM local_resources WHERE author_id = ? AND api_origin = ? AND project_id = ?",
                arguments: [scope.authorID, scope.apiOrigin, scope.projectID])
            try db.execute(sql: "DELETE FROM local_search WHERE author_id = ? AND api_origin = ? AND project_id = ?",
                arguments: [scope.authorID, scope.apiOrigin, scope.projectID])
            try db.execute(sql: """
                UPDATE local_project_versions SET server_project_version = ?, outline_complete = 0,
                    knowledge_complete = 0, dictionary_complete = 0, knowledge_next_cursor = NULL
                WHERE author_id = ? AND api_origin = ? AND project_id = ?
                """, arguments: [version, scope.authorID, scope.apiOrigin, scope.projectID])
        } else {
            try db.execute(sql: """
                INSERT INTO local_project_versions(author_id, api_origin, project_id, server_project_version)
                VALUES (?, ?, ?, ?)
                """, arguments: [scope.authorID, scope.apiOrigin, scope.projectID, version])
        }
    }

    private static func requiresProjectVersion(_ kind: LocalResourceKind) -> Bool {
        switch kind {
        case .outline, .document, .knowledge, .dictionary: true
        case .projectList, .authorization: false
        }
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
    case invalidProjectVersion
    case staleProjectVersion
}
