// Holds no state: the main process keeps the opaque key blob and sends it back on every use.
// Protocol: one command in argv[1], one JSON object on stdin (agree only), one JSON object on stdout.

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

func agree() -> Never {
    guard SecureEnclave.isAvailable else { fail(.unavailable, "Secure Enclave is not available") }
    let input = FileHandle.standardInput.readDataToEndOfFile()
    guard
        let object = try? JSONSerialization.jsonObject(with: input) as? [String: Any],
        let blobText = object["keyBlob"] as? String, let blob = Data(base64Encoded: blobText),
        let peerText = object["peerPublicKey"] as? String, let peerData = Data(base64Encoded: peerText),
        let peer = try? P256.KeyAgreement.PublicKey(x963Representation: peerData)
    else {
        fail(.badInput, "Expected {keyBlob, peerPublicKey} as base64 on stdin")
    }
    let context = LAContext()
    // The system sheet reads "<process name> is trying to <reason>.", hence the binary is named Locret.
    context.localizedReason = "unlock your chats"
    do {
        let key = try SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: blob, authenticationContext: context)
        let secret = try key.sharedSecretFromKeyAgreement(with: peer)
        let encoded = secret.withUnsafeBytes { Data($0).base64EncodedString() }
        respond(["ok": true, "sharedSecret": encoded], exitCode: 0)
    } catch {
        fail(classify(error), describe(error))
    }
}

switch CommandLine.arguments.dropFirst().first {
case "create": create()
case "agree": agree()
default: fail(.badInput, "Usage: Locret create | Locret agree < request.json")
}
