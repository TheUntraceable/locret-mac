// Turns one audio file into the only form Locret stores: a WAV of 16-bit mono PCM at 16 kHz with a plain 44-byte
// header, so nothing of the original's tags (title, device, place) is carried over and its length is its size.
// Protocol: no arguments, the file on stdin, one JSON line on stdout followed by `length` bytes of the result.

import AudioToolbox
import Foundation

// The same limits as ATTACHMENT_LIMITS in src/shared/types.ts, so a file main would refuse is refused here too.
let maxInputBytes = 32 * 1024 * 1024
let maxSeconds = 600
// AUDIO_FORMAT in src/shared/types.ts.
let outputRate = 16_000.0
let maxChannels: UInt32 = 8

enum Failure: Int32 {
    case failed = 1
    case unreadable = 4
    case tooLarge = 5
    case tooLong = 6

    var label: String {
        switch self {
        case .failed: "failed"
        case .unreadable: "unreadable"
        case .tooLarge: "too-large"
        case .tooLong: "too-long"
        }
    }
}

func header(_ object: [String: Any]) {
    let data = try! JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes])
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([0x0A]))
}

func fail(_ failure: Failure, _ extra: [String: Any] = [:]) -> Never {
    header(extra.merging(["ok": false, "error": failure.label]) { new, _ in new })
    exit(failure.rawValue)
}

@_silgen_name("sandbox_init")
func sandbox_init(
    _ profile: UnsafePointer<CChar>, _ flags: UInt64, _ errorbuf: UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>
) -> Int32

// Decoders are a large attack surface and the bytes are private: the kernel, not just this code, guarantees
// that nothing reaches a file or the network. Applied before the first byte is read.
var sandboxError: UnsafeMutablePointer<CChar>?
guard sandbox_init("(version 1)(allow default)(deny file-write*)(deny network*)", 0, &sandboxError) == 0 else {
    fail(.failed, ["message": sandboxError.map { String(cString: $0) } ?? "sandbox unavailable"])
}

var input = Data()
while let chunk = try? FileHandle.standardInput.read(upToCount: 1 << 20), !chunk.isEmpty {
    input.append(chunk)
    if input.count > maxInputBytes { fail(.tooLarge, ["bytes": input.count]) }
}
if input.isEmpty { fail(.unreadable) }

// The file is read from memory through these two callbacks; AudioToolbox works out the container itself.
final class Source {
    let bytes: NSData
    init(_ data: Data) { bytes = data as NSData }
}
let source = Source(input)
let sourceRef = Unmanaged.passUnretained(source).toOpaque()

let readBytes: AudioFile_ReadProc = { client, position, requested, buffer, actual in
    let source = Unmanaged<Source>.fromOpaque(client).takeUnretainedValue()
    let length = Int64(source.bytes.length)
    let start = max(0, min(position, length))
    let count = Int(max(0, min(Int64(requested), length - start)))
    if count > 0 { memcpy(buffer, source.bytes.bytes.advanced(by: Int(start)), count) }
    actual.pointee = UInt32(count)
    return noErr
}
let sizeOfBytes: AudioFile_GetSizeProc = { client in
    Int64(Unmanaged<Source>.fromOpaque(client).takeUnretainedValue().bytes.length)
}

var audioFile: AudioFileID?
guard AudioFileOpenWithCallbacks(sourceRef, readBytes, nil, sizeOfBytes, nil, 0, &audioFile) == noErr, let audioFile
else { fail(.unreadable) }
var extFile: ExtAudioFileRef?
guard ExtAudioFileWrapAudioFileID(audioFile, false, &extFile) == noErr, let extFile else { fail(.unreadable) }

var fileFormat = AudioStreamBasicDescription()
var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
guard
    ExtAudioFileGetProperty(extFile, kExtAudioFileProperty_FileDataFormat, &size, &fileFormat) == noErr,
    fileFormat.mSampleRate > 0, fileFormat.mChannelsPerFrame > 0, fileFormat.mChannelsPerFrame <= maxChannels
else { fail(.unreadable) }

