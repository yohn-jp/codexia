// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "Codexia",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [
        .library(name: "CodexiaAPI", targets: ["CodexiaAPI"]),
        .library(name: "CodexiaTransport", targets: ["CodexiaTransport"]),
        .library(name: "CodexiaEditor", targets: ["CodexiaEditor"]),
        .library(name: "CodexiaAppCore", targets: ["CodexiaAppCore"]),
    ],
    dependencies: [
        .package(url: "https://github.com/apple/swift-openapi-generator", exact: "1.14.4"),
        .package(url: "https://github.com/apple/swift-openapi-runtime", exact: "1.13.4"),
        .package(url: "https://github.com/apple/swift-openapi-urlsession", exact: "1.4.0"),
        .package(url: "https://github.com/apple/swift-http-types", exact: "1.8.0"),
        .package(url: "https://github.com/groue/GRDB.swift", exact: "7.12.1"),
        .package(url: "https://github.com/apple/swift-crypto", exact: "5.2.0"),
    ],
    targets: [
        .target(name: "CodexiaAPI", dependencies: [
            .product(name: "OpenAPIRuntime", package: "swift-openapi-runtime"),
            .product(name: "HTTPTypes", package: "swift-http-types"),
        ], path: "CodexiaTransport/Sources/CodexiaAPI"),
        .target(name: "CodexiaTransport", dependencies: [
            "CodexiaAPI",
            .product(name: "OpenAPIRuntime", package: "swift-openapi-runtime"),
            .product(name: "OpenAPIURLSession", package: "swift-openapi-urlsession"),
            .product(name: "HTTPTypes", package: "swift-http-types"),
        ], path: "CodexiaTransport/Sources/CodexiaTransport"),
        .target(name: "CodexiaEditor", dependencies: [
            "CodexiaAPI",
            "CodexiaTransport",
            .product(name: "GRDB", package: "GRDB.swift"),
            .product(name: "Crypto", package: "swift-crypto", condition: .when(platforms: [.linux])),
        ], path: "CodexiaEditor/Sources/CodexiaEditor"),
        .target(name: "CodexiaAppCore", dependencies: [
            "CodexiaEditor",
            "CodexiaAPI",
            "CodexiaTransport",
            .product(name: "GRDB", package: "GRDB.swift"),
        ], path: "CodexiaAppCore/Sources/CodexiaAppCore"),
        .target(name: "CodexiaFixture", dependencies: [
            "CodexiaAPI",
            "CodexiaEditor",
            .product(name: "Crypto", package: "swift-crypto"),
            .product(name: "HTTPTypes", package: "swift-http-types"),
            .product(name: "OpenAPIRuntime", package: "swift-openapi-runtime"),
        ], path: "CodexiaApp/Sources", sources: ["FixtureServer.swift"]),
        .testTarget(name: "CodexiaTransportTests", dependencies: [
            "CodexiaTransport",
            "CodexiaAPI",
            .product(name: "OpenAPIRuntime", package: "swift-openapi-runtime"),
            .product(name: "OpenAPIURLSession", package: "swift-openapi-urlsession"),
            .product(name: "HTTPTypes", package: "swift-http-types"),
        ], path: "CodexiaTransport/Tests/CodexiaTransportTests"),
        .testTarget(name: "CodexiaEditorTests", dependencies: [
            "CodexiaEditor",
            "CodexiaAPI",
            "CodexiaTransport",
            .product(name: "GRDB", package: "GRDB.swift"),
            .product(name: "HTTPTypes", package: "swift-http-types"),
            .product(name: "OpenAPIRuntime", package: "swift-openapi-runtime"),
            .product(name: "Crypto", package: "swift-crypto", condition: .when(platforms: [.linux])),
        ], path: "CodexiaEditor/Tests/CodexiaEditorTests", resources: [
            .copy("Fixtures/work-completion.json"),
        ]),
        .testTarget(name: "CodexiaAppCoreTests", dependencies: [
            "CodexiaAppCore",
            "CodexiaEditor",
            "CodexiaAPI",
            "CodexiaTransport",
            .product(name: "HTTPTypes", package: "swift-http-types"),
            .product(name: "OpenAPIRuntime", package: "swift-openapi-runtime"),
        ], path: "CodexiaAppCore/Tests/CodexiaAppCoreTests"),
        .testTarget(name: "CodexiaFixtureTests", dependencies: [
            "CodexiaFixture",
            "CodexiaAPI",
            "CodexiaTransport",
            .product(name: "Crypto", package: "swift-crypto"),
        ], path: "CodexiaFixtureTests/Tests/CodexiaFixtureTests"),
    ]
)
