import Foundation

/// A reading the author registered for the work (MODULES: 作品読み辞書).
public struct RegisteredReading: Decodable, Equatable, Sendable {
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

    public init(entries: [RegisteredReading]) {
        self.entries = entries
        isUnavailable = false
    }

    private init(isUnavailable: Bool) {
        entries = []
        self.isUnavailable = isUnavailable
    }

    public static let disabled = ReadingDictionary(isUnavailable: false)
    public static let unavailable = ReadingDictionary(isUnavailable: true)

    /// Reads the body of `search.readings.list`. A warning, a failure or another work's answer is unavailable.
    public static func decode(actionResult: Data, projectID: String) -> ReadingDictionary {
        struct Result: Decodable {
            struct Snapshot: Decodable { let projectId: String }
            struct Payload: Decodable {
                let entries: [RegisteredReading]
                let warning: String?
            }
            let ok: Bool
            let snapshot: Snapshot
            let data: Payload
        }
        guard let result = try? JSONDecoder().decode(Result.self, from: actionResult),
              result.ok, result.snapshot.projectId == projectID, result.data.warning == nil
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
