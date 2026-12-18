// How the agent's activities look, in every presentation macOS has for them: black and white, Locret's key or an
// ellipsis or a checkmark, and only these words. A stale activity (its agent died) shows the key alone.

import ActivityKit
import SwiftUI
import WidgetKit

@main
struct LocretIslandWidgets: WidgetBundle {
    var body: some Widget {
        StatusActivity()
    }
}

struct StatusActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: LocretIslandAttributes.self) { context in
            Banner(context: context)
                .activityBackgroundTint(.black)
                .activitySystemActionForegroundColor(.white)
                .widgetURL(clickURL(.open, nonce: context.attributes.nonce))
        } dynamicIsland: { context in
            let status = Status(context)
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Glyph(status: status, size: 24)
                }
                DynamicIslandExpandedRegion(.center) {
                    if let word = status.word {
                        Text(word).font(.headline).foregroundStyle(.white)
                    }
                }
                DynamicIslandExpandedRegion(.trailing) {
                    if let deadline = status.deadline {
                        Countdown(deadline: deadline).font(.headline.monospacedDigit())
                    }
                }
                DynamicIslandExpandedRegion(.bottom) {
                    if status.offersLock {
                        LockNow(nonce: context.attributes.nonce)
                    }
                }
            } compactLeading: {
                Glyph(status: status, size: 16)
            } compactTrailing: {
                if let deadline = status.deadline {
                    Countdown(deadline: deadline).font(.caption.monospacedDigit()).frame(maxWidth: 44)
                } else if let word = status.word {
                    // About 55 pt wide: "Reply ready" would be cut off here.
                    Text(status.mark == .check ? "Ready" : word).font(.caption).foregroundStyle(.white)
                }
            } minimal: {
                Glyph(status: status, size: 16)
            }
            .widgetURL(clickURL(.open, nonce: context.attributes.nonce))
            .keylineTint(.white)
        }
    }
}

struct Status {
    enum Mark {
        case key
        case ellipsis
        case check
    }

    let mark: Mark
    let word: String?
    let deadline: Date?
    let offersLock: Bool

    init(_ context: ActivityViewContext<LocretIslandAttributes>) {
        let state = context.state
        if context.isStale {
            (mark, word, deadline, offersLock) = (.key, nil, nil, false)
            return
        }
        switch (context.attributes.kind, state.phase) {
        case (.vault, _):
            (mark, word, deadline, offersLock) = (.key, "Unlocked", state.deadline, true)
        case (.reply, .ready):
            (mark, word, deadline, offersLock) = (.check, "Reply ready", nil, false)
        case (.reply, .writing):
            (mark, word, deadline, offersLock) = (.ellipsis, "Writing", nil, false)
        case (.reply, _):
            (mark, word, deadline, offersLock) = (.ellipsis, "Thinking", nil, false)
        }
    }
}

struct Glyph: View {
    let status: Status
    let size: CGFloat

    var body: some View {
        switch status.mark {
        case .key:
            KeyShape().fill(.white).frame(width: size, height: size)
        case .ellipsis:
            Image(systemName: "ellipsis").font(.system(size: size * 0.8, weight: .semibold)).foregroundStyle(.white)
                .frame(width: size, height: size)
        case .check:
            Image(systemName: "checkmark").font(.system(size: size * 0.8, weight: .semibold)).foregroundStyle(.white)
                .frame(width: size, height: size)
        }
    }
}

/// Locret's key as the lock screen draws it (glyph() in src/renderer/src/components/key-scene.ts): a ring for the
/// bow, a long shaft, two teeth hanging off its end, tilted up to the right.
struct KeyShape: Shape {
    func path(in rect: CGRect) -> Path {
        let bow = Path(ellipseIn: CGRect(x: -1.1 - 0.91, y: -0.91, width: 1.82, height: 1.82))
            .subtracting(Path(ellipseIn: CGRect(x: -1.1 - 0.41, y: -0.41, width: 0.82, height: 0.82)))
        let key = bow
            .union(Path(CGRect(x: -0.21, y: -0.2, width: 1.72, height: 0.4)))
            .union(Path(CGRect(x: 0.96, y: -0.6, width: 0.2, height: 0.48)))
            .union(Path(CGRect(x: 1.29, y: -0.72, width: 0.22, height: 0.6)))
        // key-scene's frame has y up and turns the key by atan(0.5227 / 0.8525); SwiftUI's y points down.
        let tilted = key.applying(
            CGAffineTransform(scaleX: 1, y: -1).concatenating(CGAffineTransform(rotationAngle: -atan2(0.5227, 0.8525))))
        let box = tilted.boundingRect
        let scale = min(rect.width / box.width, rect.height / box.height)
        return tilted.applying(
            CGAffineTransform(translationX: -box.midX, y: -box.midY)
                .concatenating(CGAffineTransform(scaleX: scale, y: scale))
                .concatenating(CGAffineTransform(translationX: rect.midX, y: rect.midY)))
    }
}

struct Countdown: View {
    let deadline: Date

    var body: some View {
        // macOS runs the timer itself; the agent sends nothing while it counts.
        Text(timerInterval: Date.now...max(deadline, Date.now), countsDown: true)
            .foregroundStyle(.white)
            .multilineTextAlignment(.trailing)
    }
}

/// A link rather than a button with an intent: App Intents are not registered for an app with no team id.
struct LockNow: View {
    let nonce: String

    var body: some View {
        Link(destination: clickURL(.lock, nonce: nonce)) {
            Text("Lock now")
                .font(.headline)
                .foregroundStyle(.black)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 6)
                .background(Capsule().fill(.white))
        }
    }
}

struct Banner: View {
    let context: ActivityViewContext<LocretIslandAttributes>

    var body: some View {
        let status = Status(context)
        HStack(spacing: 12) {
            Glyph(status: status, size: 24)
            if let word = status.word {
                Text(word).font(.headline).foregroundStyle(.white)
            }
            Spacer()
            if let deadline = status.deadline {
                Countdown(deadline: deadline).font(.title3.monospacedDigit()).frame(maxWidth: 70)
            }
            if status.offersLock {
                LockNow(nonce: context.attributes.nonce).frame(maxWidth: 110)
            }
        }
        .padding()
    }
}
