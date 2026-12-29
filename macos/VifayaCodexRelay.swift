import AppKit
import ApplicationServices

// Installed separately and enabled only on explicit opt-in. No prompt in argv.
func stop(_ reason: String) -> Never {
    print(reason)
    exit(1)
}
func pause(_ seconds: Double) { Thread.sleep(forTimeInterval: seconds) }
func attr(_ element: AXUIElement, _ key: String) -> AnyObject? {
    var value: AnyObject?
    AXUIElementCopyAttributeValue(element, key as CFString, &value)
    return value
}
if CommandLine.arguments.dropFirst().first == "--check" {
    print(AXIsProcessTrusted() ? "READY" : "ACCESS_REQUIRED")
    exit(0)
}
guard AXIsProcessTrusted() else { stop("ACCESS_REQUIRED") }
guard CommandLine.arguments.count == 2,
      let id = UUID(uuidString: CommandLine.arguments[1]),
      let raw = String(data: FileHandle.standardInput.readDataToEndOfFile(), encoding: .utf8)
else { stop("INVALID_INPUT") }
let prompt = raw.trimmingCharacters(in: .whitespacesAndNewlines)
guard !prompt.isEmpty, prompt.utf16.count <= 2048, !prompt.hasPrefix("/"), prompt.rangeOfCharacter(from: .controlCharacters) == nil else { stop("INVALID_INPUT") }
let grants = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".vifaya/agents")
guard let request = ProcessInfo.processInfo.environment["VIFAYA_HANDOFF_ID"],
      UUID(uuidString: request) != nil else { stop("INVALID_INPUT") }
let inputFile = grants.appendingPathComponent("handoff-" + request).appendingPathComponent("input")
func checkRequest() {
    guard FileManager.default.fileExists(atPath: inputFile.path) else { stop("CANCELLED") }
}
checkRequest()
// Different profiles share the same desktop composer and clipboard.
let lockFD = open(grants.appendingPathComponent("relay.lock").path, O_CREAT | O_RDWR | O_NOFOLLOW, 0o600)
guard lockFD >= 0, flock(lockFD, LOCK_EX | LOCK_NB) == 0 else { stop("DESKTOP_BUSY") }
guard let files = try? FileManager.default.contentsOfDirectory(at: grants, includingPropertiesForKeys: nil),
      files.contains(where: { file in
        file.pathExtension == "thread" && (try? String(contentsOf: file, encoding: .utf8)) == id.uuidString.lowercased()
      }) else { stop("UNKNOWN_THREAD") }
let link = "codex://threads/" + id.uuidString.lowercased()
guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: "com.openai.codex").first,
      NSWorkspace.shared.open(URL(string: link)!) else { stop("NO_DESKTOP") }
let ax = AXUIElementCreateApplication(app.processIdentifier)
AXUIElementSetAttributeValue(ax, "AXManualAccessibility" as CFString, kCFBooleanTrue)
func key(_ code: CGKeyCode, _ flags: CGEventFlags = []) {
    guard app.isActive else { stop("FOCUS_CHANGED") }
    for down in [true, false] {
        let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)
        event?.flags = flags
        event?.postToPid(app.processIdentifier)
    }
}
func composer() -> AXUIElement? {
    guard app.isActive, let x = attr(ax, "AXFocusedUIElement"), CFGetTypeID(x) == AXUIElementGetTypeID() else { return nil }
    let e = x as! AXUIElement
    guard attr(e, "AXRole") as? String == "AXTextArea",
          (attr(e, "AXDOMClassList") as? [String])?.contains("ProseMirror") == true else { return nil }
    return e
}
func value(_ e: AXUIElement) -> String? {
    (attr(e, "AXValue") as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
}
func verifyLink() -> Bool {
    let board = NSPasteboard.general
    let version = board.changeCount
    var saved: [NSPasteboardItem] = []
    for item in board.pasteboardItems ?? [] {
        let copy = NSPasteboardItem()
        for type in item.types {
            guard let data = item.data(forType: type), copy.setData(data, forType: type) else { return false }
        }
        saved.append(copy)
    }
    guard board.changeCount == version else { return false }
    key(37, [.maskCommand, .maskAlternate])
    for _ in 0..<30 {
        pause(0.04)
        if board.changeCount != version {
            let copied = board.string(forType: .string)
            guard copied?.hasPrefix("codex://threads/") == true else { return false }
            board.clearContents()
            if !saved.isEmpty { board.writeObjects(saved) }
            return copied == link
        }
    }
    return false
}
pause(1.2)
guard let initial = composer(), value(initial) == "" else { stop("DRAFT_OR_NO_FOCUS") }
guard verifyLink(), let input = composer(), CFEqual(initial, input), value(input) == "" else { stop("LINK_MISMATCH") }
for character in prompt {
    checkRequest()
    guard app.isActive, let current = composer(), CFEqual(input, current) else { stop("FOCUS_CHANGED") }
    let units = Array(String(character).utf16)
    guard units.count <= 20 else { stop("INVALID_INPUT") }
    let event = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true)
    event?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
    event?.postToPid(app.processIdentifier)
}
pause(0.25)
guard let target = composer(), CFEqual(input, target), value(target) == prompt,
      verifyLink(), let current = composer(), CFEqual(current, target), value(current) == prompt
else { stop("CHECK_DRAFT") }
checkRequest()
key(36)
print("SUBMITTED")
