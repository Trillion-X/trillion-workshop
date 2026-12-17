// The Mac's native screen reader for tools/drive-the-screen: one long-lived program, built once with swiftc
// (native/build-the-screen-reader.sh), so no interpreter and no xcrun starts at run time. One JSON request per line on
// standard input, one JSON answer per line on standard output; a change the app announces is pushed as its own line
// ({"pushed": ...}) the moment the app tells it, with no polling. Nothing here names an app or a control: the caller names
// the app, the role and the name it wants.
//
//   read   {app|pid, max_nodes, max_depth, changes}   the app's tree in the same rows as read-data/screen-driver.js read
//   find   {app|pid, role, name, max_nodes}           one element by role and name; a repeat is answered from the element
//                                                     found last time while that element still has that role and name
//   press  {app|pid, role, name, action}              find, then perform the action (AXPress) on the element itself
//   set    {app|pid, role, name, attribute, value}    find, then set the attribute (AXValue) on the element itself
//   watch  {app|pid, notifications}                   push each named notification the app sends, until unwatch
//   unwatch {app|pid}
//   set_app_attribute {app|pid, attribute, value}     an app-level switch, e.g. Electron's AXManualAccessibility
//
// Every answer carries ms, the time this program spent on it. Times in pushes are milliseconds since 1970.
import Cocoa
import ApplicationServices
import Carbon

func nowMs() -> Double { Date().timeIntervalSince1970 * 1000 }
func tick() -> Double { Double(DispatchTime.now().uptimeNanoseconds) / 1_000_000 }

let outLock = NSLock()
func send(_ value: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: value) else { return }
  outLock.lock()
  FileHandle.standardOutput.write(data + Data([10]))
  outLock.unlock()
}

struct Refusal: Error { let words: String }

func appFor(_ request: [String: Any]) throws -> NSRunningApplication {
  if let pid = request["pid"] as? Int {
    if let app = NSRunningApplication(processIdentifier: pid_t(pid)) { return app }
    throw Refusal(words: "No running app has process \(pid).")
  }
  if let name = request["app"] as? String {
    let wanted = name.lowercased()
    if let app = NSWorkspace.shared.runningApplications.first(where: {
      [$0.localizedName, $0.bundleIdentifier, $0.executableURL?.lastPathComponent].compactMap { $0?.lowercased() }.contains(wanted)
    }) { return app }
    throw Refusal(words: "No running app is called \(name).")
  }
  if let app = NSWorkspace.shared.frontmostApplication { return app }
  throw Refusal(words: "An app is needed.")
}

// Per-app switches are DATA: the settings file named first (read-data/drive-the-screen.json) lists under
// `app_accessibility.rows` what an app's bundle holds and which app-level attributes to set before its first read, such
// as Electron's AXManualAccessibility, without which a Chromium app answers only its menus.
struct AppSwitch { let bundleHas: String; let attributes: [String: Bool] }
let appSwitches: [AppSwitch] = {
  guard CommandLine.arguments.count > 1, let data = FileManager.default.contents(atPath: CommandLine.arguments[1]),
        let settings = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
        let rows = (settings["app_accessibility"] as? [String: Any])?["rows"] as? [[String: Any]] else { return [] }
  return rows.compactMap { row in
    guard let has = row["bundle_has"] as? String, let attributes = row["set"] as? [String: Bool] else { return nil }
    return AppSwitch(bundleHas: has, attributes: attributes)
  }
}()

var roots: [pid_t: AXUIElement] = [:]
var switchedOn: [pid_t: [String]] = [:]
func rootFor(_ pid: pid_t) -> AXUIElement {
  if let root = roots[pid] { return root }
  let root = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(root, 1.0)
  roots[pid] = root
  var on: [String] = []
  if let bundle = NSRunningApplication(processIdentifier: pid)?.bundleURL?.path {
    for row in appSwitches where FileManager.default.fileExists(atPath: bundle + "/" + row.bundleHas) {
      for (name, value) in row.attributes.sorted(by: { $0.key < $1.key })
      where AXUIElementSetAttributeValue(root, name as CFString, value ? kCFBooleanTrue : kCFBooleanFalse) == .success { on.append(name) }
    }
  }
  switchedOn[pid] = on
  return root
}

