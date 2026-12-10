#!/bin/sh
# Captures README screenshots from a running dashboard (npm start): one tall headless-Chrome capture
# per theme, cropped into sections with macOS `sips`. Section offsets come from the page itself.
set -e
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
URL="${URL:-http://127.0.0.1:4173}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/docs/screenshots"
TMP="$(mktemp -d)"
mkdir -p "$OUT"
full() { "$CHROME" --headless=new --disable-gpu --hide-scrollbars --force-color-profile=srgb --window-size=1280,6400 \
  --virtual-time-budget=12000 --screenshot="$TMP/$1.png" "$URL/?theme=$1" >/dev/null 2>&1 || true; }
# Section tops at this width, measured with: [...document.querySelectorAll('section')].map(s=>s.offsetTop)
# sips ignores a zero offset and crops from the centre, so the top section starts at row 1.
crop() { y="$2"; [ "$y" -lt 1 ] && y=1; sips -c "$3" 1280 --cropOffset "$y" 0 "$TMP/$4.png" --out "$OUT/$1.png" >/dev/null; echo "wrote docs/screenshots/$1.png"; }
full light
full dark
TOPS="${TOPS:-0 1951 3715}"
set -- $TOPS
crop today "$1" 1100 light
crop flows "$2" 1100 light
crop launchpads "$3" 1100 light
crop today-dark "$1" 800 dark
rm -rf "$TMP"
