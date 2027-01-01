// Preview only (#2553). The page has no launch arguments, so its query selects the app's own
// Debug fixture: `?scenario=<FixtureScenario>&screen=<DebugLaunch.Screen>`.
import JavaScriptKit

let previewLaunchArguments: [String] = {
    let query = JSObject.global.location.object?.search.string ?? ""
    var values: [Substring: Substring] = [:]
    for pair in query.drop(while: { $0 == "?" }).split(separator: "&") {
        let parts = pair.split(separator: "=", maxSplits: 1)
        if parts.count == 2 { values[parts[0]] = parts[1] }
    }
    var arguments = ["Codexia", "--codexia-fixture-api"]
    if let scenario = values["scenario"] { arguments += ["--fixture-scenario", String(scenario)] }
    if let screen = values["screen"] { arguments += ["--initial-screen", String(screen)] }
    return arguments
}()
