// The people in pictures, with Apple Vision body pose (VNDetectHumanBodyPoseRequest), for the cutter's person_reader.
// Usage: read_people <picture> [<picture> ...]
// Prints one line per picture: "<file name>" then, for each person found, " box x y w h" (pixels, origin top-left) around the
// joints Vision is sure of (confidence over 0.3), and " head x y w h", the head drawn around the nose, eyes and ears (two or more of them; the neck is left out, since a pose that joins two
// people can put one's neck under the other's face), and " legs x y w h", the legs and feet from the hips down (hips, knees and
// ankles, the feet drawn below the ankles a third of a shin long and as wide), so a caption can keep clear of each person's head,
// legs and feet and cover only the torso. A picture it cannot read prints "<file name> unreadable".
import Foundation
import Vision
import AppKit

let headJoints: [VNHumanBodyPoseObservation.JointName] = [.nose, .leftEye, .rightEye, .leftEar, .rightEar]
let hipJoints: [VNHumanBodyPoseObservation.JointName] = [.leftHip, .rightHip, .root]
let kneeJoints: [VNHumanBodyPoseObservation.JointName] = [.leftKnee, .rightKnee]
let ankleJoints: [VNHumanBodyPoseObservation.JointName] = [.leftAnkle, .rightAnkle]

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
        let head = sure.filter { headJoints.contains($0.key) }.values.map { $0.location }
        if head.count >= 2 {
            // the face points span about the head's width at eye height: the head is that wide and 1.4 times as tall, its eyes a
            // little above its middle
            let xs = head.map { Double($0.x) * W }, ys = head.map { (1 - Double($0.y)) * H }
            let side = max(xs.max()! - xs.min()!, ys.max()! - ys.min()!, 8)
            let cx = (xs.max()! + xs.min()!) / 2, cy = (ys.max()! + ys.min()!) / 2, tall = side * 1.4
            line += String(format: " head %.0f %.0f %.0f %.0f", cx - side / 2, cy - tall * 0.55, side, tall)
        }
        // legs: only when a knee or an ankle is seen; from the hips (the torso's bottom) down to below the ankles by the feet
        let at = { (names: [VNHumanBodyPoseObservation.JointName]) in sure.filter { names.contains($0.key) }.values.map { CGPoint(x: Double($0.location.x) * W, y: (1 - Double($0.location.y)) * H) } }
        let hips = at(hipJoints), knees = at(kneeJoints), ankles = at(ankleJoints)
        let lower = knees + ankles
        if !lower.isEmpty {
            let pts = hips + lower
            let top = (hips.isEmpty ? lower : hips).map { $0.y }.min()!
            let kneeY = knees.isEmpty ? top : knees.map { $0.y }.reduce(0, +) / Double(knees.count)
            let low = pts.map { $0.y }.max()!
            let foot = max(ankles.isEmpty ? (low - top) * 0.15 : (low - kneeY) / 3, 8)
            let x0 = pts.map { $0.x }.min()! - (ankles.isEmpty ? 0 : foot), x1 = pts.map { $0.x }.max()! + (ankles.isEmpty ? 0 : foot)
            line += String(format: " legs %.0f %.0f %.0f %.0f", x0, top, x1 - x0, low + foot - top)
        }
    }
    print(line)
}
