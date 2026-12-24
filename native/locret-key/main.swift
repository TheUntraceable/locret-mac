// Holds no state: the main process keeps the opaque key blobs and sends them back on every use.
// Protocol: one command in argv[1], one JSON object on stdin (agree commands only), one JSON object on stdout.
// An agree that succeeds (exit code 0) writes the secrets themselves instead, 32 bytes each and nothing else, so
// the main process only ever holds them in buffers it can zero.

import CryptoKit
import CryptoTokenKit
import Foundation
import LocalAuthentication

enum Failure: Int32 {
    case failed = 1
    case cancelled = 2
    case unavailable = 3
    case badInput = 4

    var label: String {
        switch self {
        case .failed: "failed"
        case .cancelled: "cancelled"
        case .unavailable: "unavailable"
        case .badInput: "bad-input"
        }
    }
}

func respond(_ object: [String: Any], exitCode: Int32) -> Never {
    let data = try! JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([0x0A]))
    exit(exitCode)
}

func fail(_ failure: Failure, _ message: String) -> Never {
    respond(["ok": false, "error": failure.label, "message": message], exitCode: failure.rawValue)
}

func classify(_ error: Error) -> Failure {
    var current: NSError? = error as NSError
    while let e = current {
        if e.domain == LAError.errorDomain, let code = LAError.Code(rawValue: e.code) {
            switch code {
            case .userCancel, .systemCancel, .appCancel, .userFallback:
                return .cancelled
            case .biometryNotAvailable, .passcodeNotSet, .notInteractive:
                return .unavailable
            default:
                return .failed
            }
        }
        if e.domain == TKError.errorDomain, e.code == TKError.Code.canceledByUser.rawValue {
            return .cancelled
        }
        current = e.userInfo[NSUnderlyingErrorKey] as? NSError
    }
    return .failed
}

func describe(_ error: Error) -> String {
    let e = error as NSError
    return "\(e.domain) \(e.code): \(e.localizedDescription)"
}

func accessControl() -> SecAccessControl {
    var error: Unmanaged<CFError>?
    guard let control = SecAccessControlCreateWithFlags(
        nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [.privateKeyUsage, .userPresence], &error
    ) else {
        fail(.unavailable, "Access control: \(error.map { describe($0.takeRetainedValue()) } ?? "unknown")")
    }
    return control
}

func create() -> Never {
    guard SecureEnclave.isAvailable else { fail(.unavailable, "Secure Enclave is not available") }
    do {
        let key = try SecureEnclave.P256.KeyAgreement.PrivateKey(accessControl: accessControl())
        respond([
            "ok": true,
            "keyBlob": key.dataRepresentation.base64EncodedString(),
            "publicKey": key.publicKey.x963Representation.base64EncodedString(),
        ], exitCode: 0)
    } catch {
        fail(classify(error), describe(error))
    }
}

func readRequest() -> [String: Any] {
    let input = FileHandle.standardInput.readDataToEndOfFile()
    guard let object = try? JSONSerialization.jsonObject(with: input) as? [String: Any] else {
        fail(.badInput, "Expected a JSON object on stdin")
    }
    return object
}

func bytes(_ request: [String: Any], _ field: String) -> Data {
    guard let text = request[field] as? String, let data = Data(base64Encoded: text) else {
        fail(.badInput, "Expected \(field) as base64 on stdin")
    }
    return data
}

func peerKey(_ request: [String: Any]) -> P256.KeyAgreement.PublicKey {
    guard let peer = try? P256.KeyAgreement.PublicKey(x963Representation: bytes(request, "peerPublicKey")) else {
        fail(.badInput, "peerPublicKey is not a P-256 point")
    }
    return peer
}

