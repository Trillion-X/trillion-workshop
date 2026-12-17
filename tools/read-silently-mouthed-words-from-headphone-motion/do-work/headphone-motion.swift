// tools/read-silently-mouthed-words-from-headphone-motion/do-work/headphone-motion.swift
//
// Reads head motion from headphones that track it (AirPods Pro, AirPods 3 and newer, AirPods Max, some Beats) through
// macOS CoreMotion's CMHeadphoneMotionManager. It is a Mac app (an .app bundle with an Info.plist that carries the Motion
// usage words), started with `open -n -W <bundle> --args ... --out PATH`, so macOS asks Motion access of this app itself
// and shows its Allow box. It writes one JSON line to PATH when it ends, then quits:
//   --check                     {"status": {available, authorization, connected (null until Motion is allowed), loc, hz}}
//   --seconds N                 {"take": {loc, hz, samples: [{t, rr, ua}]}, "status": {...}}  (N seconds from the first sample)
//   --until-stdin-closes        the same take, ended when the file named by --stop-file appears (a push-to-talk caller
//                               writes it on release; an app started by open has no standard input to close)
// A refusal is {"error": "...", "status": {...}}. t is seconds (CMLogItem.timestamp), rr rotation rate in rad/s, ua user
// acceleration in g, both [x, y, z]; loc is the bud that has the sensor (left, right, default or unknown).
// The way CoreMotion is read follows silent-speech's MotionStreamer.swift (https://github.com/Spiro-12/silent-speech,
// commit 5c0c849555), Copyright (c) 2026 Spiro El Khoury, MIT License (notice in third-party-licences.txt).
import AppKit
import CoreMotion
import Foundation

struct Arguments {
    var check = false
    var seconds: Double? = nil
    var untilStdinCloses = false
    var wait: Double = 5
    var out = ""
    var stopFile: String? = nil
}

func parse(_ words: [String]) -> Arguments? {
    var a = Arguments()
    var i = 0
    while i < words.count {
        switch words[i] {
        case "--check": a.check = true
        case "--until-stdin-closes": a.untilStdinCloses = true
        case "--seconds":
            i += 1
            guard i < words.count, let v = Double(words[i]), v > 0 else { return nil }
            a.seconds = v
        case "--wait":
            i += 1
            guard i < words.count, let v = Double(words[i]), v > 0 else { return nil }
            a.wait = v
        case "--out":
            i += 1
            guard i < words.count, !words[i].isEmpty else { return nil }
            a.out = words[i]
        case "--stop-file":
            i += 1
            guard i < words.count, !words[i].isEmpty else { return nil }
            a.stopFile = words[i]
        default: return nil
        }
        i += 1
    }
    let modes = [a.check, a.seconds != nil, a.untilStdinCloses].filter { $0 }.count
    return modes == 1 && !a.out.isEmpty && a.untilStdinCloses == (a.stopFile != nil) ? a : nil
}

/// Writes the one answer line to the --out file, whole or not at all.
func say(_ object: [String: Any], to path: String) {
    let data = (try? JSONSerialization.data(withJSONObject: object, options: [])) ?? Data("{\"error\":\"could not write the answer\"}".utf8)
    try? (data + Data("\n".utf8)).write(to: URL(fileURLWithPath: path), options: .atomic)
}

func authorization() -> String {
    switch CMHeadphoneMotionManager.authorizationStatus() {
    case .authorized: return "authorized"
    case .denied: return "denied"
    case .restricted: return "restricted"
    case .notDetermined: return "not-determined"
    @unknown default: return "unknown"
    }
}

func budLocation(_ location: CMDeviceMotion.SensorLocation) -> String {
    switch location {
    case .default: return "default"
    case .headphoneLeft: return "left"
    case .headphoneRight: return "right"
    @unknown default: return "unknown"
    }
}

func r5(_ x: Double) -> Double { (x * 100_000).rounded() / 100_000 }

final class Listener {
    private let manager = CMHeadphoneMotionManager()
    private let queue: OperationQueue = {
        let q = OperationQueue()
        q.maxConcurrentOperationCount = 1
        return q
    }()
    private let lock = NSLock()
    private var samples: [[String: Any]] = []
    private var firstT: Double? = nil
    private var lastT: Double = 0
    private var loc = "unknown"
    private var lastError: String? = nil
    var onFirstSample: () -> Void = {}
    var onEnough: () -> Void = {}
    var stopAfter: Double? = nil

    var available: Bool { manager.isDeviceMotionAvailable }
    var hasSample: Bool { lock.lock(); defer { lock.unlock() }; return firstT != nil }

