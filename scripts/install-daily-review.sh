#!/bin/zsh
# Installs a macOS LaunchAgent that runs the daily review every UTC day shortly after 00:00 UTC.
# The LaunchAgent fires hourly at :05 local time; scripts/daily-review-cron.sh only acts during
# the 00:xx UTC hour and only once per UTC date, so DST and timezone changes are handled.
set -eu
REPO="$(cd "$(dirname "$0")/.." && pwd)"
LABEL="com.kevinprettre.coinbase-trader.daily-review"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

chmod +x "$REPO/scripts/daily-review-cron.sh"
mkdir -p "$HOME/Library/LaunchAgents"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/zsh</string>
    <string>$REPO/scripts/daily-review-cron.sh</string>
  </array>
  <key>WorkingDirectory</key><string>$REPO</string>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Minute</key><integer>5</integer>
  </dict>
  <key>StandardOutPath</key><string>$REPO/logs/daily-review.launchd.log</string>
  <key>StandardErrorPath</key><string>$REPO/logs/daily-review.launchd.log</string>
  <key>RunAtLoad</key><false/>
</dict>
</plist>
EOF

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Installed $LABEL → $PLIST"
echo "It runs scripts/daily-review-cron.sh hourly at :05; the script acts once per UTC day during 00:xx UTC."
echo "Logs: $REPO/logs/daily-review.log · reports: $REPO/reports/daily/"
