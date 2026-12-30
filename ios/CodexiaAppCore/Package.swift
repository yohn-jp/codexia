// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "CodexiaAppCore",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [.library(name: "CodexiaAppCore", targets: ["CodexiaAppCore"])],
    dependencies: [
        .package(path: "../CodexiaEditor"),
        .package(path: "../CodexiaTransport"),
        .package(url: "https://github.com/groue/GRDB.swift", exact: "7.12.1"),
        .package(url: "https://github.com/apple/swift-http-types", exact: "1.8.0"),
        .package(url: "https://github.com/apple/swift-openapi-runtime", exact: "1.13.4"),
    ],
    targets: [
        .target(name: "CodexiaAppCore", dependencies: [
            .product(name: "CodexiaEditor", package: "CodexiaEditor"),
            .product(name: "CodexiaAPI", package: "CodexiaTransport"),
            .product(name: "CodexiaTransport", package: "CodexiaTransport"),
            .product(name: "GRDB", package: "GRDB.swift"),
        ]),
        .testTarget(name: "CodexiaAppCoreTests", dependencies: [
            "CodexiaAppCore",
            .product(name: "CodexiaEditor", package: "CodexiaEditor"),
            .product(name: "CodexiaAPI", package: "CodexiaTransport"),
            .product(name: "CodexiaTransport", package: "CodexiaTransport"),
            .product(name: "HTTPTypes", package: "swift-http-types"),
            .product(name: "OpenAPIRuntime", package: "swift-openapi-runtime"),
        ]),
    ]
)
