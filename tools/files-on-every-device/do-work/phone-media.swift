// trillion-x/tools/files-on-every-device/do-work/phone-media.swift
//
// Read the media of a phone plugged into this Mac through ImageCaptureCore, read only on the phone. Built and run by
// keep_what_is_plugged_in.py (swiftc -O into ~/.local/share/keep-what-is-plugged-in/phone-media).
//
//   phone-media list <wait seconds>                      one JSON line per item: {name, bytes, uti, created, modified}
//   phone-media copy <folder> <wait seconds> < names     copies the named items (a JSON array) into the folder; one JSON
//                                                        line per item: {name, path, bytes, created} or {name, error}
//
// A locked phone refuses the session ("Please unlock", ImageCaptureCore -9943) and tells cameraDeviceDidEnableAccessRestriction;
// once it is unlocked the catalog comes, so the program waits up to its wait seconds and then exits 2 saying the phone is locked.
// Two items may share a name (an edited copy): the second is written as "<name> 1.<ext>" by ImageCaptureCore, so copy reads
// the path it was saved under from the download options. Nothing on the phone is changed or deleted.
import Foundation
import ImageCaptureCore

let args = CommandLine.arguments
let mode = args.count > 1 ? args[1] : "list"
let folder = mode == "copy" && args.count > 2 ? URL(fileURLWithPath: args[2], isDirectory: true) : nil
let waitSeconds = Double(args.last ?? "60") ?? 60
let wanted: Set<String> = mode == "copy"
  ? Set((try? JSONSerialization.jsonObject(with: FileHandle.standardInput.readDataToEndOfFile())) as? [String] ?? [])
  : []
let iso = ISO8601DateFormatter()

func say(_ row: [String: Any]) {
  if let data = try? JSONSerialization.data(withJSONObject: row), let text = String(data: data, encoding: .utf8) {
    print(text)
    fflush(stdout)
  }
}
func note(_ text: String) { FileHandle.standardError.write((text + "\n").data(using: .utf8)!) }

final class Reader: NSObject, ICDeviceBrowserDelegate, ICCameraDeviceDelegate, ICCameraDeviceDownloadDelegate {
  let browser = ICDeviceBrowser()
  var started = false
  var finished = false
  var pending = 0
  var locked = false
  override init() {
    super.init()
    browser.delegate = self
    browser.browsedDeviceTypeMask = ICDeviceTypeMask(rawValue: ICDeviceTypeMask.camera.rawValue | ICDeviceLocationTypeMask.local.rawValue)!
  }
  func deviceBrowser(_ browser: ICDeviceBrowser, didAdd device: ICDevice, moreComing: Bool) {
    guard let camera = device as? ICCameraDevice else { return }
    camera.delegate = self
    camera.requestOpenSession()
  }
  func deviceBrowser(_ browser: ICDeviceBrowser, didRemove device: ICDevice, moreGoing: Bool) {}
  func device(_ device: ICDevice, didOpenSessionWithError error: Error?) {
    if let error = error { note("open: \(error.localizedDescription)") }
  }
  func device(_ device: ICDevice, didCloseSessionWithError error: Error?) {}
  func didRemove(_ device: ICDevice) {}
  func deviceDidBecomeReady(withCompleteContentCatalog device: ICCameraDevice) {
    guard !started else { return }
    started = true
    let files = (device.mediaFiles ?? []).compactMap { $0 as? ICCameraFile }
    if mode == "list" {
      for file in files {
        say(["name": file.name ?? "", "bytes": file.fileSize, "uti": file.uti ?? "",
             "created": file.creationDate.map { iso.string(from: $0) } ?? "", "modified": file.modificationDate.map { iso.string(from: $0) } ?? ""])
      }
      finished = true
      return
    }
    let chosen = files.filter { wanted.contains($0.name ?? "") }
    for name in wanted.subtracting(Set(chosen.compactMap { $0.name })) { say(["name": name, "error": "not on the phone"]) }
    pending = chosen.count
    if pending == 0 { finished = true; return }
    try? FileManager.default.createDirectory(at: folder!, withIntermediateDirectories: true)
    for file in chosen {
      device.requestDownloadFile(file, options: [.downloadsDirectoryURL: folder!, .overwrite: true], downloadDelegate: self,
        didDownloadSelector: #selector(didDownloadFile(_:error:options:contextInfo:)), contextInfo: nil)
    }
  }
  @objc func didDownloadFile(_ file: ICCameraFile, error: Error?, options: [String: Any], contextInfo: UnsafeMutableRawPointer?) {
    if let error = error {
      say(["name": file.name ?? "", "error": error.localizedDescription])
    } else {
      let saved = (options[ICDownloadOption.savedFilename.rawValue] as? String) ?? (file.name ?? "")
      let path = folder!.appendingPathComponent(saved).path
      let bytes = ((try? FileManager.default.attributesOfItem(atPath: path))?[.size] as? Int) ?? -1
      say(["name": file.name ?? "", "path": path, "bytes": bytes, "created": file.creationDate.map { iso.string(from: $0) } ?? ""])
    }
    pending -= 1
    if pending == 0 { finished = true }
  }
  func cameraDevice(_ camera: ICCameraDevice, didAdd items: [ICCameraItem]) {}
  func cameraDevice(_ camera: ICCameraDevice, didRemove items: [ICCameraItem]) {}
  func cameraDevice(_ camera: ICCameraDevice, didReceiveThumbnail thumbnail: CGImage?, for item: ICCameraItem, error: Error?) {}
  func cameraDevice(_ camera: ICCameraDevice, didReceiveMetadata metadata: [AnyHashable: Any]?, for item: ICCameraItem, error: Error?) {}
  func cameraDevice(_ camera: ICCameraDevice, didRenameItems items: [ICCameraItem]) {}
  func cameraDeviceDidChangeCapability(_ camera: ICCameraDevice) {}
  func cameraDevice(_ camera: ICCameraDevice, didReceivePTPEvent eventData: Data) {}
  func cameraDeviceDidRemoveAccessRestriction(_ device: ICDevice) { locked = false }
  func cameraDeviceDidEnableAccessRestriction(_ device: ICDevice) { locked = true }
}

let reader = Reader()
reader.browser.start()
let until = Date().addingTimeInterval(waitSeconds)
while !reader.finished && Date() < until { RunLoop.main.run(until: Date().addingTimeInterval(0.2)) }
if !reader.finished {
  note(reader.locked ? "the phone is locked: unlock it and plug it in again" : "no phone answered within \(Int(waitSeconds)) s")
  exit(2)
}