// Read from the header, before anything is decoded; a file that understates it is stopped while decoding.
var fileFrames: Int64 = 0
size = UInt32(MemoryLayout<Int64>.size)
if ExtAudioFileGetProperty(extFile, kExtAudioFileProperty_FileLengthFrames, &size, &fileFrames) == noErr, fileFrames > 0 {
    let seconds = Double(fileFrames) / fileFormat.mSampleRate
    if seconds > Double(maxSeconds) { fail(.tooLong, ["seconds": Int(seconds.rounded(.up))]) }
}

// Every channel comes out, resampled, as floats; they are averaged here because a converter asked for
// fewer channels than the file has keeps the first and drops the rest.
let channels = Int(fileFormat.mChannelsPerFrame)
var clientFormat = AudioStreamBasicDescription(
    mSampleRate: outputRate,
    mFormatID: kAudioFormatLinearPCM,
    mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked | kAudioFormatFlagsNativeEndian,
    mBytesPerPacket: UInt32(4 * channels),
    mFramesPerPacket: 1,
    mBytesPerFrame: UInt32(4 * channels),
    mChannelsPerFrame: UInt32(channels),
    mBitsPerChannel: 32,
    mReserved: 0
)
guard
    ExtAudioFileSetProperty(
        extFile, kExtAudioFileProperty_ClientDataFormat, UInt32(MemoryLayout<AudioStreamBasicDescription>.size),
        &clientFormat
    ) == noErr
else { fail(.unreadable) }

let maxFrames = maxSeconds * Int(outputRate)
let blockFrames = 16_384
var block = [Float32](repeating: 0, count: blockFrames * channels)
var samples = [Int16]()
samples.reserveCapacity(min(maxFrames, Int(Double(max(fileFrames, 0)) / fileFormat.mSampleRate * outputRate) + blockFrames))
while true {
    var frames = UInt32(blockFrames)
    let status = block.withUnsafeMutableBytes { raw -> OSStatus in
        var list = AudioBufferList(
            mNumberBuffers: 1,
            mBuffers: AudioBuffer(
                mNumberChannels: UInt32(channels), mDataByteSize: UInt32(raw.count), mData: raw.baseAddress
            )
        )
        return ExtAudioFileRead(extFile, &frames, &list)
    }
    // A file cut short decodes up to the cut; what was read before the error is not a whole recording.
    if status != noErr { fail(.unreadable) }
    if frames == 0 { break }
    if samples.count + Int(frames) > maxFrames { fail(.tooLong, ["seconds": maxSeconds + 1]) }
    for frame in 0..<Int(frames) {
        var sum: Float32 = 0
        for channel in 0..<channels { sum += block[frame * channels + channel] }
        let value = (sum / Float32(channels) * 32768).rounded()
        samples.append(Int16(max(-32768, min(32767, value.isFinite ? value : 0))))
    }
}
ExtAudioFileDispose(extFile)
AudioFileClose(audioFile)
if samples.isEmpty { fail(.unreadable) }

func littleEndian<T: FixedWidthInteger>(_ value: T) -> [UInt8] {
    withUnsafeBytes(of: value.littleEndian) { Array($0) }
}
let dataBytes = samples.count * 2
var output = Data(capacity: 44 + dataBytes)
output.append(contentsOf: Array("RIFF".utf8) + littleEndian(UInt32(36 + dataBytes)) + Array("WAVE".utf8))
output.append(contentsOf: Array("fmt ".utf8) + littleEndian(UInt32(16)) + littleEndian(UInt16(1)) + littleEndian(UInt16(1)))
output.append(contentsOf: littleEndian(UInt32(outputRate)) + littleEndian(UInt32(outputRate) * 2))
output.append(contentsOf: littleEndian(UInt16(2)) + littleEndian(UInt16(16)))
output.append(contentsOf: Array("data".utf8) + littleEndian(UInt32(dataBytes)))
samples.withUnsafeBufferPointer { pointer in
    // arm64 is little-endian, as WAV is.
    output.append(UnsafeBufferPointer(start: UnsafeRawPointer(pointer.baseAddress!).assumingMemoryBound(to: UInt8.self), count: dataBytes))
}

header(["ok": true, "type": "audio/wav", "frames": samples.count, "length": output.count])
FileHandle.standardOutput.write(output)
