import Darwin
import FluidAudio
import Foundation

// Answers the OpenAI transcription shape on 127.0.0.1 only, one request at a time, with Parakeet on the Apple
// Neural Engine (FluidAudio). The model is loaded once at start; the calls follow the ones in Glide's
// Sources/GlideCore/Voice/FluidAudioSTT.swift (MIT, wrong-nebula, commit bfecd2eb9fdfb665f476af2eb91fb63033ca032e).
//   hear-on-the-neural-engine [--port 8180] [--model ultra|v3|v2]
//   GET /                          -> {"status":"ok","model":"..."}
//   POST /v1/audio/transcriptions  -> multipart `file` (any audio ffmpeg-free decoders read: wav, m4a, mp3, flac) -> {"text":"..."}

let args = Array(CommandLine.arguments.dropFirst())
func option(_ name: String, _ fallback: String) -> String {
    guard let i = args.firstIndex(of: name), i + 1 < args.count else { return fallback }
    return args[i + 1]
}
let port = UInt16(option("--port", "8180")) ?? 8180
let modelName = option("--model", "ultra")
let versions: [String: AsrModelVersion] = ["ultra": .ultra, "v3": .v3, "v2": .v2]
guard let version = versions[modelName] else {
    FileHandle.standardError.write(Data("--model is one of: ultra, v3, v2\n".utf8))
    exit(2)
}

func writeAll(_ fd: Int32, _ data: Data) {
    var sent = 0
    data.withUnsafeBytes { raw in
        while sent < data.count {
            let n = send(fd, raw.baseAddress! + sent, data.count - sent, 0)
            if n <= 0 { return }
            sent += n
        }
    }
}

func reply(_ fd: Int32, _ status: String, _ object: [String: String]) {
    let body = (try? JSONEncoder().encode(object)) ?? Data("{}".utf8)
    let head = "HTTP/1.1 \(status)\r\nContent-Type: application/json\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
    writeAll(fd, Data(head.utf8) + body)
}

func readRequest(_ fd: Int32) -> (head: String, body: Data)? {
    var buffer = Data()
    var chunk = [UInt8](repeating: 0, count: 65536)
    let separator = Data("\r\n\r\n".utf8)
    var headEnd = buffer.range(of: separator)
    while headEnd == nil {
        let n = recv(fd, &chunk, chunk.count, 0)
        if n <= 0 { return nil }
        buffer.append(chunk, count: n)
        headEnd = buffer.range(of: separator)
    }
    guard let end = headEnd else { return nil }
    let head = String(decoding: buffer[..<end.lowerBound], as: UTF8.self)
    var body = Data(buffer[end.upperBound...])
    let length = head.split(separator: "\r\n").compactMap { line -> Int? in
        let lower = line.lowercased()
        return lower.hasPrefix("content-length:") ? Int(lower.dropFirst(15).trimmingCharacters(in: .whitespaces)) : nil
    }.first ?? 0
    while body.count < length {
        let n = recv(fd, &chunk, chunk.count, 0)
        if n <= 0 { return nil }
        body.append(chunk, count: n)
    }
    return (head, body)
}

/// The bytes and file name of the multipart part named `file`.
func filePart(head: String, body: Data) -> (name: String, bytes: Data)? {
    guard let line = head.split(separator: "\r\n").first(where: { $0.lowercased().hasPrefix("content-type:") }),
          let range = line.range(of: "boundary=") else { return nil }
    let boundary = line[range.upperBound...].trimmingCharacters(in: CharacterSet(charactersIn: "\" "))
    let delimiter = Data("--\(boundary)".utf8)
    var cursor = body.startIndex
    while let hit = body.range(of: delimiter, in: cursor..<body.endIndex) {
        let start = hit.upperBound
        guard let next = body.range(of: delimiter, in: start..<body.endIndex) else { return nil }
        let part = body[start..<next.lowerBound]
        cursor = next.lowerBound
        guard let split = part.range(of: Data("\r\n\r\n".utf8)) else { continue }
        let header = String(decoding: part[..<split.lowerBound], as: UTF8.self)
        guard header.contains("name=\"file\"") else { continue }
        var content = Data(part[split.upperBound...])
        if content.suffix(2) == Data("\r\n".utf8) { content.removeLast(2) }
        let file = header.range(of: "filename=\"").flatMap { r in header[r.upperBound...].split(separator: "\"").first.map(String.init) } ?? "piece.wav"
        return (file, content)
    }
    return nil
}

let models = try await AsrModels.downloadAndLoad(version: version)
let manager = AsrManager(config: .default)
try await manager.loadModels(models)

let listener = socket(AF_INET, SOCK_STREAM, 0)
var reuse: Int32 = 1
setsockopt(listener, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))
var address = sockaddr_in()
address.sin_family = sa_family_t(AF_INET)
address.sin_port = port.bigEndian
address.sin_addr.s_addr = inet_addr("127.0.0.1")
let bound = withUnsafePointer(to: &address) {
    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(listener, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
}
guard bound == 0, listen(listener, 8) == 0 else {
    FileHandle.standardError.write(Data("cannot listen on 127.0.0.1:\(port)\n".utf8))
    exit(1)
}
print("listening on 127.0.0.1:\(port) model \(modelName)")
fflush(stdout)

while true {
    let connection = accept(listener, nil, nil)
    if connection < 0 { continue }
    defer { close(connection) }
    guard let request = readRequest(connection) else { continue }
    let first = request.head.split(separator: "\r\n").first.map(String.init) ?? ""
    if first.hasPrefix("GET ") {
        reply(connection, "200 OK", ["status": "ok", "model": modelName])
        continue
    }
    guard first.hasPrefix("POST /v1/audio/transcriptions"), let part = filePart(head: request.head, body: request.body) else {
        reply(connection, "400 Bad Request", ["error": "POST /v1/audio/transcriptions with a multipart `file`"])
        continue
    }
    let url = FileManager.default.temporaryDirectory
        .appendingPathComponent("hear-\(UUID().uuidString)." + (part.name.split(separator: ".").last.map(String.init) ?? "wav"))
    defer { try? FileManager.default.removeItem(at: url) }
    do {
        try part.bytes.write(to: url)
        var state = try TdtDecoderState(decoderLayers: await manager.decoderLayerCount)
        let result = try await manager.transcribe(url, decoderState: &state)
        reply(connection, "200 OK", ["text": result.text.trimmingCharacters(in: .whitespacesAndNewlines)])
    } catch {
        reply(connection, "500 Internal Server Error", ["error": "\(error)"])
    }
}
