import UIKit
import UniformTypeIdentifiers

/// Deadrop in the share sheet. It never sends anything itself: the keys live in the app.
///
/// It copies what was shared (photos, videos, files, a link, text) into the App Group, in a folder of its own
/// under ShareInbox/ with a manifest.json written last, then opens Deadrop (deadrop://share). The app reads
/// the folder (App/ShareInbox.swift), asks which chat to send it to, and deletes the folder.
/// If Deadrop cannot be opened from here, the person is told to open it; the app checks the inbox whenever it
/// comes to the front. Folders nobody picked up are deleted after a day.
@objc(ShareViewController)
final class ShareViewController: UIViewController {
    static let appGroup = "group.info.tonysapps.deadrop"
    static let maxItems = 10

    private let spinner = UIActivityIndicatorView(style: .large)
    private let label = UILabel()
    private let doneButton = UIButton(type: .system)

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        label.text = "Getting it ready…"
        label.font = .preferredFont(forTextStyle: .body)
        label.textAlignment = .center
        label.numberOfLines = 0
        doneButton.setTitle("Done", for: .normal)
        doneButton.titleLabel?.font = .preferredFont(forTextStyle: .headline)
        doneButton.isHidden = true
        doneButton.addTarget(self, action: #selector(finish), for: .touchUpInside)
        spinner.startAnimating()
        let stack = UIStackView(arrangedSubviews: [spinner, label, doneButton])
        stack.axis = .vertical
        stack.spacing = 16
        stack.alignment = .center
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            stack.leadingAnchor.constraint(greaterThanOrEqualTo: view.layoutMarginsGuide.leadingAnchor),
            stack.trailingAnchor.constraint(lessThanOrEqualTo: view.layoutMarginsGuide.trailingAnchor),
        ])
        preferredContentSize = CGSize(width: 420, height: 260)
        Task { await run() }
    }

    @objc private func finish() {
        extensionContext?.completeRequest(returningItems: nil)
    }

    private func show(_ text: String) {
        spinner.stopAnimating()
        spinner.isHidden = true
        label.text = text
        doneButton.isHidden = false
    }

    @MainActor
    private func run() async {
        guard let root = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: Self.appGroup) else {
            return show("Deadrop could not take this. Open Deadrop and send it from there.")
        }
        let inbox = root.appendingPathComponent("ShareInbox", isDirectory: true)
        Inbox.sweep(inbox)
        let dir = inbox.appendingPathComponent(UUID().uuidString, isDirectory: true)
        do { try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true) } catch {
            return show("Deadrop could not take this. Open Deadrop and send it from there.")
        }

        let providers = (extensionContext?.inputItems as? [NSExtensionItem] ?? []).flatMap { $0.attachments ?? [] }
        var items: [[String: Any]] = []
        for provider in providers.prefix(Self.maxItems) {
            if let item = await Inbox.take(provider, into: dir, index: items.count) { items.append(item) }
        }
        if items.isEmpty {
            try? FileManager.default.removeItem(at: dir)
            return show("Deadrop can send photos, videos, files, links and text. This could not be read.")
        }
        // Written last: the app only picks up folders that have it, so it never sees half a share.
        let manifest: [String: Any] = ["created": Date().timeIntervalSince1970, "items": items]
        do {
            let data = try JSONSerialization.data(withJSONObject: manifest)
            try data.write(to: dir.appendingPathComponent("manifest.json"), options: .atomic)
        } catch {
            try? FileManager.default.removeItem(at: dir)
            return show("Deadrop could not take this. Open Deadrop and send it from there.")
        }

        openApp(URL(string: "deadrop://share")!) { [weak self] opened in
            if opened { self?.finish() } else { self?.show("Open Deadrop to choose who to send it to.") }
        }
    }

    // MARK: - Opening Deadrop

    /// Extensions cannot call UIApplication.shared, so this walks the responder chain to the extension's
    /// application object and asks it to open the URL, reporting whether it did.
    private func openApp(_ url: URL, _ completion: @escaping (Bool) -> Void) {
        let selector = NSSelectorFromString("openURL:options:completionHandler:")
        var responder: UIResponder? = self
        while let current = responder {
            if current is UIApplication, current.responds(to: selector) {
                typealias Open = @convention(c) (AnyObject, Selector, NSURL, NSDictionary, AnyObject?) -> Void
                let open = unsafeBitCast(current.method(for: selector), to: Open.self)
                let handler: @convention(block) (Bool) -> Void = { ok in DispatchQueue.main.async { completion(ok) } }
                open(current, selector, url as NSURL, NSDictionary(), unsafeBitCast(handler, to: AnyObject.self))
                return
            }
            responder = current.next
        }
        completion(false)
    }
}

/// Reading what was shared and copying it into the inbox. Not tied to the main thread: the item providers
/// call back on their own queues.
enum Inbox {
    /// The largest file Deadrop sends (MAX_FILE in public/core/files.js). Bigger files are not copied.
    static let maxFile = 50 * 1024 * 1024

