import SwiftUI

@main
struct DesklinkApp: App {
    @StateObject private var directory = DesklinkDirectory()
    @AppStorage("desklink.theme") private var theme = "dark"
    @State private var target: RemoteTarget?

    var body: some Scene {
        WindowGroup {
            DesklinkHome(directory: directory, theme: $theme, target: $target)
                .preferredColorScheme(theme == "system" ? nil : theme == "light" ? .light : .dark)
                .fullScreenCover(item: $target) { target in
                    DesklinkRemoteView(target: target, directory: directory)
                }
                .task {
                    while !Task.isCancelled {
                        await directory.refresh()
                        try? await Task.sleep(nanoseconds: 6_000_000_000)
                    }
                }
        }
    }
}
