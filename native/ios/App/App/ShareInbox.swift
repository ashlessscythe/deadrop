import Foundation
import Capacitor

/// The app's web view controller (Main.storyboard): Capacitor's own, plus the plugin below.
class MainViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(ShareInboxPlugin())
        bridge?.registerPluginInstance(BackupFolderPlugin())
    }
}

/// What other apps shared to Deadrop through the share sheet (ShareExtension/ShareViewController.swift).
///
/// The extension leaves each share in a folder of the App Group's ShareInbox/, with a manifest.json written
/// last. `pending` lists the finished folders, with each copied file's path so the web code can read it
/// through Capacitor's file URL; `discard` deletes folders once the web code has taken them.
@objc(ShareInboxPlugin)
public class ShareInboxPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "ShareInboxPlugin"
    public let jsName = "ShareInbox"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "pending", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "discard", returnType: CAPPluginReturnPromise),
    ]

    static let appGroup = "group.info.tonysapps.deadrop"

    private var inbox: URL? {
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: Self.appGroup)?
            .appendingPathComponent("ShareInbox", isDirectory: true)
    }

    /// A folder name the extension made (a UUID): nothing that could point outside the inbox.
    private static func validName(_ name: String) -> Bool {
        !name.isEmpty && name.count <= 64 && name.allSatisfy { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "." } && !name.hasPrefix(".")
    }

    @objc func pending(_ call: CAPPluginCall) {
        let fm = FileManager.default
        guard let inbox, let dirs = try? fm.contentsOfDirectory(at: inbox, includingPropertiesForKeys: nil) else {
            return call.resolve(["batches": []])
        }
        var batches: [[String: Any]] = []
        for dir in dirs where Self.validName(dir.lastPathComponent) {
            guard let data = try? Data(contentsOf: dir.appendingPathComponent("manifest.json")),
                  let manifest = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  let items = manifest["items"] as? [[String: Any]] else { continue }   // still being written
            let created = manifest["created"] as? Double ?? 0
            var out: [[String: Any]] = []
            for var item in items {
                if let file = item["file"] as? String {
                    guard Self.validName(file) else { continue }
                    item["path"] = dir.appendingPathComponent(file).path
                    item.removeValue(forKey: "file")
                }
                out.append(item)
            }
            batches.append(["id": dir.lastPathComponent, "created": created, "items": out])
        }
        batches.sort { ($0["created"] as? Double ?? 0) < ($1["created"] as? Double ?? 0) }
        call.resolve(["batches": batches])
    }

    @objc func discard(_ call: CAPPluginCall) {
        guard let inbox else { return call.resolve() }
        for case let id as String in call.getArray("ids") ?? [] where Self.validName(id) {
            try? FileManager.default.removeItem(at: inbox.appendingPathComponent(id, isDirectory: true))
        }
        call.resolve()
    }
}
