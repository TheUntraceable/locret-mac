// swift-tools-version:6.1
import PackageDescription

// Pinned to a commit; Package.resolved pins everything under it. MLX's version there must match the
// compiled shaders scripts/fetch-mlx-metallib.mjs places beside the binary.
let package = Package(
    name: "locret-voice",
    platforms: [.macOS(.v14)],
    dependencies: [
        .package(
            url: "https://github.com/Blaizzy/mlx-audio-swift.git",
            revision: "ea001a1087a813abd1d73d7267fb9f807bddb319"
        )
    ],
    targets: [
        .executableTarget(
            name: "locret-voice",
            dependencies: [
                .product(name: "MLXAudioCore", package: "mlx-audio-swift"),
                .product(name: "MLXAudioCodecs", package: "mlx-audio-swift"),
                .product(name: "MLXAudioTTS", package: "mlx-audio-swift"),
            ]
        ),
        .executableTarget(
            name: "locret-listen",
            dependencies: [.product(name: "MLXAudioVAD", package: "mlx-audio-swift")]
        ),
    ]
)
