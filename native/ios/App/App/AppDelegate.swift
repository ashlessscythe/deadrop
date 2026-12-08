import UIKit
import Capacitor

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        // Override point for customization after application launch.
        return true
    }

    func applicationWillResignActive(_ application: UIApplication) {
        // Sent when the application is about to move from active to inactive state. This can occur for certain types of temporary interruptions (such as an incoming phone call or SMS message) or when the user quits the application and it begins the transition to the background state.
        // Use this method to pause ongoing tasks, disable timers, and invalidate graphics rendering callbacks. Games should use this method to pause the game.
    }

    private var hangUpTask: UIBackgroundTaskIdentifier = .invalid

    func applicationDidEnterBackground(_ application: UIApplication) {
        // Stay awake a few seconds so the web app can close its relay connection cleanly. The relay then
        // knows straight away that the app is gone and sends an alert for the next message without waiting.
        if hangUpTask != .invalid { return }
        hangUpTask = application.beginBackgroundTask(withName: "deadrop-hang-up") { [weak self] in self?.endHangUp(application) }
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in self?.endHangUp(application) }
    }

    private func endHangUp(_ application: UIApplication) {
        guard hangUpTask != .invalid else { return }
        application.endBackgroundTask(hangUpTask)
        hangUpTask = .invalid
    }

    func applicationWillEnterForeground(_ application: UIApplication) {
        // Called as part of the transition from the background to the active state; here you can undo many of the changes made on entering the background.
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        // Restart any tasks that were paused (or not yet started) while the application was inactive. If the application was previously in the background, optionally refresh the user interface.
        #if targetEnvironment(macCatalyst)
        shapeMacWindow()
        #endif
    }

    #if targetEnvironment(macCatalyst)
    private var macWindowShaped = false

    /// Mac: a window that opens at a comfortable chat size and cannot be squeezed below a phone-sized layout.
    private func shapeMacWindow() {
        guard !macWindowShaped, let scene = window?.windowScene else { return }
        macWindowShaped = true
        scene.title = "Deadrop"
        scene.sizeRestrictions?.minimumSize = CGSize(width: 380, height: 560)
        scene.sizeRestrictions?.maximumSize = CGSize(width: 10000, height: 10000)
        if scene.coordinateSpace.bounds.width < 600 || scene.coordinateSpace.bounds.height < 600 {
            if #available(macCatalyst 16.0, *) {
                scene.requestGeometryUpdate(.Mac(systemFrame: CGRect(x: 120, y: 80, width: 1100, height: 760)))
            }
        }
    }
    #endif

    func applicationWillTerminate(_ application: UIApplication) {
        // Called when the application is about to terminate. Save data if appropriate. See also applicationDidEnterBackground:.
    }

    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        // Called when the app was launched with a url. Feel free to add additional processing here,
        // but if you want the App API to support tracking app url opens, make sure to keep this call
        return ApplicationDelegateProxy.shared.application(app, open: url, options: options)
    }

    func application(_ application: UIApplication, continue userActivity: NSUserActivity, restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void) -> Bool {
        // Called when the app was launched with an activity, including Universal Links.
        // Feel free to add additional processing here, but if you want the App API to support
        // tracking app url opens, make sure to keep this call
        return ApplicationDelegateProxy.shared.application(application, continue: userActivity, restorationHandler: restorationHandler)
    }

    // Push: hand the APNs device token to the Firebase Messaging plugin, which swaps it for an FCM token.
    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        NotificationCenter.default.post(name: .capacitorDidRegisterForRemoteNotifications, object: deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        NotificationCenter.default.post(name: .capacitorDidFailToRegisterForRemoteNotifications, object: error)
    }

}
