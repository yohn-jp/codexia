import Foundation

/// A reading the author registered for the work (MODULES: 作品読み辞書).
public struct RegisteredReading: Codable, Equatable, Sendable {
    public let id: String
    public let surface: String
    public let readings: [String]
    public let kind: String?

    public init(id: String, surface: String, readings: [String], kind: String? = nil) {
        self.id = id
        self.surface = surface
        self.readings = readings
        self.kind = kind
    }
}

/// The registered readings of the open work. Held in memory only, for one work and author.
public struct ReadingDictionary: Equatable, Sendable {
    public let entries: [RegisteredReading]
    /// The dictionary should be there but could not be read; completion then uses the ruby alone.
    public let isUnavailable: Bool
    /// The latest read has not answered yet; no earlier list is used meanwhile.
    public let isPending: Bool
    /// Which read of the owner produced this value.
    public private(set) var generation = 0

    public func read(_ generation: Int) -> ReadingDictionary {
        var copy = self
        copy.generation = generation
        return copy
    }

    public init(entries: [RegisteredReading]) {
        self.entries = entries
        isUnavailable = false
        isPending = false
    }

    private init(isUnavailable: Bool = false, isPending: Bool = false) {
        entries = []
        self.isUnavailable = isUnavailable
        self.isPending = isPending
    }

    public static let disabled = ReadingDictionary()
    public static let pending = ReadingDictionary(isPending: true)
    public static let unavailable = ReadingDictionary(isUnavailable: true)

    /// Reads the body of `search.readings.list`. A warning, a failure or another work's answer is unavailable.
    public static func decode(actionResult: Data, projectID: String,
                              projectVersion: Int64? = nil) -> ReadingDictionary {
        struct Result: Decodable {
            struct Snapshot: Decodable { let projectId: String; let projectVersion: Int64? }
            struct Payload: Decodable {
                let entries: [RegisteredReading]
                let warning: String?
            }
            let ok: Bool
            let snapshot: Snapshot
            let data: Payload
        }
        guard let result = try? JSONDecoder().decode(Result.self, from: actionResult),
              result.ok, result.snapshot.projectId == projectID, result.data.warning == nil,
              projectVersion == nil || result.snapshot.projectVersion == projectVersion
        else { return .unavailable }
        return ReadingDictionary(entries: result.data.entries)
    }

    /// Reads the module list of the work. Nil when it cannot be read; false while Search is not enabled.
    public static func isSearchEnabled(modules: Data) -> Bool? {
        struct Module: Decodable {
            let id: String
            let availability: String
        }
        guard let list = try? JSONDecoder().decode([Module].self, from: modules) else { return nil }
        return list.contains { $0.id == "search" && ($0.availability == "enabled-idle" || $0.availability == "active") }
    }
}