// One round trip to the app answers every attribute a row needs; one trip per attribute is what made the walk slow.
let rowAttributes = ["AXRole", "AXSubrole", "AXTitle", "AXDescription", "AXValue", "AXHelp", "AXIdentifier", "AXEnabled",
                     "AXFocused", "AXPosition", "AXSize", "AXChildren"]

func attributes(_ element: AXUIElement, _ names: [String]) -> [String: AnyObject] {
  var values: CFArray?
  guard AXUIElementCopyMultipleAttributeValues(element, names as CFArray, AXCopyMultipleAttributeOptions(rawValue: 0), &values) == .success,
        let list = values as? [AnyObject] else { return [:] }
  var answer: [String: AnyObject] = [:]
  for (index, name) in names.enumerated() where index < list.count {
    let value = list[index]
    if CFGetTypeID(value) == AXValueGetTypeID(), AXValueGetType(value as! AXValue) == .axError { continue }
    answer[name] = value
  }
  return answer
}

func text(_ value: AnyObject?) -> String? {
  if let string = value as? String { return string }
  if let number = value as? NSNumber { return number.stringValue }
  return nil
}

func frame(_ values: [String: AnyObject]) -> [String: Double]? {
  guard let position = values["AXPosition"], let size = values["AXSize"],
        CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
  var point = CGPoint.zero, extent = CGSize.zero
  guard AXValueGetValue(position as! AXValue, .cgPoint, &point), AXValueGetValue(size as! AXValue, .cgSize, &extent) else { return nil }
  return ["x": Double(point.x), "y": Double(point.y), "width": Double(extent.width), "height": Double(extent.height)]
}

// An app's own children are its windows and its menu bar, as in read-data/screen-driver.js.
func children(_ element: AXUIElement, _ values: [String: AnyObject], isRoot: Bool) -> [AXUIElement] {
  guard isRoot else { return (values["AXChildren"] as? [AXUIElement]) ?? [] }
  var rows: [AXUIElement] = []
  let top = attributes(element, ["AXWindows", "AXMenuBar"])
  rows += (top["AXWindows"] as? [AXUIElement]) ?? []
  if let bar = top["AXMenuBar"], CFGetTypeID(bar) == AXUIElementGetTypeID() { rows.append(bar as! AXUIElement) }
  return rows
}

func actions(_ element: AXUIElement) -> [String] {
  var names: CFArray?
  return AXUIElementCopyActionNames(element, &names) == .success ? (names as? [String]) ?? [] : []
}

func row(_ element: AXUIElement, _ values: [String: AnyObject], _ path: [Int], withActions: Bool = true) -> [String: Any] {
  var row: [String: Any] = ["path": path, "depth": path.count]
  for (field, name) in [("role", "AXRole"), ("subrole", "AXSubrole"), ("title", "AXTitle"), ("description", "AXDescription"),
                        ("help", "AXHelp"), ("identifier", "AXIdentifier")] {
    if let value = text(values[name]) { row[field] = value }
  }
  if let value = text(values["AXValue"]) { row["value"] = String(value.prefix(400)) }
  if let enabled = values["AXEnabled"] as? Bool { row["enabled"] = enabled }
  if let focused = values["AXFocused"] as? Bool { row["focused"] = focused }
  if let box = frame(values) { row["frame"] = box }
  if withActions {
    let names = actions(element)
    if !names.isEmpty { row["actions"] = names }
  }
  return row
}

func appFacts(_ app: NSRunningApplication) -> [String: Any] {
  var facts: [String: Any] = ["name": app.localizedName ?? "", "bundle_id": app.bundleIdentifier ?? "", "pid": Int(app.processIdentifier)]
  if let on = switchedOn[app.processIdentifier], !on.isEmpty { facts["switched_on"] = on }
  return facts
}

func session() -> [String: Any] { (CGSessionCopyCurrentDictionary() as? [String: Any]) ?? [:] }

/// True while the login window or screen saver has the screen: input would go to the lock, never to the app.
func screenIsLocked() -> Bool {
  let locked = session()["CGSSessionScreenIsLocked"]
  return (locked as? Bool) ?? ((locked as? Int) == 1)
}

