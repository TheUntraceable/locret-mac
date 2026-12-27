// What locret-voice and locret-listen have in common: requests come in on stdin and replies leave on stdout, each
// one JSON line followed by as many raw bytes as its "bytes" says.

import Foundation

/// Made before anything else: replies go to a private copy of stdout, and whatever a library prints goes nowhere.
final class Output: @unchecked Sendable {
    private let file = FileHandle(fileDescriptor: dup(STDOUT_FILENO))
    private let lock = NSLock()

    init() {
        let nowhere = open("/dev/null", O_WRONLY)
        dup2(nowhere, STDOUT_FILENO)
        dup2(nowhere, STDERR_FILENO)
    }

    func reply(_ header: [String: Any], _ body: Data = Data()) {
        var header = header
        if !body.isEmpty { header["bytes"] = body.count }
        guard var message = try? JSONSerialization.data(withJSONObject: header) else { exit(1) }
        message.append(0x0a)
        message.append(body)
        lock.withLock {
            do { try file.write(contentsOf: message) } catch { exit(0) }
        }
    }
}

let maxHeaderBytes = 1 << 20
let maxBodyBytes = 64 << 20

final class Input: @unchecked Sendable {
    private var buffer = Data()

    /// read(2) and not FileHandle, which would wait for all it was asked for.
    private func fill() -> Bool {
        var chunk = [UInt8](repeating: 0, count: 1 << 16)
        var count: Int
        repeat { count = read(STDIN_FILENO, &chunk, chunk.count) } while count < 0 && errno == EINTR
        guard count > 0 else { return false }
        buffer.append(contentsOf: chunk[..<count])
        return true
    }
    func line() -> Data? {
        while true {
            if let newline = buffer.firstIndex(of: 0x0a) {
                let line = Data(buffer[buffer.startIndex..<newline])
                buffer = Data(buffer[(newline + 1)...])
                return line
            }
            guard buffer.count <= maxHeaderBytes, fill() else { return nil }
        }
    }
    func bytes(_ count: Int) -> Data? {
        guard count >= 0, count <= maxBodyBytes else { return nil }
        while buffer.count < count { guard fill() else { return nil } }
        let body = Data(buffer.prefix(count))
        buffer = Data(buffer.dropFirst(count))
        return body
    }
}

func samples(_ pcm: Data) -> [Float] {
    pcm.withUnsafeBytes { raw in raw.bindMemory(to: Int16.self).map { Float(Int16(littleEndian: $0)) / 32768 } }
}

/// Where this program and the shaders beside it are.
func programFolder() -> String? {
    var size = UInt32(PATH_MAX)
    var program = [CChar](repeating: 0, count: Int(size))
    guard _NSGetExecutablePath(&program, &size) == 0 else { return nil }
    return resolved((String(cString: program) as NSString).deletingLastPathComponent)
}

/// The path the kernel knows a file by, or nil if there is none. (Foundation's version of this drops /private.)
func resolved(_ path: String) -> String? {
    guard let real = realpath(path, nil) else { return nil }
    defer { free(real) }
    return String(cString: real)
}

func subpaths(_ paths: [String]) -> String {
    paths.map { "(subpath \(quoted($0)))" }.joined(separator: " ")
}
