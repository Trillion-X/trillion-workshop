// A stand-in app for timing the native reader's pushes without touching any app the person uses: an accessory app (no
// Dock icon, never active) with one window placed off every display, holding one text field labelled
// "stand-in field". It ends by itself after the seconds given first (default 30). Built and started by the timing
// request that measures pushes; nothing of the person's screen changes.
import Cocoa

let seconds = CommandLine.arguments.count > 1 ? Double(CommandLine.arguments[1]) ?? 30 : 30
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let window = NSWindow(contentRect: NSRect(x: -20000, y: -20000, width: 240, height: 60), styleMask: [.titled], backing: .buffered, defer: false)
window.title = "stand-in window"
let field = NSTextField(frame: NSRect(x: 10, y: 15, width: 220, height: 24))
field.setAccessibilityLabel("stand-in field")
window.contentView?.addSubview(field)
window.orderBack(nil)
DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { exit(0) }
print(ProcessInfo.processInfo.processIdentifier)
fflush(stdout)
app.run()
