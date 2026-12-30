#!/usr/bin/env bash
# YT Download setup for Mac and Linux. Run it with:  bash setup.sh
# Run it again to update, repair or remove, or add --update or --remove to skip the question. On Windows (Git Bash) it starts the Windows setup.
# It never asks for your password by itself. Only your package manager may, and it says so first.
set -eu

say()  { printf '  %s\n' "$*"; }
fail() { printf '\n  %s\n' "$*" >&2; exit 1; }
ask()  { printf '  %s (y/n) ' "$1"; read -r reply </dev/tty || reply=n; [ "$reply" = y ] || [ "$reply" = Y ]; }

HERE=$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)
NAME=local.ytdownload
URL=http://127.0.0.1:47813
case "$(uname -s)" in
  Darwin) SYSTEM=mac; DIR="$HOME/Library/Application Support/YT Download" ;;
  Linux)  SYSTEM=linux; DIR="${XDG_DATA_HOME:-$HOME/.local/share}/yt-download" ;;
  MINGW*|MSYS*|CYGWIN*)
    exec cmd.exe //c "$(cygpath -w "$HERE/setup.cmd")" ;;
  *) fail 'This works on Mac, Linux and Windows.' ;;
esac
[ "$(id -u)" != 0 ] || fail 'Run this as your normal user, not with sudo.'
AGENT="$HOME/Library/LaunchAgents/$NAME.plist"
UNITS="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
DESKTOP="${XDG_DATA_HOME:-$HOME/.local/share}/applications/yt-download.desktop"

stop_helper() {
  if [ "$SYSTEM" = mac ]; then
    launchctl bootout "gui/$(id -u)/$NAME" 2>/dev/null || true
  elif command -v systemctl >/dev/null; then
    systemctl --user stop yt-download.socket yt-download.service 2>/dev/null || true
  fi
  pkill -f "$DIR/helper.py" 2>/dev/null || true
}

printf '\n  YT Download setup\n\n'
if [ -f "$DIR/helper.py" ]; then
  case "${1:-}" in
    --update) pick=1 ;;
    --remove) pick=2 ;;
    *) say 'It is already installed.'; say '  1  Update or repair'; say '  2  Remove'
       printf '  Choose 1 or 2: '; read -r pick </dev/tty || pick= ;;
  esac
  case "$pick" in
    1) ;;
    2) stop_helper
       if [ "$SYSTEM" = linux ] && [ -f "$UNITS/yt-download.socket" ]; then systemctl --user disable yt-download.socket 2>/dev/null || true; fi
       rm -f "$AGENT" "$UNITS/yt-download.socket" "$UNITS/yt-download.service" "$DESKTOP"
       # Downloads that are not finished have hidden folders in Music and Videos
       if [ -f "$DIR/downloads.txt" ]; then python3 "$DIR/helper.py" --clean || true; fi
       rm -rf "${DIR:?}"
       say 'Removed. Delete the script in OrangeMonkey too.'
       say 'FFmpeg stays, because other programs may use it.'
       exit 0 ;;
    *) exit 0 ;;
  esac
fi

for file in helper/helper.py button/button.js button/setup.html; do
  [ -f "$HERE/$file" ] || fail "$file is missing. Unpack the whole zip and run setup.sh again."
done

# ---------- what it needs ----------

if [ "$SYSTEM" = mac ]; then
  cat <<'TEXT'
  What this needs from your Mac:
    - Run in the background: macOS shows "Background Items Added". Leave it on.
      It only lets macOS start the helper when you click the button.
    - Your Music and Movies folders: to save files there. If macOS asks, click Allow.
  It does not need your password, the screen, the keyboard, Full Disk Access or your browser data.
  Only the setting "Videos that need a login" reads the login of a browser. It is off at the start.

TEXT
fi

# A Mac without Apple's command line tools has a fake python3 that only opens an install window.
if [ "$SYSTEM" = mac ] && ! xcode-select -p >/dev/null 2>&1; then
  if [ -x /opt/homebrew/bin/python3 ]; then PYTHON=/opt/homebrew/bin/python3
  else
    say "Apple's command line tools are missing. An Apple window opens now: click Install."
    xcode-select --install 2>/dev/null || true
    fail 'When that finishes, run this file again.'
  fi
elif [ "$SYSTEM" = mac ]; then PYTHON=/usr/bin/python3
else PYTHON=$(command -v python3 || true); fi
[ -n "$PYTHON" ] && "$PYTHON" -c 'import sys; sys.exit(sys.version_info < (3, 8))' 2>/dev/null || fail 'Python 3.8 or newer is needed. Install python3 and run this again.'

PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
if ! command -v ffmpeg >/dev/null || ! command -v ffprobe >/dev/null; then
  if [ "$SYSTEM" = mac ]; then
    command -v brew >/dev/null || fail 'FFmpeg is missing. Install Homebrew from https://brew.sh and run this again.'
    get='brew install ffmpeg'
  elif command -v apt-get >/dev/null; then get='sudo apt-get install -y ffmpeg'
  elif command -v dnf >/dev/null; then get='sudo dnf install -y ffmpeg-free'
  elif command -v pacman >/dev/null; then get='sudo pacman -S --needed ffmpeg'
  elif command -v zypper >/dev/null; then get='sudo zypper install -y ffmpeg'
  elif command -v apk >/dev/null; then get='sudo apk add ffmpeg'
  else fail 'FFmpeg is missing. Install it with your package manager and run this again.'; fi
  say 'FFmpeg is missing. It joins and converts files.'
  ask "Run \"$get\" now?" || fail 'It is needed, so nothing was installed.'
  $get
fi

# ---------- files ----------

