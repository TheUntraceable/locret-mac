// Turns one image into something every part of Locret can use: the primary frame, upright, in sRGB, at most
// outputSide pixels on its long edge, as a JPEG (a PNG when it has transparency), with no metadata carried over.
// Protocol: no arguments, the image on stdin, one JSON line on stdout followed by `length` bytes of the result.

import CoreGraphics
import Foundation
import ImageIO

// The same limits as ATTACHMENT_LIMITS in src/shared/types.ts, so a file main would refuse is refused here too.
let maxInputBytes = 20 * 1024 * 1024
let maxSide = 16_384
let maxPixels = 100_000_000
// The model is given about a megapixel per image (--image-max-tokens 1024); four times that keeps a photo sharp when
// the owner opens it, at a few hundred kilobytes instead of a phone's 2 to 10 MB.
let outputSide = 2048
let jpegQuality = 0.85

enum Failure: Int32 {
    case failed = 1
    case unreadable = 4
    case tooLarge = 5

    var label: String {
        switch self {
        case .failed: "failed"
        case .unreadable: "unreadable"
        case .tooLarge: "too-large"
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

// Before the first byte is read; see native/shared/Sandbox.swift. HEIC and AVIF are decoded by a system service,
// and wide-gamut ones are converted by shaders another compiles; without that they come out slightly off.
if let error = enterSandbox(
    """
    (allow mach-lookup
        (xpc-service-name "com.apple.coremedia.videodecoder") (xpc-service-name "com.apple.MTLCompilerService"))
    """)
{
    fail(.failed, ["message": error])
}

// What main sends here, and a camera's JPEG with a second picture in it. ImageIO knows some fifty more, most of
// them camera RAW, whose decoders are large and take a TIFF header for theirs.
let types = [
    "public.jpeg", "public.mpo-image", "public.tiff", "public.heic", "public.heics", "public.heif", "public.avif",
    "public.avis",
]
if #available(macOS 14.2, *) { CGImageSourceSetAllowableTypes(types as CFArray) }

var input = Data()
while let chunk = try? FileHandle.standardInput.read(upToCount: 1 << 20), !chunk.isEmpty {
    input.append(chunk)
    if input.count > maxInputBytes { fail(.tooLarge, ["bytes": input.count]) }
}

guard
    let source = CGImageSourceCreateWithData(input as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
    let sourceType = CGImageSourceGetType(source) as String?, types.contains(sourceType),
    CGImageSourceGetCount(source) > 0
else { fail(.unreadable) }
let index = CGImageSourceGetPrimaryImageIndex(source)
guard
    let properties = CGImageSourceCopyPropertiesAtIndex(source, index, nil) as? [CFString: Any],
    let sourceWidth = properties[kCGImagePropertyPixelWidth] as? Int,
    let sourceHeight = properties[kCGImagePropertyPixelHeight] as? Int,
    sourceWidth > 0, sourceHeight > 0
else { fail(.unreadable) }
// Read from the header, before anything is decoded.
if sourceWidth > maxSide || sourceHeight > maxSide || sourceWidth * sourceHeight > maxPixels {
    fail(.tooLarge, ["width": sourceWidth, "height": sourceHeight])
}
guard
    CGImageSourceGetStatus(source) == .statusComplete,
    CGImageSourceGetStatusAtIndex(source, index) == .statusComplete
else { fail(.unreadable) }

// FromImageAlways: never the small preview embedded in HEIC and camera files. WithTransform applies the
// EXIF orientation, so what comes out is upright with no orientation tag needed.
let thumbnailOptions: [CFString: Any] = [
    kCGImageSourceCreateThumbnailFromImageAlways: true,
    kCGImageSourceCreateThumbnailWithTransform: true,
    kCGImageSourceThumbnailMaxPixelSize: min(outputSide, max(sourceWidth, sourceHeight)),
    kCGImageSourceShouldCacheImmediately: true,
]
guard let decoded = CGImageSourceCreateThumbnailAtIndex(source, index, thumbnailOptions as CFDictionary) else {
    fail(.unreadable)
}

// iPhone photos are Display P3; the model server ignores colour profiles, so the pixels themselves go to sRGB.
let width = decoded.width
let height = decoded.height
guard
    let context = CGContext(
        data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
        space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ),
    let pixels = context.data
else { fail(.failed, ["message": "no bitmap context"]) }
context.clear(CGRect(x: 0, y: 0, width: width, height: height))
context.draw(decoded, in: CGRect(x: 0, y: 0, width: width, height: height))

let rgba = pixels.bindMemory(to: UInt8.self, capacity: width * height * 4)
var clearPixels = 0
var opaquePixels = 0
for offset in stride(from: 3, to: width * height * 4, by: 4) {
    if rgba[offset] == 0 { clearPixels += 1 } else if rgba[offset] == 255 { opaquePixels += 1 }
}
let transparent = opaquePixels < width * height
// A damaged or cut-off HEIC or AVIF decodes without an error, leaving the tiles it could not read empty.
let sourceHasAlpha = properties[kCGImagePropertyHasAlpha] as? Bool ?? true
if clearPixels == width * height || (transparent && !sourceHasAlpha) { fail(.unreadable) }

guard let image = context.makeImage() else { fail(.failed, ["message": "no image"]) }
let output = NSMutableData()
// By name: looking a type up would need LaunchServices, which the sandbox keeps out.
let type = transparent ? "png" : "jpeg"
guard let destination = CGImageDestinationCreateWithData(output, "public.\(type)" as CFString, 1, nil) else {
    fail(.failed, ["message": "no encoder"])
}
// Only the pixels are added, so no EXIF, GPS, XMP or maker notes from the source can reach the output.
CGImageDestinationAddImage(
    destination, image,
    transparent ? nil : [kCGImageDestinationLossyCompressionQuality: jpegQuality] as CFDictionary
)
guard CGImageDestinationFinalize(destination) else { fail(.failed, ["message": "encoding failed"]) }

header([
    "ok": true, "type": "image/\(type)", "width": width, "height": height, "length": output.length,
])
FileHandle.standardOutput.write(output as Data)