    func start() {
        manager.startDeviceMotionUpdates(to: queue) { [weak self] motion, error in
            guard let self = self else { return }
            if let error = error {
                self.lock.lock(); self.lastError = error.localizedDescription; self.lock.unlock()
                return
            }
            guard let m = motion else { return }
            self.lock.lock()
            let wasEmpty = self.firstT == nil
            if wasEmpty { self.firstT = m.timestamp }
            self.lastT = m.timestamp
            self.loc = budLocation(m.sensorLocation)
            self.samples.append([
                "t": r5(m.timestamp),
                "rr": [r5(m.rotationRate.x), r5(m.rotationRate.y), r5(m.rotationRate.z)],
                "ua": [r5(m.userAcceleration.x), r5(m.userAcceleration.y), r5(m.userAcceleration.z)],
            ])
            let reached = self.stopAfter.map { m.timestamp - (self.firstT ?? m.timestamp) >= $0 } ?? false
            self.lock.unlock()
            if wasEmpty { DispatchQueue.main.async(execute: self.onFirstSample) }
            if reached { DispatchQueue.main.async(execute: self.onEnough) }
        }
    }

    func stop() { manager.stopDeviceMotionUpdates() }

    func status(connected: Bool?) -> [String: Any] {
        lock.lock(); defer { lock.unlock() }
        var s: [String: Any] = ["available": available, "authorization": authorization(), "connected": connected.map { $0 as Any } ?? NSNull(), "loc": loc, "hz": hz()]
        if let e = lastError { s["said"] = e }
        return s
    }

    private func hz() -> Double {
        guard let f = firstT, samples.count > 1, lastT > f else { return 0 }
        return r5(Double(samples.count - 1) / (lastT - f))
    }

    func take() -> [String: Any] {
        lock.lock(); defer { lock.unlock() }
        return ["loc": loc, "hz": hz(), "samples": samples]
    }
}

guard let args = parse(Array(CommandLine.arguments.dropFirst())) else {
    FileHandle.standardError.write(Data("give --out PATH and exactly one of --check, --seconds N or --until-stdin-closes with --stop-file PATH (and optionally --wait N, the seconds to wait for the first sample)\n".utf8))
    exit(2)
}

/// Runs one request on the main run loop of the app, writes its answer and quits the app.
final class Reader: NSObject, NSApplicationDelegate {
    private let args: Arguments
    private let listener = Listener()
    private var finished = false

    init(_ args: Arguments) { self.args = args }

    private func finish(_ answer: [String: Any]) {
        guard !finished else { return }
        finished = true
        listener.stop()
        say(answer, to: args.out)
        NSApp.terminate(nil)
    }

    private func fail(_ words: String, connected: Bool?) {
        finish(["error": words, "status": listener.status(connected: connected)])
    }

    private func endTake() {
        finish(["take": listener.take(), "status": listener.status(connected: true)])
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.activate(ignoringOtherApps: true)
        guard listener.available else {
            fail("this Mac reports no headphone motion; connect AirPods Pro, AirPods (3rd generation or newer) or AirPods Max as this Mac's audio output", connected: false)
            return
        }
        if args.check && authorization() != "authorized" {
            // Starting the motion asks for access, which shows a prompt; a check only says where access stands.
            finish(["status": listener.status(connected: nil)])
            return
        }
        listener.stopAfter = args.seconds
        listener.onFirstSample = { [self] in firstSampleArrived() }
        listener.onEnough = { [self] in endTake() }
        listener.start()
        Timer.scheduledTimer(withTimeInterval: args.wait, repeats: false) { [self] _ in
            guard !listener.hasSample else { return }
            let status = listener.status(connected: false)
            if args.check {
                finish(["status": status])
                return
            }
            let why = status["authorization"] as? String == "authorized"
                ? "no headphone motion arrived in \(args.wait) s; put the AirPods in your ears and make them this Mac's audio output"
                : "no headphone motion arrived in \(args.wait) s and Motion access is \(status["authorization"] ?? "unknown"); allow Motion & Fitness for headphone-motion in System Settings > Privacy & Security"
            fail(why, connected: false)
        }
    }

    private func firstSampleArrived() {
        if args.check {
            Timer.scheduledTimer(withTimeInterval: 1, repeats: false) { [self] _ in
                finish(["status": listener.status(connected: true)])
            }
        } else if let stopFile = args.stopFile {
            Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { [self] timer in
                guard FileManager.default.fileExists(atPath: stopFile) else { return }
                timer.invalidate()
                endTake()
            }
        } else if let seconds = args.seconds {
            Timer.scheduledTimer(withTimeInterval: seconds + 2, repeats: false) { [self] _ in endTake() }
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let reader = Reader(args)
app.delegate = reader
app.run()
