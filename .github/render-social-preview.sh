#!/usr/bin/env bash
# Renders .github/social-preview.svg to .github/social-preview.png (1280x640) with headless Chrome.
set -euo pipefail
dir=$(cd "$(dirname "$0")" && pwd)
chrome=${CHROME:-"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"}
page=$(mktemp -d)/social-preview.html
printf '<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#11111b}</style></head><body>%s</body></html>' "$(cat "$dir/social-preview.svg")" > "$page"
"$chrome" --headless --disable-gpu --hide-scrollbars --force-device-scale-factor=1 --window-size=1280,640 --screenshot="$dir/social-preview.png" "file://$page" 2>/dev/null
rm -f "$page"
echo "wrote $dir/social-preview.png"