    /// One shared thing as a manifest entry: ["kind": "text", "text": …] or
    /// ["kind": "file", "name": …, "type": …, "size": …, "file": the copy's name in the folder], or
    /// ["kind": "file", "name": …, "size": …, "tooBig": true] for a file over the limit (not copied).
    static func take(_ p: NSItemProvider, into dir: URL, index: Int) async -> [String: Any]? {
        let types = p.registeredTypeIdentifiers.compactMap { UTType($0) }
        // Photos, videos, sound and PDFs first: their providers often offer a URL or text as well.
        if let t = types.first(where: { $0.conforms(to: .image) }) { return await image(p, t, dir, index) }
        if let t = types.first(where: { $0.conforms(to: .audiovisualContent) || $0.conforms(to: .pdf) }) { return await file(p, t, dir, index) }
        if types.contains(where: { $0.conforms(to: .url) }) {
            if let url = await loadItem(p, UTType.url) as? URL {
                if !url.isFileURL { return ["kind": "text", "text": url.absoluteString] }
                return copy(url, name: url.lastPathComponent, type: UTType(filenameExtension: url.pathExtension), dir, index)
            }
        }
        if types.contains(where: { $0.conforms(to: .plainText) }) {
            let item = await loadItem(p, UTType.plainText)
            let text = (item as? String) ?? (item as? Data).flatMap { String(data: $0, encoding: .utf8) } ?? ""
            if !text.isEmpty { return ["kind": "text", "text": text] }
        }
        if let t = types.first(where: { $0.conforms(to: .data) && !$0.conforms(to: .text) }) { return await file(p, t, dir, index) }
        return nil
    }

    static func loadItem(_ p: NSItemProvider, _ type: UTType) async -> NSSecureCoding? {
        await withCheckedContinuation { done in
            p.loadItem(forTypeIdentifier: type.identifier, options: nil) { item, _ in done.resume(returning: item) }
        }
    }

    /// Copies the provider's file into the folder. The file it hands over only exists during the callback.
    static func file(_ p: NSItemProvider, _ type: UTType, _ dir: URL, _ index: Int) async -> [String: Any]? {
        await withCheckedContinuation { done in
            p.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, _ in
                guard let url else { return done.resume(returning: nil) }
                done.resume(returning: copy(url, name: p.suggestedName ?? url.lastPathComponent, type: type, dir, index))
            }
        }
    }

    /// Photos the app can show (JPEG, PNG, GIF, WebP) are copied as they are; others (HEIC from the camera,
    /// TIFF…) are turned into JPEG, which the app and the person receiving it can both show.
    static func image(_ p: NSItemProvider, _ type: UTType, _ dir: URL, _ index: Int) async -> [String: Any]? {
        let shown: [UTType] = [.jpeg, .png, .gif, .webP]
        if shown.contains(where: { type.conforms(to: $0) }) { return await file(p, type, dir, index) }
        return await withCheckedContinuation { done in
            p.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, _ in
                guard let url else { return done.resume(returning: nil) }
                guard let image = UIImage(contentsOfFile: url.path), let jpeg = image.jpegData(compressionQuality: 0.9) else {
                    return done.resume(returning: copy(url, name: p.suggestedName ?? url.lastPathComponent, type: type, dir, index))
                }
                let base = ((p.suggestedName ?? url.lastPathComponent) as NSString).deletingPathExtension
                let stored = "\(index).jpg"
                do { try jpeg.write(to: dir.appendingPathComponent(stored)) } catch { return done.resume(returning: nil) }
                done.resume(returning: ["kind": "file", "name": (base.isEmpty ? "photo" : base) + ".jpg", "type": "image/jpeg", "size": jpeg.count, "file": stored])
            }
        }
    }

    static func copy(_ url: URL, name: String, type: UTType?, _ dir: URL, _ index: Int) -> [String: Any]? {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        let type = type ?? UTType(filenameExtension: url.pathExtension)
        var name = name.isEmpty ? "file" : name
        if (name as NSString).pathExtension.isEmpty, let ext = type?.preferredFilenameExtension ?? (url.pathExtension.isEmpty ? nil : url.pathExtension) {
            name += "." + ext
        }
        if size > maxFile { return ["kind": "file", "name": name, "size": size, "tooBig": true] }
        // Stored under a plain name; the real one goes in the manifest.
        let ext = (name as NSString).pathExtension.filter { $0.isLetter || $0.isNumber }.prefix(10)
        let stored = ext.isEmpty ? "\(index)" : "\(index).\(ext)"
        do { try FileManager.default.copyItem(at: url, to: dir.appendingPathComponent(stored)) } catch { return nil }
        return ["kind": "file", "name": name, "type": type?.preferredMIMEType ?? "application/octet-stream", "size": size, "file": stored]
    }

    /// Deletes shares nobody picked up within a day, and folders left without a manifest.
    static func sweep(_ inbox: URL) {
        let fm = FileManager.default
        guard let dirs = try? fm.contentsOfDirectory(at: inbox, includingPropertiesForKeys: [.creationDateKey]) else { return }
        let cutoff = Date().addingTimeInterval(-24 * 3600)
        for dir in dirs {
            let created = (try? dir.resourceValues(forKeys: [.creationDateKey]).creationDate) ?? .distantPast
            if created < cutoff { try? fm.removeItem(at: dir) }
        }
    }
}
