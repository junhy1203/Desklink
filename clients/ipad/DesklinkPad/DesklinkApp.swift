import UIKit

@main
final class DesklinkApp: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication, configurationForConnecting session: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: "Desklink", sessionRole: session.role)
        configuration.delegateClass = DesklinkScene.self
        return configuration
    }
}

final class DesklinkScene: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private var viewer: DesklinkViewer?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: windowScene)
        let viewer = DesklinkViewer()
        window.rootViewController = viewer
        self.viewer = viewer
        self.window = window
        window.makeKeyAndVisible()
    }

    func sceneWillResignActive(_ scene: UIScene) { viewer?.foreground(false) }
    func sceneDidBecomeActive(_ scene: UIScene) { viewer?.foreground(true) }
    func sceneDidDisconnect(_ scene: UIScene) { viewer?.tearDown() }
}
