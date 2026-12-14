// The face in pictures, with Apple Vision face landmarks (VNDetectFaceLandmarksRequest), for the cutter's face_reader.
// Usage: swift read_faces.swift <picture> [<picture> ...]   (run from the installed tree by /usr/bin/swift; nothing to install)
// Prints one line per picture, in order, the line faces.py parses:
//   "<file name> eyes <open> (L <left> R <right>) mouth <open> box <x> <y> <w> <h>"
// for the largest face: each eye's openness is its contour's height over its width, <open> their mean, the mouth's the inner
// lips' height over width (-1 when Vision drew no contour for it), the box in pixels from the top left. A picture with no face
// prints "<file name> no face"; one it cannot read prints "<file name> unreadable". The same numbers as
// tools/check-a-rendered-video/do-work/rendercheck/vision_landmarks.py --output text, with no Python bindings needed.
import Foundation
import Vision
import AppKit

func openness(_ region: VNFaceLandmarkRegion2D?) -> Double {
    guard let region = region, region.pointCount >= 3 else { return -1 }
    let pts = region.normalizedPoints
    let xs = pts.map { Double($0.x) }, ys = pts.map { Double($0.y) }
    let w = xs.max()! - xs.min()!
    return w > 0 ? (ys.max()! - ys.min()!) / w : -1
}

for path in CommandLine.arguments.dropFirst() {
    let name = (path as NSString).lastPathComponent
    guard let img = NSImage(contentsOfFile: path), let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
        print("\(name) unreadable"); continue
    }
    let req = VNDetectFaceLandmarksRequest()
    try? VNImageRequestHandler(cgImage: cg, options: [:]).perform([req])
    let W = Double(cg.width), H = Double(cg.height)
    let found = (req.results ?? []).filter { $0.landmarks != nil }
    guard let face = found.max(by: { $0.boundingBox.width * $0.boundingBox.height < $1.boundingBox.width * $1.boundingBox.height }),
          let marks = face.landmarks else {
        print("\(name) no face"); continue
    }
    let left = openness(marks.leftEye), right = openness(marks.rightEye), mouth = openness(marks.innerLips)
    let b = face.boundingBox
    print(String(format: "%@ eyes %.3f (L %.3f R %.3f) mouth %.3f box %.0f %.0f %.0f %.0f", name, (left + right) / 2, left, right, mouth,
                 Double(b.origin.x) * W, (1 - Double(b.origin.y + b.size.height)) * H, Double(b.size.width) * W,
                 Double(b.size.height) * H))
}
