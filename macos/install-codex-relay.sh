#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
app="$HOME/Applications/VIFAYA Codex Relay.app"
mkdir -p "$app/Contents/MacOS"
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>app.vifaya.codex-relay</string>
<key>CFBundleName</key><string>VIFAYA Codex Relay</string>
<key>CFBundleExecutable</key><string>VifayaCodexRelay</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>LSUIElement</key><true/>
</dict></plist>
PLIST
swiftc -O VifayaCodexRelay.swift -o "$app/Contents/MacOS/VifayaCodexRelay"
codesign --force --sign - "$app"
open -R "$app"
open 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'