say 'Copying the helper'
stop_helper
mkdir -p "$DIR"
chmod 700 "$DIR"
cp "$HERE/helper/helper.py" "$HERE/button/button.js" "$HERE/button/setup.html" "$DIR/"

# The secret key stops websites from talking to the helper. It stays the same when you update. A full disk or lost power can damage it, and then it gets a new one.
umask 077
grep -Eqsx '[0-9a-f]{64}' "$DIR/key.txt" || "$PYTHON" -c 'import secrets; print(secrets.token_hex(32))' > "$DIR/key.txt"
KEY=$(cat "$DIR/key.txt")

say 'Downloading the newest yt-dlp and checking it'
"$PYTHON" "$DIR/helper.py" --update || fail 'yt-dlp was not installed. See the message above.'
if ! command -v deno >/dev/null && [ ! -x "$DIR/bin/deno" ]; then say 'Downloading Deno, which YouTube needs, and checking it'; fi
"$PYTHON" "$DIR/helper.py" --deno || fail 'Deno was not installed. See the message above.'

# ---------- start only when needed ----------

rm -f "$DIR/link-mode"
if [ "$SYSTEM" = mac ]; then
  mkdir -p "$HOME/Library/LaunchAgents"
  xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
  cat > "$AGENT" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$NAME</string>
  <key>ProgramArguments</key><array><string>$(xml "$PYTHON")</string><string>$(xml "$DIR/helper.py")</string></array>
  <key>Sockets</key><dict><key>Listener</key><dict>
    <key>SockNodeName</key><string>127.0.0.1</string><key>SockServiceName</key><string>47813</string>
    <key>SockFamily</key><string>IPv4</string><key>SockType</key><string>stream</string></dict></dict>
  <key>ProcessType</key><string>Interactive</string>
</dict></plist>
PLIST
  plutil -lint -s "$AGENT" || fail 'The start file is broken. Tell Claude about this message.'
  launchctl enable "gui/$(id -u)/$NAME" 2>/dev/null || true
  # macOS needs a moment after removing the old one
  for try in 1 2 3 4 5; do launchctl bootstrap "gui/$(id -u)" "$AGENT" 2>/dev/null && break; [ $try = 5 ] && fail 'macOS did not accept the helper. Restart the Mac and run this again.'; sleep 1; done
elif command -v systemctl >/dev/null && systemctl --user show-environment >/dev/null 2>&1; then
  mkdir -p "$UNITS"
  printf '[Unit]\nDescription=YT Download\n\n[Socket]\nListenStream=127.0.0.1:47813\n\n[Install]\nWantedBy=sockets.target\n' > "$UNITS/yt-download.socket"
  printf '[Unit]\nDescription=YT Download helper\n\n[Service]\nExecStart="%s" "%s"\n' "$PYTHON" "${DIR//%/%%}/helper.py" > "$UNITS/yt-download.service"
  systemctl --user daemon-reload
  systemctl --user enable --now yt-download.socket 2>/dev/null
else
  # No systemd: the browser starts the helper with a ytdl: link, as on Windows
  touch "$DIR/link-mode"
  mkdir -p "$(dirname "$DESKTOP")"
  printf '[Desktop Entry]\nType=Application\nName=YT Download\nExec="%s" "%s"\nNoDisplay=true\nMimeType=x-scheme-handler/ytdl;\n' "$PYTHON" "$DIR/helper.py" > "$DESKTOP"
  xdg-mime default yt-download.desktop x-scheme-handler/ytdl
  nohup "$PYTHON" "$DIR/helper.py" >/dev/null 2>&1 &
  sleep 1
fi

# ---------- test it the way the browser will use it ----------

say 'Testing it (the first time can take a minute, because macOS or your antivirus scans the new files)'
result=$(printf 'X-Key: %s\n' "$KEY" | curl -s --max-time 180 -X POST -H @- --data '' "$URL/check" || true)
if [ -z "$result" ]; then
  if [ "$SYSTEM" = mac ]; then
    say 'The helper could not start. In the settings page that opens, turn on "python3" under Allow in the Background.'
    open 'x-apple.systempreferences:com.apple.LoginItems-Settings.extension'
  fi
  fail 'The helper did not answer. Fix that and run this again.'
fi
bad=$(printf '%s' "$result" | "$PYTHON" -c '
import json, sys
names = {"music": "Saving in Music", "videos": "Saving in Movies or Videos", "ffmpeg": "FFmpeg", "ffprobe": "FFprobe", "deno": "Deno", "engine": "yt-dlp"}
r = json.load(sys.stdin); blocked = ""
for k, label in names.items():
    print("    %-28s %s" % (label, "ok" if not r[k] else "PROBLEM: " + r[k]), file=sys.stderr)
    if r[k]: blocked += k + " "
print(blocked)')
case "$bad" in *music*|*videos*)
  if [ "$SYSTEM" = mac ]; then
    say 'macOS blocks saving files. In the settings page that opens, find "python3" and turn on the folders.'
    open 'x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders'
  fi ;;
esac
[ -z "${bad// /}" ] || fail 'Fix the lines marked PROBLEM and run this again.'

# ---------- add the button ----------

say 'Looking for OrangeMonkey'
say "$("$PYTHON" "$DIR/helper.py" --managers)"

"$PYTHON" -c 'import secrets; print(secrets.token_hex(16))' > "$DIR/pair.txt"
PAGE="$URL/setup/$(cat "$DIR/pair.txt")/"
if [ "$SYSTEM" = mac ]; then open -a 'Brave Browser' "$PAGE" 2>/dev/null || open "$PAGE"
else (brave-browser "$PAGE" || brave "$PAGE" || xdg-open "$PAGE") >/dev/null 2>&1 & fi
printf '\n'
say 'Done. Finish in the browser page that just opened. If it did not open, go to:'
say "$PAGE"