// The system sheet reads "<process name> is trying to <reason>.", hence the binary is named Locret. A request
// names one of these and never supplies text, so the sheet can only ever say what is written here.
let reasons = [
    "unlock": "unlock your chats",
    "open-sealed": "open a sealed chat",
    "seal": "seal a chat",
    "export": "export your vault",
    "export-sealed": "export your sealed chats",
    "recovery-shares": "set up recovery shares",
]

func authenticationContext(_ request: [String: Any]) -> LAContext {
    let name = request["reason"] as? String ?? "unlock"
    guard let reason = reasons[name] else { fail(.badInput, "Unknown reason") }
    let context = LAContext()
    context.localizedReason = reason
    return context
}

func respond(secrets: [any ContiguousBytes]) -> Never {
    for secret in secrets {
        secret.withUnsafeBytes { bytes in
            guard bytes.count == 32 else { fail(.failed, "Unexpected secret length") }
            var sent = 0
            while sent < bytes.count {
                let written = write(STDOUT_FILENO, bytes.baseAddress! + sent, bytes.count - sent)
                if written < 0 && errno == EINTR { continue }
                guard written > 0 else { exit(Failure.failed.rawValue) }
                sent += written
            }
        }
    }
    exit(0)
}

func agree() -> Never {
    guard SecureEnclave.isAvailable else { fail(.unavailable, "Secure Enclave is not available") }
    let request = readRequest()
    let blob = bytes(request, "keyBlob")
    let peer = peerKey(request)
    do {
        let key = try SecureEnclave.P256.KeyAgreement.PrivateKey(
            dataRepresentation: blob, authenticationContext: authenticationContext(request)
        )
        respond(secrets: [try key.sharedSecretFromKeyAgreement(with: peer)])
    } catch {
        fail(classify(error), describe(error))
    }
}

func createHybrid() -> Never {
    guard SecureEnclave.isAvailable else { fail(.unavailable, "Secure Enclave is not available") }
    guard #available(macOS 26, *) else { fail(.unavailable, "ML-KEM in the Secure Enclave needs macOS 26") }
    do {
        let control = accessControl()
        let key = try SecureEnclave.P256.KeyAgreement.PrivateKey(accessControl: control)
        let kem = try SecureEnclave.MLKEM1024.PrivateKey(accessControl: control)
        respond([
            "ok": true,
            "keyBlob": key.dataRepresentation.base64EncodedString(),
            "publicKey": key.publicKey.x963Representation.base64EncodedString(),
            "kemKeyBlob": kem.dataRepresentation.base64EncodedString(),
            "kemPublicKey": kem.publicKey.rawRepresentation.base64EncodedString(),
        ], exitCode: 0)
    } catch {
        fail(classify(error), describe(error))
    }
}

// One context for both keys, so one Touch ID check can cover the pair.
func agreeHybrid() -> Never {
    guard SecureEnclave.isAvailable else { fail(.unavailable, "Secure Enclave is not available") }
    guard #available(macOS 26, *) else { fail(.unavailable, "ML-KEM in the Secure Enclave needs macOS 26") }
    let request = readRequest()
    let blob = bytes(request, "keyBlob")
    let peer = peerKey(request)
    let kemBlob = bytes(request, "kemKeyBlob")
    let ciphertext = bytes(request, "kemCiphertext")
    let context = authenticationContext(request)
    do {
        let key = try SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: blob, authenticationContext: context)
        let kem = try SecureEnclave.MLKEM1024.PrivateKey(dataRepresentation: kemBlob, authenticationContext: context)
        let secret = try key.sharedSecretFromKeyAgreement(with: peer)
        let kemSecret = try kem.decapsulate(ciphertext)
        respond(secrets: [secret, kemSecret])
    } catch {
        fail(classify(error), describe(error))
    }
}

switch CommandLine.arguments.dropFirst().first {
case "create": create()
case "agree": agree()
case "create-hybrid": createHybrid()
case "agree-hybrid": agreeHybrid()
default: fail(.badInput, "Usage: Locret create | agree | create-hybrid | agree-hybrid, with a request on stdin to agree")
}
