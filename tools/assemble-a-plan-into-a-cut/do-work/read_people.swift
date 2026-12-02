// The people in pictures, with Apple Vision body pose (VNDetectHumanBodyPoseRequest), for the cutter's person_reader.
// Usage: read_people <picture> [<picture> ...]
// Prints one line per picture: "<file name>" then, for each person found, " box x y w h" (pixels, origin top-left) around the
// joints Vision is sure of (confidence over 0.3), and " head x y w h" around the nose, eyes, ears and neck, so graphics can keep
// clear of each person's head and may cover the body. A picture it cannot read prints "<file name> unreadable".
import Foundation
import Vision
import AppKit

let headJoints: [VNHumanBodyPoseObservation.JointName] = [.nose, .leftEye, .rightEye, .leftEar, .rightEar, .neck]

func boxText(_ label: String, _ pts: [CGPoint], _ W: Double, _ H: Double) -> String {
    guard !pts.isEmpty else { return "" }
    let xs = pts.map { Double($0.x) * W }, ys = pts.map { (1 - Double($0.y)) * H }
    return String(format: " %@ %.0f %.0f %.0f %.0f", label, xs.min()!, ys.min()!, xs.max()! - xs.min()!, ys.max()! - ys.min()!)
}

for path in CommandLine.arguments.dropFirst() {
    let name = (path as NSString).lastPathComponent
    guard let img = NSImage(contentsOfFile: path), let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else { print("\(name) unreadable"); continue }
    let req = VNDetectHumanBodyPoseRequest()
    try? VNImageRequestHandler(cgImage: cg, options: [:]).perform([req])
    let W = Double(cg.width), H = Double(cg.height)
    var line = name
    for p in req.results ?? [] {
        guard let joints = try? p.recognizedPoints(.all) else { continue }
        let sure = joints.filter { $0.value.confidence > 0.3 }
        line += boxText("box", sure.values.map { $0.location }, W, H)
        line += boxText("head", sure.filter { headJoints.contains($0.key) }.values.map { $0.location }, W, H)
    }
    print(line)
}
