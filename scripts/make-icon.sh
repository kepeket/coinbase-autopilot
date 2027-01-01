#!/usr/bin/env bash
# Rebuild build/icon.png + build/icon.icns from build/icon.svg (needs librsvg + Xcode iconutil).
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p build
rsvg-convert -w 1024 -h 1024 build/icon.svg -o build/icon.png
rm -rf build/icon.iconset
mkdir -p build/icon.iconset
while read -r size name; do
  rsvg-convert -w "$size" -h "$size" build/icon.svg -o "build/icon.iconset/$name"
done <<'EOF'
16 icon_16x16.png
32 icon_16x16@2x.png
32 icon_32x32.png
64 icon_32x32@2x.png
128 icon_128x128.png
256 icon_128x128@2x.png
256 icon_256x256.png
512 icon_256x256@2x.png
512 icon_512x512.png
1024 icon_512x512@2x.png
EOF
iconutil -c icns build/icon.iconset -o build/icon.icns
rm -rf build/icon.iconset
# Menu-bar template icons (16pt @1x/@2x), automatically tinted by macOS.
rsvg-convert -w 16 -h 16 build/trayTemplate.svg -o build/trayTemplate.png
rsvg-convert -w 32 -h 32 build/trayTemplate.svg -o build/trayTemplate@2x.png
echo "Built build/icon.png, build/icon.icns and build/trayTemplate*.png"
