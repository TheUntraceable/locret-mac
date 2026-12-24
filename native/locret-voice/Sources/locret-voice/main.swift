// Speaks text in the owner's voice with Ming-3.0-tts, for src/main/speech/voice-helper.ts.
//
// Runs for as long as Locret keeps it: requests come in on stdin and replies leave on stdout, each one JSON
// line followed by as many raw bytes as its "bytes" says (recordings in, speech out; both 16-bit mono
// samples at 44.1 kHz). Nothing arrives by argument or environment, nothing of it is written to a file,
// and no error repeats any of the text. The end of stdin, which is Locret going away, ends it.
//
//   {"op":"open","model":"<directory>","chosen":0,"clips":[{"bytes":n,"text":"what is said in it"},…]}
//       → {"ok":true} or {"error":"…"}
//   {"op":"speak","id":1,"text":"…"}  → {"id":1,"bytes":n}, or {"id":1,"error":"…"}
//   {"op":"stop"}                     → the line being spoken ends with {"id":1,"error":"stopped"}

import Foundation
import MLX
import MLXAudioCodecs
import MLXAudioCore
import MLXAudioTTS

// Replies go to a private copy of stdout; whatever a library prints goes nowhere.
let output = FileHandle(fileDescriptor: dup(STDOUT_FILENO))
let nowhere = open("/dev/null", O_WRONLY)
dup2(nowhere, STDOUT_FILENO)
dup2(nowhere, STDERR_FILENO)
let outputLock = NSLock()

func reply(_ header: [String: Any], _ body: Data = Data()) {
    var header = header
    if !body.isEmpty { header["bytes"] = body.count }
    guard var message = try? JSONSerialization.data(withJSONObject: header) else { exit(1) }
    message.append(0x0a)
    message.append(body)
    outputLock.withLock {
        do { try output.write(contentsOf: message) } catch { exit(0) }
    }
}

// The sandbox of native/shared/Sandbox.swift, with what speaking needs besides: the shaders beside this program,
// the voice model wherever Locret or a development build of it keeps its models, macOS's shader compiler, and
// its cache of compiled shaders, the one thing written; without that every start would spend over ten seconds
// compiling them again.
func sandboxRules() -> String {
    var size = UInt32(PATH_MAX)
    var program = [CChar](repeating: 0, count: Int(size))
    guard _NSGetExecutablePath(&program, &size) == 0 else { return "" }
    // Where VOICE_MODEL is installed; see src/shared/types.ts, `dataDirectory` in src/main/paths.ts and `#install`
    // in src/main/models/downloads.ts: a folder named after the repo and the download, or, from before each
    // install had a folder of its own, the repo alone.
    let repo = "mlx-community__Ming-3.0-tts-0.5B-bf16"
    let models = ["Locret", "Locret-dev", "Locret-dev-insecure"].flatMap { app -> [String] in
        let root = "\(NSHomeDirectory())/Library/Application Support/\(app)/models"
        let names = (try? FileManager.default.contentsOfDirectory(atPath: root)) ?? []
        return names.filter {
            $0 == repo || ($0.hasPrefix(repo + "-") && UUID(uuidString: String($0.dropFirst(repo.count + 1))) != nil)
        }.map { "\(root)/\($0)" }
    }
    let readable = [(String(cString: program) as NSString).deletingLastPathComponent] + models
    return """
        (allow file-read-data \(subpaths(readable.compactMap(resolved))))
        (allow mach-lookup
            (xpc-service-name "com.apple.MTLCompilerService") (global-name "com.apple.bsd.dirhelper"))
        \(shaderCache())
        """
}

