// Shows Locret's status in the Dynamic Island, for src/main/island/agent.ts.
//
// An app of its own (LSUIElement, app.locret.desktop.island) because macOS accepts a Live Activity only from an app
// LaunchServices started: Locret runs it with `open -n -g --stdin <fifo> --stdout <fifo>`. It owns at most two
// activities, the vault's and the reply's, and knows nothing but what the lines below say.
//
// Protocol, version 1: one line each way, and nothing else.
//
//   main → agent
//     nonce <32 hex digits>       first, once; the click URLs carry it
//     vault unlocked              the key, "Unlocked"
//     vault until <seconds>       the same, counting down to that Unix time
//     vault end
//     reply thinking | reply writing | reply ready
//     reply end
//     quit
//
//   agent → main
//     ready 1 <pid>               after the nonce, once whatever an earlier run left behind is ended
//     unavailable                 macOS refused an activity
//     open | lock                 the island was clicked, or Lock now, by a URL with this run's nonce
//     ended vault | ended reply   macOS ended that activity (its eight hours, or the owner dismissed it)
//
// Any other line ends it: main kills an agent that says something else, and this exits on one. So do quit, the end
// of input and SIGTERM; each first ends every activity at once.

import ActivityKit
import AppKit
import Foundation

@_silgen_name("sandbox_init")
func sandbox_init(
    _ profile: UnsafePointer<CChar>, _ flags: UInt64, _ errorbuf: UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>
) -> Int32

// It needs neither, so the kernel refuses both.
var sandboxError: UnsafeMutablePointer<CChar>?
guard sandbox_init("(version 1)(allow default)(deny file-write*)(deny network*)", 0, &sandboxError) == 0 else { exit(1) }

typealias Attributes = LocretIslandAttributes

/// An activity that is not refreshed (Locret or this agent died without ending it) shows only the key, without a
/// word, from then until macOS removes it.
let staleAfter: TimeInterval = 180
let refreshEvery: TimeInterval = 60

signal(SIGPIPE, SIG_IGN)

func say(_ line: String) {
    try? FileHandle.standardOutput.write(contentsOf: Data((line + "\n").utf8))
}

enum Job {
    case line(String)
    case refresh
}

@MainActor
final class Island {
    private var nonce: String?
    private var current: [Attributes.Kind: Activity<Attributes>] = [:]
    private var closing = false
    private let jobs: AsyncStream<Job>.Continuation

    init(jobs: AsyncStream<Job>.Continuation) {
        self.jobs = jobs
    }

    func run(_ job: Job) async {
        guard !closing else { return }
        switch job {
        case .refresh: await refresh()
        case .line(let line): await receive(line)
        }
    }

    private func receive(_ line: String) async {
        guard nonce != nil else {
            guard let nonce = parseNonce(line) else { return await close(1) }
            self.nonce = nonce
            return await start()
        }
        switch line {
        case "vault unlocked": await show(.vault, .init(phase: .unlocked))
        case "vault end": await end(.vault)
        case "reply thinking": await show(.reply, .init(phase: .thinking))
        case "reply writing": await show(.reply, .init(phase: .writing))
        case "reply ready": await show(.reply, .init(phase: .ready))
        case "reply end": await end(.reply)
        case "quit": await close(0)
        default:
            guard let deadline = parseDeadline(line) else { return await close(1) }
            await show(.vault, .init(phase: .unlocked, deadline: deadline))
        }
    }

