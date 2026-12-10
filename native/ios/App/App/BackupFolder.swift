import Foundation
import UIKit
import UniformTypeIdentifiers
import Capacitor

/// Automatic backups (Deadrop Pro): a folder the person picks once, and writing encrypted backups into it.
///
/// `pick` shows the Files folder picker (iCloud Drive, On My iPhone, or another provider) and returns a bookmark
/// to the chosen folder. `write` copies a finished .deadrop file from the app's cache into that folder and deletes
/// all but the newest automatic backups there (files named deadrop-auto-YYYY-MM-DD-HHMM.deadrop; nothing else).
/// The files are already encrypted by the web code (public/core/autobackup.js); nothing here sees their contents.
@objc(BackupFolderPlugin)
public class BackupFolderPlugin: CAPPlugin, CAPBridgedPlugin, UIDocumentPickerDelegate {
    public let identifier = "BackupFolderPlugin"
    public let jsName = "BackupFolder"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "pick", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "write", returnType: CAPPluginReturnPromise),
    ]

    private static let prefix = "deadrop-auto-"
    private var pickCall: CAPPluginCall?

    // The Mac app runs in the sandbox: a bookmark that outlives the app needs a security scope
    // (entitlement com.apple.security.files.bookmarks.app-scope). On iPhone a plain bookmark to a picked folder keeps access.
    #if targetEnvironment(macCatalyst)
    private static let makeOptions: URL.BookmarkCreationOptions = [.withSecurityScope]
    private static let readOptions: URL.BookmarkResolutionOptions = [.withSecurityScope]
    #else
    private static let makeOptions: URL.BookmarkCreationOptions = []
    private static let readOptions: URL.BookmarkResolutionOptions = []
    #endif

    /// A name the web code made (see autoFileName): nothing that could point outside the folder.
    private static func validName(_ name: String) -> Bool {
        name.hasPrefix(prefix) && name.hasSuffix(".deadrop") && name.count <= 64
            && name.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == ".") }
    }

    /// The file name behind an iCloud placeholder (".name.icloud" for a file not downloaded to this device).
    private static func realName(_ name: String) -> String {
        if name.hasPrefix("."), name.hasSuffix(".icloud") { return String(name.dropFirst().dropLast(7)) }
        return name
    }

    private static func label(_ url: URL) -> (String, Bool) {
        let icloud = (try? url.resourceValues(forKeys: [.isUbiquitousItemKey]))?.isUbiquitousItem == true
            || url.path.contains("/Mobile Documents/")
        let last = url.lastPathComponent
        if last == "com~apple~CloudDocs" { return ("iCloud Drive", true) }
        return (last.isEmpty ? "Folder" : last, icloud)
    }

    @objc func pick(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let vc = self.bridge?.viewController else { return call.reject("No window to show the picker in") }
            self.pickCall?.reject("cancelled")
            self.pickCall = call
            let picker = UIDocumentPickerViewController(forOpeningContentTypes: [UTType.folder])
            picker.delegate = self
            picker.allowsMultipleSelection = false
            vc.present(picker, animated: true)
        }
    }

    public func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard let call = pickCall else { return }
        pickCall = nil
        guard let url = urls.first else { return call.reject("cancelled") }
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        do {
            let mark = try url.bookmarkData(options: Self.makeOptions, includingResourceValuesForKeys: nil, relativeTo: nil)
            let (name, icloud) = Self.label(url)
            call.resolve(["name": name, "icloud": icloud, "bookmark": mark.base64EncodedString()])
        } catch {
            call.reject("Deadrop cannot keep using that folder. Choose another one.")
        }
    }

    public func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        pickCall?.reject("cancelled")
        pickCall = nil
    }

    @objc func write(_ call: CAPPluginCall) {
        guard let mark = call.getString("bookmark").flatMap({ Data(base64Encoded: $0) }),
              let source = call.getString("source").flatMap({ URL(string: $0) }), source.isFileURL,
              let name = call.getString("name"), Self.validName(name) else {
            return call.reject("Could not write the backup.")
        }
        let keep = max(1, min(50, call.getInt("keep") ?? 5))
        DispatchQueue.global(qos: .utility).async {
            var stale = false
            guard let folder = try? URL(resolvingBookmarkData: mark, options: Self.readOptions, relativeTo: nil, bookmarkDataIsStale: &stale) else {
                return call.reject("The backup folder can no longer be found. Choose it again in Settings.")
            }
            let scoped = folder.startAccessingSecurityScopedResource()
            defer { if scoped { folder.stopAccessingSecurityScopedResource() } }
            let fm = FileManager.default
            var failure: Error?
            var coordination: NSError?
            NSFileCoordinator().coordinate(writingItemAt: folder.appendingPathComponent(name), options: .forReplacing, error: &coordination) { dest in
                do {
                    if fm.fileExists(atPath: dest.path) { try fm.removeItem(at: dest) }
                    try fm.copyItem(at: source, to: dest)
                } catch { failure = error }
            }
            if coordination != nil || failure != nil {
                return call.reject(scoped ? "Could not write the backup to its folder. Check that there is space, or choose the folder again."
                                          : "Deadrop can no longer use the backup folder. Choose it again in Settings.")
            }
            // Keep the newest `keep` automatic backups; names sort by date. Other files in the folder are left alone.
            if let names = try? fm.contentsOfDirectory(atPath: folder.path) {
                let ours = names.filter { Self.validName(Self.realName($0)) }.sorted { Self.realName($0) > Self.realName($1) }
                for old in ours.dropFirst(keep) {
                    NSFileCoordinator().coordinate(writingItemAt: folder.appendingPathComponent(old), options: .forDeleting, error: nil) { url in
                        try? fm.removeItem(at: url)
                    }
                }
            }
            var result: [String: Any] = [:]
            if stale, let fresh = try? folder.bookmarkData(options: Self.makeOptions, includingResourceValuesForKeys: nil, relativeTo: nil) {
                result["bookmark"] = fresh.base64EncodedString()
            }
            call.resolve(result)
        }
    }
}
