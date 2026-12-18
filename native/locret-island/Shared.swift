// Compiled into both the agent and its widget extension: ActivityKit pairs them by this type's name. macOS keeps
// everything in it (attributes and content state) in its own databases, so it holds fixed words and a time only.

import ActivityKit
import Foundation

struct LocretIslandAttributes: ActivityAttributes {
    enum Kind: String, Codable, Hashable {
        case vault
        case reply
    }

    enum Phase: String, Codable, Hashable {
        case unlocked
        case thinking
        case writing
        case ready
    }

    struct ContentState: Codable, Hashable {
        var phase: Phase
        /// When the vault locks, while that is under a minute away.
        var deadline: Date?
    }

    var kind: Kind
    /// Random per start of the agent; a click's URL that does not carry it is dropped.
    var nonce: String
}

let urlScheme = "locret-island"

enum Click: String {
    case open
    case lock
}

func clickURL(_ click: Click, nonce: String) -> URL {
    URL(string: "\(urlScheme)://\(click.rawValue)?n=\(nonce)")!
}
