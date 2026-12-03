import Foundation
// The words a picture shows, read by the computer's own text recognition (Vision, accurate, no language correction):
// text_in_picture.py compiles this once into its work folder and runs it on one frame per recording.
import Vision
import AppKit
// Prints one JSON line per image: {"image", "words": [{"text", "confidence", "height"}]}
for path in CommandLine.arguments.dropFirst() {
    guard let img = NSImage(contentsOfFile: path), let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
        print("{\"image\": \"\(path)\", \"error\": \"unreadable\"}"); continue }
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = .accurate
    req.usesLanguageCorrection = false
    try? VNImageRequestHandler(cgImage: cg, options: [:]).perform([req])
    var words: [[String: Any]] = []
    for o in req.results ?? [] { if let c = o.topCandidates(1).first {
        words.append(["text": c.string, "confidence": c.confidence, "height": o.boundingBox.height]) } }
    let data = try! JSONSerialization.data(withJSONObject: ["image": path, "words": words])
    print(String(data: data, encoding: .utf8)!)
}