// Which folder depends on whether macOS takes this for a program of its own or for part of the app.
func shaderCache() -> String {
    var path = [CChar](repeating: 0, count: Int(PATH_MAX))
    guard confstr(_CS_DARWIN_USER_CACHE_DIR, &path, path.count) > 0, let cache = resolved(String(cString: path))
    else { return "" }
    let folders = ["", "/app.locret.desktop", "/app.locret.desktop.voice"].flatMap { owner in
        ["com.apple.metal", "com.apple.metalfe"].map { "\(cache)\(owner)/\($0)" }
    }
    return "(allow file-read-data file-write* \(subpaths(folders)))"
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

guard enterSandbox(sandboxRules()) == nil else {
    reply(["error": "sandbox unavailable"])
    exit(1)
}

let maxHeaderBytes = 1 << 20
let maxBodyBytes = 64 << 20

struct Clip: Decodable { let bytes: Int; let text: String }
struct Request: Decodable {
    let op: String
    var id: Int?
    var text: String?
    var model: String?
    var chosen: Int?
    var clips: [Clip]?
}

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

func pcm(_ samples: ArraySlice<Float>) -> Data {
    let values = samples.map { Int16(max(-32768, min(32767, ($0 * 32768).rounded()))).littleEndian }
    return values.withUnsafeBytes { Data($0) }
}

/// Ming loaded with one voice. Used by one line of speech at a time.
final class Voice: @unchecked Sendable {
    private let model: MingDenseModel
    private let clip: [Float]
    private let transcript: String

    init(directory: URL, clips: [([Float], String)], chosen: Int) async throws {
        // Freed buffers are otherwise kept for reuse without a bound, gigabytes of them.
        Memory.cacheLimit = 256 << 20
        model = try await MingDenseModel.fromModelDirectory(directory)
        (clip, transcript) = clips[chosen]
        let encoder = try MingCAMPPlus.fromWeights(
            loadArrays(url: directory.appendingPathComponent("campplus.safetensors")))
        // What a voice sounds like, averaged over every recording, so each one added makes it steadier.
        // Directions are averaged and the usual length put back, as no recording should count for more.
        var prints: [[Float]] = []
        for (audio, _) in clips {
            let resampled = try resampleAudio(audio, from: model.sampleRate, to: 16000)
            prints.append(encoder(MingCAMPPlus.features(MLXArray(resampled))[.newAxis]).flattened().asArray(Float.self))
        }
        func length(_ vector: [Float]) -> Float { vector.reduce(0) { $0 + $1 * $1 }.squareRoot() }
        var mean = [Float](repeating: 0, count: prints[0].count)
        for print in prints { for (index, value) in print.enumerated() { mean[index] += value / length(print) } }
        let scale = prints.map(length).reduce(0, +) / Float(prints.count) / length(mean)
        model.options.speakerEmbedding = mean.map { $0 * scale }
    }

    /// Ming decides when a line ends and now and then misses it, carrying on into noise. A line is never
    /// given much longer than it could take to say; one that uses all of that is tried again from other noise.
    func speak(_ text: String) async throws -> Data {
        let longest = 2 + Double(text.count) / 7
        var best: [Float] = []
        for seed: UInt64 in [42, 7, 1234] {
            let audio = try await model.generate(
                text: text, voice: nil, refAudio: MLXArray(clip).materialized(), refText: transcript, language: nil,
                generationParameters: GenerateParameters(maxTokens: Int(longest * 12.5), temperature: 0, seed: seed)
            ).asArray(Float.self)
            if best.isEmpty || audio.count < best.count { best = audio }
            if Double(audio.count) < (longest - 0.5) * Double(model.sampleRate) { break }
        }
        return pcm(best[...])
    }
}

let input = Input()
var voice: Voice?
var speaking: Task<Void, Never>?

while let line = input.line() {
    guard let request = try? JSONDecoder().decode(Request.self, from: line) else { exit(1) }
    switch request.op {
    case "open":
        guard let path = request.model, let clips = request.clips, let chosen = request.chosen,
            clips.indices.contains(chosen)
        else { exit(1) }
        var recordings: [([Float], String)] = []
        for clip in clips {
            guard clip.bytes % 2 == 0, let body = input.bytes(clip.bytes) else { exit(1) }
            recordings.append((samples(body), clip.text))
        }
        do {
            voice = try await Voice(directory: URL(fileURLWithPath: path), clips: recordings, chosen: chosen)
            reply(["ok": true])
        } catch {
            reply(["error": "the voice model could not be loaded"])
            exit(1)
        }
    case "speak":
        guard let voice, let id = request.id, let text = request.text else { exit(1) }
        let previous = speaking
        speaking = Task.detached {
            await previous?.value
            do {
                try Task.checkCancellation()
                reply(["id": id], try await voice.speak(text))
            } catch is CancellationError {
                reply(["id": id, "error": "stopped"])
            } catch {
                reply(["id": id, "error": "that could not be spoken"])
            }
        }
    case "stop":
        speaking?.cancel()
    default:
        exit(1)
    }
}
exit(0)
