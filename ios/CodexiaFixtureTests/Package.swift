// swift-tools-version: 6.2
import PackageDescription

// scripts/ios/test-fixture.sh がこのpackageと FixtureServer.swift を作業場所へコピーして実行する。
// Sources はcommitしない。固定依存は Transport / Editor と同じ版にする。
let ios = Context.environment["CODEXIA_IOS_ROOT"] ?? ".."

let package = Package(
    name: "CodexiaFixtureTests",
    platforms: [.iOS(.v17), .macOS(.v14)],
    dependencies: [
        .package(path: "\(ios)/CodexiaTransport"),
        .package(path: "\(ios)/CodexiaEditor"),
        .package(url: "https://github.com/apple/swift-crypto", exact: "5.2.0"),
        .package(url: "https://github.com/apple/swift-http-types", exact: "1.8.0"),
        .package(url: "https://github.com/apple/swift-openapi-runtime", exact: "1.13.4"),
    ],
    targets: [
        .target(name: "CodexiaFixture", dependencies: [
            .product(name: "CodexiaAPI", package: "CodexiaTransport"),
            .product(name: "CodexiaEditor", package: "CodexiaEditor"),
            .product(name: "Crypto", package: "swift-crypto"),
            .product(name: "HTTPTypes", package: "swift-http-types"),
            .product(name: "OpenAPIRuntime", package: "swift-openapi-runtime"),
        ]),
        .testTarget(name: "CodexiaFixtureTests", dependencies: [
            "CodexiaFixture",
            .product(name: "CodexiaAPI", package: "CodexiaTransport"),
            .product(name: "CodexiaTransport", package: "CodexiaTransport"),
            .product(name: "Crypto", package: "swift-crypto"),
        ]),
    ]
)
