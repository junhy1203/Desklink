import SwiftUI

@main
struct DesklinkApp: App {
    @StateObject private var directory = DesklinkDirectory()
    @AppStorage("desklink.theme") private var theme = "dark"
    @State private var target: RemoteTarget?

    var body: some Scene {
        WindowGroup {
            #if DEBUG && targetEnvironment(simulator)
            if ProcessInfo.processInfo.arguments.contains("-desklink-loopback") {
                DesklinkRemoteView(target: .simulatorLoopback, directory: directory, close: {}, lockMouse: { _ in })
            } else {
                dashboard
            }
            #else
            dashboard
            #endif
        }
    }

    private var dashboard: some View {
        DesklinkHome(directory: directory, theme: $theme, target: $target)
                .preferredColorScheme(theme == "system" ? nil : theme == "light" ? .light : .dark)
                .background(RemotePresentation(target: $target, directory: directory))
                .task {
                    while !Task.isCancelled {
                        await directory.refresh()
                        try? await Task.sleep(nanoseconds: 6_000_000_000)
                    }
                }
    }
}

private final class RemoteController: UIHostingController<DesklinkRemoteView> {
    var lockMouse = false {
        didSet { if oldValue != lockMouse { setNeedsUpdateOfPrefersPointerLocked() } }
    }
    override var prefersPointerLocked: Bool { lockMouse }
}

// UIKit queries the presented full-screen controller for the game pointer lock.
private struct RemotePresentation: UIViewControllerRepresentable {
    @Binding var target: RemoteTarget?
    let directory: DesklinkDirectory

    func makeUIViewController(context: Context) -> UIViewController { UIViewController() }

    func updateUIViewController(_ presenter: UIViewController, context: Context) {
        guard let target else {
            if presenter.presentedViewController is RemoteController {
                presenter.dismiss(animated: true)
            }
            return
        }
        guard presenter.presentedViewController == nil, presenter.viewIfLoaded?.window != nil else { return }
        let view = DesklinkRemoteView(target: target, directory: directory,
                                      close: { self.target = nil },
                                      lockMouse: { [weak presenter] lock in
            (presenter?.presentedViewController as? RemoteController)?.lockMouse = lock
        })
        let controller = RemoteController(rootView: view)
        controller.modalPresentationStyle = .fullScreen
        presenter.present(controller, animated: true)
    }
}