// Secure Input is the system's own mode in which a password field hides what is typed from other programs; the session
// names the process holding it.
func secureInput() -> [String: Any] {
  guard IsSecureEventInputEnabled() else { return ["enabled": false] }
  var answer: [String: Any] = ["enabled": true]
  if let pid = session()["kCGSSessionSecureInputPID"] as? Int, let holder = NSRunningApplication(processIdentifier: pid_t(pid)) { answer["app"] = appFacts(holder) }
  return answer
}

func pathKey(_ row: [String: Any]) -> String { ((row["path"] as? [Int]) ?? []).map(String.init).joined(separator: ".") }

var lastTree: [pid_t: [String: String]] = [:]

// The fields every read answers, the same as read-data/screen-driver.js read, so a caller reads either the same way.
func readHead() -> [String: Any] {
  let screens = NSScreen.screens, top = screens.first.map { $0.frame.maxY } ?? 0
  let displays: [[String: Any]] = screens.enumerated().map { index, screen in
    ["index": index, "x": Double(screen.frame.minX), "y": Double(top - screen.frame.maxY), "width": Double(screen.frame.width),
     "height": Double(screen.frame.height), "scale": Double(screen.backingScaleFactor), "main": index == 0]
  }
  return ["displays": displays, "secure_input": secureInput(), "frontmost": NSWorkspace.shared.frontmostApplication.map(appFacts) ?? [:],
          "readiness": ["ax_trusted": AXIsProcessTrusted(), "screen_capture": CGPreflightScreenCaptureAccess(), "screen_locked": screenIsLocked()]]
}

func read(_ request: [String: Any]) throws -> [String: Any] {
  var answer = readHead()
  // As the driver script does, a read of an app that is not running answers no app and no elements, not a refusal.
  guard let app = try? appFor(request) else { return answer.merging(["app": [String: Any](), "elements": [Any](), "truncated": false]) { $1 } }
  let maxNodes = request["max_nodes"] as? Int ?? 600, maxDepth = request["max_depth"] as? Int ?? 12
  var elements: [[String: Any]] = [], truncated = false
  func visit(_ element: AXUIElement, _ path: [Int]) {
    if elements.count >= maxNodes { truncated = true; return }
    let values = path.isEmpty ? [:] : attributes(element, rowAttributes)
    if !path.isEmpty { elements.append(row(element, values, path)) }
    if path.count >= maxDepth { return }
    for (index, child) in children(element, values, isRoot: path.isEmpty).enumerated() { visit(child, path + [index]) }
  }
  if AXIsProcessTrusted() { visit(rootFor(app.processIdentifier), []) }
  answer["app"] = appFacts(app)
  answer["truncated"] = truncated
  var keyed: [String: String] = [:]
  for element in elements {
    if let data = try? JSONSerialization.data(withJSONObject: element, options: [.sortedKeys]) { keyed[pathKey(element)] = String(decoding: data, as: UTF8.self) }
  }
  let before = lastTree[app.processIdentifier]
  lastTree[app.processIdentifier] = keyed
  if (request["changes"] as? Bool) == true, let before = before {
    let changed = elements.filter { before[pathKey($0)] != keyed[pathKey($0)] }
    answer["changes"] = true
    answer["elements"] = changed
    answer["removed"] = before.keys.filter { keyed[$0] == nil }.sorted().map { $0.split(separator: ".").compactMap { Int($0) } }
    answer["unchanged"] = elements.count - changed.count
  } else {
    answer["elements"] = elements
  }
  return answer
}

// A name matches a control's title, description or identifier exactly (ignoring case) before it matches part of one.
func names(_ values: [String: AnyObject]) -> [String] {
  ["AXTitle", "AXDescription", "AXIdentifier"].compactMap { text(values[$0])?.lowercased() }.filter { !$0.isEmpty }
}

struct Found { let element: AXUIElement; let path: [Int]; let role: String; let name: String }
var remembered: [String: Found] = [:]

