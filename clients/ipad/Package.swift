// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "DesklinkPolicyChecks",
    platforms: [.macOS(.v13)],
    targets: [
        .target(
            name: "DesklinkPolicy",
            path: "DesklinkPad",
            exclude: [
                "Assets.xcassets", "DesklinkApp.swift", "DesklinkDirectory.swift",
                "DesklinkHome.swift", "DesklinkRemoteView.swift", "Info.plist",
                "PrivacyInfo.xcprivacy", "RemoteSession.swift"
            ],
            sources: ["DesklinkPolicy.swift"]
        ),
        .testTarget(name: "DesklinkPolicyTests", dependencies: ["DesklinkPolicy"], path: "Tests")
    ]
)
