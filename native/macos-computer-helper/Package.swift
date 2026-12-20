// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "TimoaAgentComputerHelper",
    platforms: [.macOS(.v13)],
    products: [
        .library(name: "TimoaAgentComputerCore", targets: ["TimoaAgentComputerCore"]),
        .executable(name: "koreagent-next-computer-helper", targets: ["TimoaAgentComputerHelper"]),
    ],
    targets: [
        .target(name: "TimoaAgentComputerCore"),
        .executableTarget(name: "TimoaAgentComputerHelper", dependencies: ["TimoaAgentComputerCore"]),
        .testTarget(name: "TimoaAgentComputerCoreTests", dependencies: ["TimoaAgentComputerCore"]),
    ]
)