// Each element costs one round trip to the app: the same call that answers its role and names answers its frame and
// children. Its actions are a second trip, made only when the request asks for them (actions: true).
func find(_ request: [String: Any]) throws -> ([String: Any], Found) {
  let app = try appFor(request)
  // With no name, the first control of the role is the one meant (a window's only text area).
  let wantedName = ((request["name"] as? String) ?? "").lowercased(), wantedRole = request["role"] as? String
  guard !wantedName.isEmpty || wantedRole != nil else { throw Refusal(words: "A name or a role is needed.") }
  let withActions = (request["actions"] as? Bool) == true
  func answer(_ found: Found, _ values: [String: AnyObject]) -> [String: Any] {
    var shown = row(found.element, values, found.path, withActions: withActions)
    shown["matched_name"] = found.name
    return shown
  }
  let key = "\(app.processIdentifier)|\(wantedRole ?? "")|\(wantedName)"
  if let known = remembered[key] {
    let values = attributes(known.element, rowAttributes)
    if text(values["AXRole"]) == known.role, known.name.isEmpty || names(values).contains(known.name) {
      return (["found": answer(known, values), "from": "remembered", "visited": 1], known)
    }
    remembered[key] = nil
  }
  guard AXIsProcessTrusted() else { throw Refusal(words: "Accessibility is not allowed for this program.") }
  let maxNodes = request["max_nodes"] as? Int ?? 4000
  // Breadth first: the controls a person names sit near the top of a window, so the search usually stops early.
  var queue: [(AXUIElement, [Int])] = [(rootFor(app.processIdentifier), [])], head = 0
  var partial: (Found, [String: AnyObject])?
  while head < queue.count && head < maxNodes {
    let (element, path) = queue[head]
    head += 1
    let values = path.isEmpty ? [:] : attributes(element, rowAttributes)
    if !path.isEmpty, let role = text(values["AXRole"]), wantedRole == nil || role == wantedRole {
      let have = names(values)
      if wantedName.isEmpty || have.contains(wantedName) {
        let found = Found(element: element, path: path, role: role, name: wantedName)
        remembered[key] = found
        return (["found": answer(found, values), "from": "search", "visited": head], found)
      }
      if partial == nil, let part = have.first(where: { $0.contains(wantedName) }) {
        partial = (Found(element: element, path: path, role: role, name: part), values)
      }
    }
    for (index, child) in children(element, values, isRoot: path.isEmpty).enumerated() { queue.append((child, path + [index])) }
  }
  if let (found, values) = partial {
    remembered[key] = found
    return (["found": answer(found, values), "from": "search", "visited": head, "partial": true], found)
  }
  throw Refusal(words: "No \(wantedRole ?? "control") called \(wantedName) in \(app.localizedName ?? "that app") (\(head) looked at).")
}

func press(_ request: [String: Any]) throws -> [String: Any] {
  var (answer, found) = try find(request)
  let action = (request["action"] as? String) ?? "AXPress"
  let result = AXUIElementPerformAction(found.element, action as CFString)
  guard result == .success else { throw Refusal(words: "The element refused \(action) (\(result.rawValue)).") }
  answer["done"] = action
  answer["done_at_ms"] = nowMs()
  return answer
}

func set(_ request: [String: Any]) throws -> [String: Any] {
  var (answer, found) = try find(request)
  let name = (request["attribute"] as? String) ?? "AXValue"
  let value: CFTypeRef = (request["value"] as? Bool).map { $0 ? kCFBooleanTrue : kCFBooleanFalse } ?? (((request["value"] as? String) ?? "") as CFString)
  let result = AXUIElementSetAttributeValue(found.element, name as CFString, value)
  guard result == .success else { throw Refusal(words: "The element refused a new \(name) (\(result.rawValue)).") }
  answer["done"] = name
  answer["done_at_ms"] = nowMs()
  return answer
}

// Pushes: the app calls back on this program's run loop the moment it posts a notification.
final class Watch {
  let pid: pid_t, name: String, observer: AXObserver
  init(pid: pid_t, name: String, observer: AXObserver) { self.pid = pid; self.name = name; self.observer = observer }
}
var watches: [pid_t: Watch] = [:]
let defaultNotifications = ["AXFocusedUIElementChanged", "AXValueChanged", "AXTitleChanged", "AXSelectedChildrenChanged",
                            "AXSelectedTextChanged", "AXCreated", "AXUIElementDestroyed", "AXWindowCreated", "AXFocusedWindowChanged",
                            "AXMenuOpened", "AXMenuClosed", "AXLayoutChanged", "AXRowCountChanged", "AXSelectedRowsChanged"]

