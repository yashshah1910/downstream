#!/bin/sh
# Captures README screenshots from a running dashboard (npm start) with headless Chrome.
set -e
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
URL="${URL:-http://127.0.0.1:4173}"
OUT="$(cd "$(dirname "$0")/.." && pwd)/docs/screenshots"
mkdir -p "$OUT"
shot() { "$CHROME" --headless=new --disable-gpu --hide-scrollbars --force-color-profile=srgb --window-size="$3" \
  --virtual-time-budget=10000 --screenshot="$OUT/$1.png" "$URL/$2" >/dev/null 2>&1; echo "wrote docs/screenshots/$1.png"; }
shot today "?theme=light" 1280,1100
shot flows "?theme=light#flows" 1280,1100
shot launchpads "?theme=light#launchpads" 1280,1100
shot today-dark "?theme=dark" 1280,800
