// swift-tools-version: 6.2
import PackageDescription

#if os(Linux)
let cryptoPackages: [Package.Dependency] = [.package(url: "https://github.com/apple/swift-crypto", exact: "5.2.0")]
let cryptoProducts: [Target.Dependency] = [.product(name: "Crypto", package: "swift-crypto")]
#else
let cryptoPackages: [Package.Dependency] = []
let cryptoProducts: [Target.Dependency] = []
#endif

let package = Package(
    name: "CodexiaEditor",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [.library(name: "CodexiaEditor", targets: ["CodexiaEditor"])],
    dependencies: [
        .package(path: "../CodexiaTransport"),
        .package(url: "https://github.com/groue/GRDB.swift", exact: "7.12.1"),
    ] + cryptoPackages + [
        .package(url: "https://github.com/apple/swift-http-types", exact: "1.8.0"),
        .package(url: "https://github.com/apple/swift-openapi-runtime", exact: "1.13.4"),
    ],
    targets: [
        .target(name: "CodexiaEditor", dependencies: [
            .product(name: "CodexiaAPI", package: "CodexiaTransport"),
            .product(name: "CodexiaTransport", package: "CodexiaTransport"),
            .product(name: "GRDB", package: "GRDB.swift"),
        ] + cryptoProducts),
        .testTarget(name: "CodexiaEditorTests", dependencies: [
            "CodexiaEditor",
            .product(name: "GRDB", package: "GRDB.swift"),
            .product(name: "CodexiaAPI", package: "CodexiaTransport"),
            .product(name: "CodexiaTransport", package: "CodexiaTransport"),
            .product(name: "HTTPTypes", package: "swift-http-types"),
            .product(name: "OpenAPIRuntime", package: "swift-openapi-runtime"),
        ] + cryptoProducts, resources: [
            .copy("Fixtures/work-completion.json"),
        ]),
    ]
)
