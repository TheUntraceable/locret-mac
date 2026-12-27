// The sandbox the image, audio, voice and listening helpers put themselves in before they read a byte of input. Decoders
// are a large attack surface and what goes through them is private, so the kernel holds a helper that has been
// taken over to its stdin and stdout: it can write no file, reach no network, start or signal no process,
// open nothing through LaunchServices, talk to no system service bar those named, and read no file but
// macOS's own, wherever the owner's are (home folders, other disks, temporary folders).
//
// What this leaves open: whether a path exists and its size and dates, and, unless `rules` says otherwise,
// the graphics and media drivers.

import Foundation

@_silgen_name("sandbox_init")
private func sandbox_init(
    _ profile: UnsafePointer<CChar>, _ flags: UInt64, _ errorbuf: UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>
) -> Int32

// Later rules win, but only over ones for the same operation: an allowance must name `file-read-data`, not
// `file-read*`, to count. The owner's files are also reachable under /System/Volumes/Data.
private let base = """
    (version 1)
    (allow default)
    (deny file-write* network* process-exec* process-fork signal lsopen appleevent-send mach-register mach-lookup)
    (deny file-read-data file-read-xattr file-map-executable)
    (allow file-read-data file-read-xattr file-map-executable
        (subpath "/System") (subpath "/usr/lib") (subpath "/usr/share"))
    (deny file-read-data file-read-xattr file-map-executable (subpath "/System/Volumes/Data"))
    (allow file-read-data (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom"))

    """

/// Applies the sandbox plus `rules`, for good. Returns what went wrong, or nil.
func enterSandbox(_ rules: String) -> String? {
    var error: UnsafeMutablePointer<CChar>?
    guard sandbox_init(base + rules, 0, &error) != 0 else { return nil }
    return error.map { String(cString: $0) } ?? "sandbox unavailable"
}

/// A path as the profile language quotes it.
func quoted(_ path: String) -> String {
    "\"" + path.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") + "\""
}
