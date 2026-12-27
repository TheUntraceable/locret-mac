// Says when somebody is speaking and when they have finished, for src/main/call/listen-helper.ts: Silero VAD judges
// each 32 ms of sound, Smart Turn the end of a turn.
//
// Runs for as long as a call: requests come in on stdin and replies leave on stdout, framed as Shared/Helper.swift
// says. Sound is 16-bit mono at 16 kHz. Nothing arrives by argument or environment, nothing of it is written to a
// file or kept beyond what the next block needs. The end of stdin, which is Locret going away, ends it.
//
//   {"op":"open"}                   → {"ok":true} or {"error":"…"}
//   {"op":"hear","id":1,"bytes":n}  → {"id":1,"speech":[0.02,…]}, one for each 512 samples, following on from the last
//   {"op":"turn","id":2,"bytes":n}  → {"id":2,"finished":0.97}, from the last 8 seconds of what is sent
//                                     either may be answered {"id":n,"error":"…"} instead

import Foundation
import MLX
import MLXAudioVAD
import MLXNN

let output = Output()

// The sandbox of native/shared/Sandbox.swift, and to read the folder this program, its models and MLX's shaders are in.
let folder = programFolder()
guard let folder, enterSandbox("(allow file-read-data \(subpaths([folder])))") == nil else {
    output.reply(["error": "sandbox unavailable"])
    exit(1)
}

let sampleRate = 16000
let blockSamples = 512
/// Twice what Smart Turn listens to.
let maxSoundBytes = 16 * sampleRate * 2

struct Request: Decodable {
    let op: String
    var id: Int?
    var bytes: Int?
}

final class Listener {
    private let silero: SileroVAD
    private let smartTurn: SmartTurnModel
    private var state: SileroVADStreamingState

    init(models: URL) throws {
        Memory.cacheLimit = 64 << 20
        // SileroVAD.fromModelDirectory insists on weights for 8 kHz sound too, which version 6 comes without.
        let directory = models.appendingPathComponent("silero-vad")
        let config = try Data(contentsOf: directory.appendingPathComponent("config.json"))
        silero = SileroVAD(try JSONDecoder().decode(SileroVADConfig.self, from: config))
        let weights = try loadArrays(url: directory.appendingPathComponent("model.safetensors"))
        try silero.update(
            parameters: .unflattened(SileroVAD.sanitize(weights: weights)), verify: [.noUnusedKeys, .shapeMismatch])
        state = try silero.initialState(sampleRate: sampleRate)
        smartTurn = try SmartTurnModel.fromModelDirectory(models.appendingPathComponent("smart-turn"))
    }

    func hear(_ sound: [Float]) throws -> [Double] {
        var speech: [MLXArray] = []
        for start in stride(from: 0, to: sound.count, by: blockSamples) {
            let block = MLXArray(sound[start..<(start + blockSamples)])
            let (probability, next) = try silero.feed(chunk: block, state: state, sampleRate: sampleRate)
            speech.append(probability)
            state = next
        }
        eval(speech + [state.context] + [state.lstmState].compactMap { $0 })
        return speech.map { Double($0.item(Float.self)) }
    }

    func finished(_ sound: [Float]) throws -> Double {
        Double(try smartTurn.predictEndpoint(MLXArray(sound), sampleRate: sampleRate).probability)
    }
}

func listen(models: URL) {
    let input = Input()
    var listener: Listener?

    /// The sound that follows a request, `unit` bytes or a multiple of it.
    func sound(_ request: Request, unit: Int) -> [Float] {
        guard let bytes = request.bytes, bytes > 0, bytes <= maxSoundBytes, bytes % unit == 0,
            let body = input.bytes(bytes)
        else { exit(1) }
        return samples(body)
    }

    while let line = input.line() {
        guard let request = try? JSONDecoder().decode(Request.self, from: line) else { exit(1) }
        if request.op == "open" {
            do {
                listener = try Listener(models: models)
                output.reply(["ok": true])
            } catch {
                output.reply(["error": "the listening models could not be loaded"])
                exit(1)
            }
            continue
        }
        guard let listener, let id = request.id else { exit(1) }
        do {
            switch request.op {
            case "hear": output.reply(["id": id, "speech": try listener.hear(sound(request, unit: blockSamples * 2))])
            case "turn": output.reply(["id": id, "finished": try listener.finished(sound(request, unit: 2))])
            default: exit(1)
            }
        } catch {
            output.reply(["id": id, "error": "that could not be heard"])
        }
    }
}

// On the processor, which is quick enough for both and leaves the graphics chip to the voice. It also needs neither
// macOS's shader compiler nor its cache, so the sandbox can go without. MLX would start a C++ compiler to join
// operations together there, which the sandbox refuses.
compile(enable: false)
Device.withDefaultDevice(.cpu) { listen(models: URL(fileURLWithPath: folder).appendingPathComponent("listen")) }
exit(0)
