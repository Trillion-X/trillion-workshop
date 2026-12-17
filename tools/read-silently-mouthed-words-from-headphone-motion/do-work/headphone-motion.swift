// tools/read-silently-mouthed-words-from-headphone-motion/do-work/headphone-motion.swift
//
// Reads head motion from headphones that track it (AirPods Pro, AirPods 3 and newer, AirPods Max, some Beats) through
// macOS CoreMotion's CMHeadphoneMotionManager, and prints one JSON line when it ends:
//   --check                     {"status": {available, authorization, connected (null until Motion is allowed), loc, hz}}
//   --seconds N                 {"take": {loc, hz, samples: [{t, rr, ua}]}, "status": {...}}  (N seconds from the first sample)
//   --until-stdin-closes        the same take, ended when standard input closes (a push-to-talk caller closes it on release)
// A refusal is {"error": "...", "status": {...}}. t is seconds (CMLogItem.timestamp), rr rotation rate in rad/s, ua user
// acceleration in g, both [x, y, z]; loc is the bud that has the sensor (left, right, default or unknown).
// The way CoreMotion is read follows silent-speech's MotionStreamer.swift (https://github.com/Spiro-12/silent-speech,
// commit 5c0c849555), Copyright (c) 2026 Spiro El Khoury, MIT License (notice in third-party-licences.txt).
import CoreMotion
import Foundation

struct Arguments {
    var check = false
    var seconds: Double? = nil
    var untilStdinCloses = false
    var wait: Double = 5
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
        default: return nil
        }
        i += 1
    }
    let modes = [a.check, a.seconds != nil, a.untilStdinCloses].filter { $0 }.count
    return modes == 1 ? a : nil
}

func say(_ object: [String: Any]) {
    let data = (try? JSONSerialization.data(withJSONObject: object, options: [])) ?? Data("{\"error\":\"could not write the answer\"}".utf8)
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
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
    let firstSample = DispatchSemaphore(value: 0)
    let enough = DispatchSemaphore(value: 0)
    var stopAfter: Double? = nil

    var available: Bool { manager.isDeviceMotionAvailable }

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
            if wasEmpty { self.firstSample.signal() }
            if reached { self.enough.signal() }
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
    say(["error": "give exactly one of --check, --seconds N or --until-stdin-closes (and optionally --wait N, the seconds to wait for the first sample)"])
    exit(2)
}

// macOS asks Motion access of the responsible process and reads NSMotionUsageDescription from its Info.plist; started from
// a terminal or an agent, that is the terminal, which has no such key, and TCC ends the process (SIGABRT, "attempted to
// access privacy-sensitive data without a usage description"; measured Dec 16 2026). So this program, built as an app
// bundle that carries the key, starts itself again as its own responsible process (responsibility_spawnattrs_setdisclaim)
// with the same standard input, output and error, and answers with its exit status.
let disclaimedMark = "HEADPHONE_MOTION_RESPONSIBLE_FOR_ITSELF"
if ProcessInfo.processInfo.environment[disclaimedMark] == nil, let path = Bundle.main.executablePath {
    typealias Disclaim = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32
    var attributes: posix_spawnattr_t? = nil
    posix_spawnattr_init(&attributes)
    if let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_spawnattrs_setdisclaim") {
        _ = unsafeBitCast(symbol, to: Disclaim.self)(&attributes, 1)
    }
    let environment = ProcessInfo.processInfo.environment.map { "\($0.key)=\($0.value)" } + ["\(disclaimedMark)=1"]
    let argv: [UnsafeMutablePointer<CChar>?] = ([path] + Array(CommandLine.arguments.dropFirst())).map { strdup($0) } + [nil]
    let envp: [UnsafeMutablePointer<CChar>?] = environment.map { strdup($0) } + [nil]
    var child: pid_t = 0
    let spawned = posix_spawn(&child, path, nil, &attributes, argv, envp)
    posix_spawnattr_destroy(&attributes)
    guard spawned == 0 else {
        say(["error": "could not start the motion reader as its own process (posix_spawn \(spawned))"])
        exit(1)
    }
    var status: Int32 = 0
    while waitpid(child, &status, 0) == -1 && errno == EINTR {}
    let exited = (status & 0x7f) == 0
    if !exited {
        say(["error": "the motion reader stopped on signal \(status & 0x7f); if it was SIGABRT, macOS refused Motion access to it: allow Motion & Fitness for headphone-motion in System Settings > Privacy & Security"])
        exit(1)
    }
    exit((status >> 8) & 0xff)
}

let listener = Listener()
guard listener.available else {
    say(["error": "this Mac reports no headphone motion; connect AirPods Pro, AirPods (3rd generation or newer) or AirPods Max as this Mac's audio output", "status": listener.status(connected: false)])
    exit(1)
}
if args.check && authorization() != "authorized" {
    // Starting the motion asks for access, which shows a prompt; a check only says where access stands.
    say(["status": listener.status(connected: nil)])
    exit(0)
}
listener.stopAfter = args.seconds
listener.start()
let arrived = listener.firstSample.wait(timeout: .now() + args.wait) == .success
if !arrived {
    listener.stop()
    let status = listener.status(connected: false)
    if args.check {
        say(["status": status])
        exit(0)
    }
    let why = status["authorization"] as? String == "authorized"
        ? "no headphone motion arrived in \(args.wait) s; put the AirPods in your ears and make them this Mac's audio output"
        : "no headphone motion arrived in \(args.wait) s and Motion access is \(status["authorization"] ?? "unknown"); allow Motion & Fitness for the app that runs this in System Settings > Privacy & Security"
    say(["error": why, "status": status])
    exit(1)
}
if args.check {
    Thread.sleep(forTimeInterval: 1)
    listener.stop()
    say(["status": listener.status(connected: true)])
    exit(0)
}
if args.untilStdinCloses {
    _ = FileHandle.standardInput.readDataToEndOfFile()
} else if let seconds = args.seconds {
    _ = listener.enough.wait(timeout: .now() + seconds + 2)
}
listener.stop()
say(["take": listener.take(), "status": listener.status(connected: true)])