let pushed: AXObserverCallback = { _, element, notification, refcon in
  let at = nowMs()
  guard let refcon = refcon else { return }
  let watch = Unmanaged<Watch>.fromOpaque(refcon).takeUnretainedValue()
  var push: [String: Any] = ["app": watch.name, "pid": Int(watch.pid), "notification": notification as String, "at_ms": at]
  let values = attributes(element, ["AXRole", "AXTitle", "AXDescription", "AXValue"])
  if let role = text(values["AXRole"]) { push["role"] = role }
  if let name = text(values["AXTitle"]) ?? text(values["AXDescription"]) { push["name"] = name }
  if let value = text(values["AXValue"]) { push["value"] = String(value.prefix(200)) }
  send(["pushed": push])
}

func watch(_ request: [String: Any]) throws -> [String: Any] {
  let app = try appFor(request)
  let pid = app.processIdentifier
  _ = unwatch(pid)
  var made: AXObserver?
  guard AXObserverCreate(pid, pushed, &made) == .success, let observer = made else { throw Refusal(words: "The app would not take a watcher.") }
  let held = Watch(pid: pid, name: app.localizedName ?? "", observer: observer)
  let refcon = Unmanaged.passUnretained(held).toOpaque()
  var on: [String] = [], refused: [String: Int] = [:]
  for name in (request["notifications"] as? [String]) ?? defaultNotifications {
    let result = AXObserverAddNotification(observer, rootFor(pid), name as CFString, refcon)
    if result == .success || result == .notificationAlreadyRegistered { on.append(name) } else { refused[name] = Int(result.rawValue) }
  }
  CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .defaultMode)
  watches[pid] = held
  return ["watching": on, "refused": refused, "app": appFacts(app)]
}

func unwatch(_ pid: pid_t) -> [String: Any] {
  guard let held = watches.removeValue(forKey: pid) else { return ["watching": [String]()] }
  CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(held.observer), .defaultMode)
  return ["watching": [String](), "pid": Int(pid)]
}

func setAppAttribute(_ request: [String: Any]) throws -> [String: Any] {
  let app = try appFor(request)
  guard let name = request["attribute"] as? String else { throw Refusal(words: "An attribute is needed.") }
  let value: CFTypeRef = (request["value"] as? Bool ?? true) ? kCFBooleanTrue : kCFBooleanFalse
  let result = AXUIElementSetAttributeValue(rootFor(app.processIdentifier), name as CFString, value)
  return ["set": name, "ok": result == .success, "code": Int(result.rawValue), "app": appFacts(app)]
}

func answer(_ line: String) -> [String: Any] {
  let started = tick()
  var reply: [String: Any]
  var id: Any?
  do {
    guard let request = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any],
          let command = request["command"] as? String else { throw Refusal(words: "A command is needed.") }
    id = request["id"]
    switch command {
    case "read": reply = try read(request)
    case "find": reply = try find(request).0
    case "press": reply = try press(request)
    case "set": reply = try set(request)
    case "watch": reply = try watch(request)
    case "unwatch": reply = unwatch(try appFor(request).processIdentifier)
    case "set_app_attribute": reply = try setAppAttribute(request)
    default: throw Refusal(words: "Unknown command \(command); one of read, find, press, set, watch, unwatch, set_app_attribute.")
    }
  } catch let refusal as Refusal {
    reply = ["error": refusal.words]
  } catch {
    reply = ["error": "\(error)"]
  }
  if let id = id { reply["id"] = id }
  reply["ms"] = ((tick() - started) * 1000).rounded() / 1000
  return reply
}

// Requests are read off the main thread and answered on it, where the watchers' callbacks also run, so an answer and a
// push are never written into each other's line.
Thread {
  while let line = readLine(strippingNewline: true) {
    if line.trimmingCharacters(in: .whitespaces).isEmpty { continue }
    DispatchQueue.main.async { send(answer(line)) }
  }
  DispatchQueue.main.async { exit(0) }
}.start()
CFRunLoopRun()