    private func start() async {
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return say("unavailable") }
        await endAll()
        say("ready 1 \(getpid())")
        let jobs = self.jobs
        Timer.scheduledTimer(withTimeInterval: refreshEvery, repeats: true) { _ in jobs.yield(.refresh) }
    }

    /// Called for the end of input and SIGTERM as well as quit, without waiting for the lines before it.
    func close(_ code: Int32) async {
        guard !closing else { return }
        closing = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { exit(code) }
        // Started for a click while no Locret ran it (no nonce), it must not end another run's activities.
        if nonce != nil { await endAll() }
        exit(code)
    }

    func clicked(_ url: URL) {
        guard
            !closing, let nonce,
            let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
            parts.scheme == urlScheme, let click = parts.host.flatMap(Click.init(rawValue:)),
            parts.path.isEmpty, parts.user == nil, parts.password == nil, parts.port == nil, parts.fragment == nil,
            parts.percentEncodedQuery == "n=\(nonce)"
        else { return }
        say(click.rawValue)
    }

    private func show(_ kind: Attributes.Kind, _ state: Attributes.ContentState) async {
        let content = ActivityContent(state: state, staleDate: Date.now.addingTimeInterval(staleAfter))
        if let activity = current[kind], [.active, .stale, .pending].contains(activity.activityState) {
            return await activity.update(content)
        }
        guard let activity = await request(kind, content) else { return say("unavailable") }
        if closing { return await activity.end(nil, dismissalPolicy: .immediate) }
        current[kind] = activity
        watch(kind, activity)
    }

    private func request(_ kind: Attributes.Kind, _ content: ActivityContent<Attributes.ContentState>) async
        -> Activity<Attributes>?
    {
        // macOS takes a request only from an app it counts as in the foreground. For an agent app, a window on screen
        // is enough, even this one, which cannot be seen and is gone straight after. That is not documented: if it
        // stops being enough, the request fails and Locret hears `unavailable`.
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1, height: 1), styleMask: [.borderless], backing: .buffered,
            defer: false)
        window.isReleasedWhenClosed = false
        window.isOpaque = false
        window.backgroundColor = .clear
        window.ignoresMouseEvents = true
        window.orderFrontRegardless()
        defer { window.close() }
        try? await Task.sleep(for: .milliseconds(500))
        guard let nonce else { return nil }
        for attempt in 1...10 {
            do {
                return try Activity.request(
                    attributes: Attributes(kind: kind, nonce: nonce), content: content, pushType: nil)
            } catch ActivityAuthorizationError.visibility where attempt < 10 {
                try? await Task.sleep(for: .milliseconds(200))
            } catch {
                return nil
            }
        }
        return nil
    }

    private func watch(_ kind: Attributes.Kind, _ activity: Activity<Attributes>) {
        Task { @MainActor in
            for await state in activity.activityStateUpdates where state == .ended || state == .dismissed {
                // Ended here, it has already left `current`.
                guard current[kind]?.id == activity.id else { return }
                current[kind] = nil
                if !closing { say("ended \(kind.rawValue)") }
                return
            }
        }
    }

    private func end(_ kind: Attributes.Kind) async {
        guard let activity = current.removeValue(forKey: kind) else { return }
        await activity.end(nil, dismissalPolicy: .immediate)
    }

    /// Every activity of this app, including any a run that was killed left behind.
    private func endAll() async {
        current.removeAll()
        for activity in Activity<Attributes>.activities {
            await activity.end(nil, dismissalPolicy: .immediate)
        }
    }

    private func refresh() async {
        let staleDate = Date.now.addingTimeInterval(staleAfter)
        for activity in current.values {
            await activity.update(ActivityContent(state: activity.content.state, staleDate: staleDate))
        }
    }
}

func parseNonce(_ line: String) -> String? {
    let prefix = "nonce "
    guard line.hasPrefix(prefix) else { return nil }
    let nonce = line.dropFirst(prefix.count)
    guard nonce.utf8.count == 32, nonce.utf8.allSatisfy({ (0x30...0x39).contains($0) || (0x61...0x66).contains($0) })
    else { return nil }
    return String(nonce)
}

func parseDeadline(_ line: String) -> Date? {
    let prefix = "vault until "
    guard line.hasPrefix(prefix) else { return nil }
    let digits = line.dropFirst(prefix.count)
    guard (1...12).contains(digits.utf8.count), digits.first != "0", digits.utf8.allSatisfy({ (0x30...0x39).contains($0) }),
        let seconds = Int64(digits)
    else { return nil }
    return Date(timeIntervalSince1970: TimeInterval(seconds))
}

final class Delegate: NSObject, NSApplicationDelegate {
    let island: Island

    init(island: Island) {
        self.island = island
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        MainActor.assumeIsolated {
            for url in urls { island.clicked(url) }
        }
    }
}

@MainActor
func launch() -> Never {
    let (jobs, queue) = AsyncStream.makeStream(of: Job.self)
    let island = Island(jobs: queue)

    signal(SIGTERM, SIG_IGN)
    let terminate = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
    terminate.setEventHandler { Task { @MainActor in await island.close(0) } }
    terminate.resume()

    Thread.detachNewThread {
        while let line = readLine() { queue.yield(.line(line)) }
        Task { @MainActor in await island.close(0) }
    }
    Task { @MainActor in
        for await job in jobs { await island.run(job) }
    }

    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let delegate = Delegate(island: island)
    app.delegate = delegate
    withExtendedLifetime((terminate, delegate)) { app.run() }
    exit(0)
}

MainActor.assumeIsolated { launch() }
