import AppKit
import Foundation
import WebKit

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var statusItem: NSStatusItem!
    private var serverProcess: Process?
    private var startedServerByApp = false
    private var bootstrapProcess: Process?
    private var preparing = false
    private var startupLog = ""
    private var startupFailed = false

    private let port: Int = {
        if let raw = ProcessInfo.processInfo.environment["AGENT_BOARD_PORT"], let p = Int(raw), p > 0 { return p }
        return 18765
    }()

    private var baseURLString: String { "http://127.0.0.1:\(port)" }
    private var boardDir: String {
        let fm = FileManager.default
        if let envDir = ProcessInfo.processInfo.environment["AGENT_BOARD_DIR"], !envDir.isEmpty { return envDir }
        if let plistDir = Bundle.main.object(forInfoDictionaryKey: "AgentBoardDir") as? String,
           !plistDir.isEmpty,
           fm.fileExists(atPath: plistDir + "/server.mjs") {
            return plistDir
        }
        if let resPath = Bundle.main.resourcePath {
            let bundled = resPath + "/board"
            if fm.fileExists(atPath: bundled + "/server.mjs") { return bundled }
        }
        return NSHomeDirectory() + "/.gemini/antigravity/scratch/agent-board"
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMainMenu()
        setupStatusItem()
        setupWindow()
        NSApp.setActivationPolicy(.regular)

        ensureServerAndLoad()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showMainWindow()
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        if let proc = bootstrapProcess, proc.isRunning { proc.terminate() }
        if startedServerByApp, let proc = serverProcess, proc.isRunning {
            proc.terminate()
        }
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        // 点关闭按钮时收起到托盘，不退出后台服务
        sender.orderOut(nil)
        return false
    }

    // MARK: - UI Setup
    private func setupMainMenu() {
        let mainMenu = NSMenu()
        let appItem = NSMenuItem()
        mainMenu.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(NSMenuItem(title: "显示看板", action: #selector(showMainWindow), keyEquivalent: "0"))
        appMenu.addItem(NSMenuItem(title: "刷新页面", action: #selector(reloadBoard), keyEquivalent: "r"))
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(NSMenuItem(title: "隐藏窗口", action: #selector(hideMainWindow), keyEquivalent: "w"))
        appMenu.addItem(NSMenuItem(title: "退出 Agent Board", action: #selector(quitApp), keyEquivalent: "q"))
        appItem.submenu = appMenu
        NSApp.mainMenu = mainMenu
    }

    private func setupStatusItem() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let button = statusItem.button {
            button.image = makeStatusIcon()
            button.toolTip = "Agent Board · 多 Agent 实时监控"
        }
        let menu = NSMenu()
        menu.addItem(NSMenuItem(title: "显示 / 隐藏看板", action: #selector(toggleWindow), keyEquivalent: ""))
        menu.addItem(NSMenuItem(title: "重新加载", action: #selector(reloadBoard), keyEquivalent: ""))
        menu.addItem(NSMenuItem(title: "在默认浏览器打开", action: #selector(openInBrowser), keyEquivalent: ""))
        menu.addItem(NSMenuItem.separator())
        menu.addItem(NSMenuItem(title: "退出 Agent Board", action: #selector(quitApp), keyEquivalent: ""))
        statusItem.menu = menu
    }

    private func makeStatusIcon() -> NSImage {
        let size = NSSize(width: 18, height: 18)
        let img = NSImage(size: size, flipped: false) { _ in
            NSColor.labelColor.setStroke()
            let outer = NSBezierPath(roundedRect: NSRect(x: 2, y: 2.5, width: 14, height: 13), xRadius: 2.5, yRadius: 2.5)
            outer.lineWidth = 1.5
            outer.stroke()

            let hLine = NSBezierPath()
            hLine.move(to: NSPoint(x: 2, y: 11))
            hLine.line(to: NSPoint(x: 16, y: 11))
            hLine.move(to: NSPoint(x: 7.5, y: 2.5))
            hLine.line(to: NSPoint(x: 7.5, y: 11))
            hLine.lineWidth = 1.3
            hLine.stroke()
            return true
        }
        img.isTemplate = true
        return img
    }

    private func setupWindow() {
        let rect = NSRect(x: 0, y: 0, width: 1320, height: 840)
        window = NSWindow(
            contentRect: rect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "Agent Board"
        window.titleVisibility = .visible
        window.titlebarAppearsTransparent = false
        window.isMovableByWindowBackground = true
        window.backgroundColor = NSColor(calibratedRed: 0.04, green: 0.06, blue: 0.10, alpha: 1.0)
        window.appearance = NSAppearance(named: .darkAqua)
        window.minSize = NSSize(width: 420, height: 520)
        window.center()
        window.setFrameAutosaveName("AgentBoardMainWindow")
        window.delegate = self

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        webView = WKWebView(frame: rect, configuration: config)
        webView.navigationDelegate = self
        webView.setValue(false, forKey: "drawsBackground")
        window.contentView = webView
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    // MARK: - Actions
    @objc private func showMainWindow() {
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    @objc private func hideMainWindow() {
        window.orderOut(nil)
    }

    @objc private func toggleWindow() {
        if window.isVisible && window.isKeyWindow {
            hideMainWindow()
        } else {
            showMainWindow()
        }
    }

    @objc private func reloadBoard() {
        if preparing { return }
        if webView.url == nil || webView.url?.isFileURL == true {
            ensureServerAndLoad()
        } else {
            webView.reload()
        }
    }

    @objc private func openInBrowser() {
        if let url = URL(string: baseURLString) {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func quitApp() {
        NSApp.terminate(nil)
    }

    // MARK: - Server Lifecycle
    private func ensureServerAndLoad() {
        guard !preparing else { return }
        preparing = true
        startupLog = ""
        startupFailed = false
        let page = URL(fileURLWithPath: boardDir + "/runtime/startup.html")
        if FileManager.default.fileExists(atPath: page.path) {
            webView.loadFileURL(page, allowingReadAccessTo: page.deletingLastPathComponent())
        }
        checkHealth { [weak self] alive in
            guard let self else { return }
            if alive {
                self.preparing = false
                self.loadBoard(splash: true)
                return
            }
            self.startLocalServer { started in
                guard started else {
                    self.failStartup("[失败] 无法准备运行环境，请检查上方日志后重试。")
                    return
                }
                self.appendStartup("[启动] 正在启动本地服务…\n")
                self.waitForServer(attempts: 80) { ready in
                    self.preparing = false
                    if ready { self.loadBoard(splash: true) }
                    else { self.failStartup("[失败] 服务启动超时，请查看 ~/Library/Logs/agent-board/desktop-server.log 后重试。") }
                }
            }
        }
    }

    private func appendStartup(_ text: String) {
        startupLog += text
        if startupLog.count > 24000 { startupLog = String(startupLog.suffix(24000)) }
        renderStartup()
    }

    private func renderStartup() {
        guard webView.url?.isFileURL == true,
              let data = try? JSONEncoder().encode(startupLog),
              let encoded = String(data: data, encoding: .utf8) else { return }
        webView.evaluateJavaScript("window.updateStartup?.(\(encoded), \(startupFailed ? "true" : "false"))", completionHandler: nil)
    }

    private func failStartup(_ text: String) {
        preparing = false
        startupFailed = true
        appendStartup(text)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if webView.url?.isFileURL == true { renderStartup() }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if navigationAction.request.url?.scheme == "agentboard" {
            decisionHandler(.cancel)
            if webView.url?.isFileURL == true && navigationAction.request.url?.host == "retry" { ensureServerAndLoad() }
            return
        }
        decisionHandler(.allow)
    }

    private func checkHealth(completion: @escaping (Bool) -> Void) {
        guard let url = URL(string: "\(baseURLString)/api/health") else {
            completion(false)
            return
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 0.8)
        req.httpMethod = "GET"
        URLSession.shared.dataTask(with: req) { _, response, error in
            let ok = (error == nil) && ((response as? HTTPURLResponse)?.statusCode == 200)
            DispatchQueue.main.async { completion(ok) }
        }.resume()
    }

    private func startLocalServer(completion: @escaping (Bool) -> Void) {
        let serverScript = boardDir + "/server.mjs"
        let bootstrapScript = boardDir + "/runtime/ensure-node.sh"
        guard FileManager.default.fileExists(atPath: serverScript),
              FileManager.default.fileExists(atPath: bootstrapScript) else {
            appendStartup("[失败] 安装包缺少服务文件，请重新下载完整安装包。\n")
            completion(false)
            return
        }
        let logDir = NSHomeDirectory() + "/Library/Logs/agent-board"
        try? FileManager.default.createDirectory(atPath: logDir, withIntermediateDirectories: true)
        let logPath = logDir + "/desktop-server.log"
        if !FileManager.default.fileExists(atPath: logPath) {
            FileManager.default.createFile(atPath: logPath, contents: nil)
        }
        let handle = FileHandle(forWritingAtPath: logPath)
        handle?.seekToEndOfFile()
        let bootstrap = Process()
        bootstrap.executableURL = URL(fileURLWithPath: "/bin/bash")
        bootstrap.arguments = [bootstrapScript]
        bootstrap.currentDirectoryURL = URL(fileURLWithPath: boardDir)
        let output = Pipe(), progress = Pipe()
        bootstrap.standardOutput = output
        bootstrap.standardError = progress
        progress.fileHandleForReading.readabilityHandler = { [weak self] file in
            let data = file.availableData
            guard !data.isEmpty else { return }
            DispatchQueue.main.async { self?.appendStartup(String(decoding: data, as: UTF8.self)) }
        }
        do { try bootstrap.run(); bootstrapProcess = bootstrap }
        catch { appendStartup("[失败] 无法运行环境检查：\(error.localizedDescription)\n"); completion(false); return }
        // 下载可能需要数分钟，始终在后台读取，主窗口保持响应并实时显示进度。
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let data = output.fileHandleForReading.readDataToEndOfFile()
            bootstrap.waitUntilExit()
            progress.fileHandleForReading.readabilityHandler = nil
            let remaining = progress.fileHandleForReading.readDataToEndOfFile()
            let nodeBin = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
            DispatchQueue.main.async {
                guard let self else { return }
                self.bootstrapProcess = nil
                if !remaining.isEmpty { self.appendStartup(String(decoding: remaining, as: UTF8.self)) }
                guard bootstrap.terminationStatus == 0, FileManager.default.isExecutableFile(atPath: nodeBin) else { completion(false); return }
                let proc = Process()
                proc.executableURL = URL(fileURLWithPath: nodeBin)
                proc.arguments = [serverScript]
                proc.currentDirectoryURL = URL(fileURLWithPath: self.boardDir)
                var env = ProcessInfo.processInfo.environment
                env["AGENT_BOARD_PORT"] = String(self.port)
                env["AGENT_BOARD_NODE"] = nodeBin
                env["PATH"] = (nodeBin as NSString).deletingLastPathComponent + ":" + (env["PATH"] ?? "/usr/bin:/bin")
                proc.environment = env
                if let handle { proc.standardOutput = handle; proc.standardError = handle }
                do {
                    try proc.run()
                    self.serverProcess = proc
                    self.startedServerByApp = true
                    completion(true)
                } catch { self.appendStartup("[失败] 服务启动失败：\(error.localizedDescription)\n"); completion(false) }
            }
        }
    }

    private func waitForServer(attempts: Int, completion: @escaping (Bool) -> Void) {
        if attempts <= 0 {
            completion(false)
            return
        }
        checkHealth { [weak self] alive in
            if alive {
                completion(true)
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                    self?.waitForServer(attempts: attempts - 1, completion: completion)
                }
            }
        }
    }

    private func loadBoard(splash: Bool) {
        let target = splash ? "\(baseURLString)/?splash=1" : baseURLString
        if let url = URL(string: target) {
            webView.load(URLRequest(url: url))
        }
    }


}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.run()
