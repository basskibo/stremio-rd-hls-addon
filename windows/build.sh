#!/usr/bin/env bash
# Pravi Windows paket (ipad-hls.exe + ffmpeg) — pokreće se na Linuxu/macOS-u:  bash windows/build.sh
# Rezultat: dist/ipad-hls-windows.zip  (raspakuj na Windowsu i pokreni install.cmd)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NODE_VERSION="$(node -v)"                       # SEA blob mora da pravi ista verzija Node-a
FFMPEG_ZIP_URL="https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-n8.1-latest-win64-gpl-8.1.zip"
CACHE="$ROOT/dist/.cache"
OUT="$ROOT/dist/ipad-hls-windows"

mkdir -p "$CACHE"
rm -rf "$OUT"
mkdir -p "$OUT"

echo "== Node $NODE_VERSION za Windows"
[ -f "$CACHE/node-$NODE_VERSION.exe" ] ||
  curl -fL "https://nodejs.org/dist/$NODE_VERSION/win-x64/node.exe" -o "$CACHE/node-$NODE_VERSION.exe"

echo "== ffmpeg za Windows"
if [ ! -f "$CACHE/ffmpeg.exe" ]; then
  curl -fL "$FFMPEG_ZIP_URL" -o "$CACHE/ffmpeg.zip"
  unzip -joq "$CACHE/ffmpeg.zip" '*/bin/ffmpeg.exe' '*/bin/ffprobe.exe' -d "$CACHE"
  rm "$CACHE/ffmpeg.zip"
fi

echo "== server.js → jedan CommonJS fajl"
npx --yes esbuild@0.25.10 "$ROOT/server.js" --bundle --platform=node --format=cjs \
  --define:process.env.IPAD_HLS_SEA='"1"' --log-level=error --outfile="$CACHE/server.cjs"

echo "== ipad-hls.exe (Node single executable)"
cat > "$CACHE/sea-config.json" <<EOF
{ "main": "$CACHE/server.cjs", "output": "$CACHE/sea.blob", "disableExperimentalSEAWarning": true,
  "useSnapshot": false, "useCodeCache": false }
EOF
node --experimental-sea-config "$CACHE/sea-config.json"
cp "$CACHE/node-$NODE_VERSION.exe" "$OUT/ipad-hls.exe"
npx --yes postject@1.0.0-alpha.6 "$OUT/ipad-hls.exe" NODE_SEA_BLOB "$CACHE/sea.blob" \
  --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2 --overwrite

cp "$CACHE/ffmpeg.exe" "$CACHE/ffprobe.exe" "$OUT/"
cp -r "$ROOT/public" "$OUT/public"
cp "$ROOT/.env.example" "$OUT/.env.example"
for f in install.cmd uninstall.cmd stop.cmd firewall.cmd run-hidden.vbs CITAJ-ME.txt; do
  # Windows alati (cmd, notepad) očekuju CRLF.
  sed 's/\r\?$/\r/' "$ROOT/windows/$f" > "$OUT/$f"
done

rm -f "$ROOT/dist/ipad-hls-windows.zip"
(cd "$ROOT/dist" && zip -qr ipad-hls-windows.zip ipad-hls-windows)
echo "== Gotovo: dist/ipad-hls-windows.zip ($(du -h "$ROOT/dist/ipad-hls-windows.zip" | cut -f1))"
