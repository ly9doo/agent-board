import AppKit
import Foundation
import WebKit

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var statusItem: NSStatusItem!
    private var serverProcess: Process?
    private var startedServerByApp = false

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
        if webView.url == nil {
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
        checkHealth { [weak self] alive in
            guard let self else { return }
            if alive {
                self.loadBoard(splash: true)
                return
            }
            self.startLocalServer()
            self.waitForServer(attempts: 32) { ready in
                if ready {
                    self.loadBoard(splash: true)
                } else {
                    self.showErrorPage()
                }
            }
        }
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

    private func startLocalServer() {
        let nodeCandidates = [
            ProcessInfo.processInfo.environment["AGENT_BOARD_NODE"] ?? "",
            NSHomeDirectory() + "/.local/bin/node",
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node"
        ]
        guard let nodeBin = nodeCandidates.first(where: { !$0.isEmpty && FileManager.default.isExecutableFile(atPath: $0) }) else {
            return
        }
        let serverScript = boardDir + "/server.mjs"
        guard FileManager.default.fileExists(atPath: serverScript) else { return }

        let logDir = NSHomeDirectory() + "/Library/Logs/agent-board"
        try? FileManager.default.createDirectory(atPath: logDir, withIntermediateDirectories: true)
        let logPath = logDir + "/desktop-server.log"
        if !FileManager.default.fileExists(atPath: logPath) {
            FileManager.default.createFile(atPath: logPath, contents: nil)
        }
        let handle = FileHandle(forWritingAtPath: logPath)
        handle?.seekToEndOfFile()

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: nodeBin)
        proc.arguments = [serverScript]
        proc.currentDirectoryURL = URL(fileURLWithPath: boardDir)
        var env = ProcessInfo.processInfo.environment
        env["AGENT_BOARD_PORT"] = String(port)
        proc.environment = env
        if let handle {
            proc.standardOutput = handle
            proc.standardError = handle
        }
        do {
            try proc.run()
            serverProcess = proc
            startedServerByApp = true
        } catch {
            // 由 waitForServer 超时提示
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

    private func showErrorPage() {
        let html = """
        <!doctype html><html><body style="background:#0b1220;color:#e2e8f0;font-family:-apple-system,sans-serif;display:grid;place-items:center;height:100vh;margin:0">
        <div style="text-align:center;max-width:440px;padding:24px">
          <h2 style="margin:0 0 8px">无法连接到 Agent Board 本地服务</h2>
          <p style="color:#94a3b8;font-size:14px">请确认 Node 与 <code>\(boardDir)/server.mjs</code> 可用。</p>
        </div></body></html>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.run()
