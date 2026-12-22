#!/usr/bin/env bash
# renderdeck bootstrap — install the companion apps on a macOS or Linux machine.
#
#   curl -fsSL https://raw.githubusercontent.com/Toldwell/renderdeck/main/install/bootstrap.sh \
#     | bash -s -- --collector http://HOST:8090 --token TOKEN
#
# Safe to re-run. To update a machine that is already set up, keeping its config:
#
#     ... | bash -s -- --upgrade
#
# Only watchers for programs found here are installed; --only ae,resolve,baku,relay picks
# them by hand. The previous copy is kept at ~/renderdeck.previous.
#
# Installs to ~/renderdeck, writes the
# config, and registers per-program services so the watchers come back after a
# reboot (launchd on macOS, systemd --user on Linux).

set -euo pipefail

COLLECTOR=""; TOKEN="${RENDERDECK_TOKEN:-}"; MACHINE=""; UPGRADE=""; ONLY=""; SRC=""; REPO="https://github.com/Toldwell/renderdeck"
DEST="$HOME/renderdeck"
SUFFIX=""
PBS_TAG="20260807"
PBS_VER="3.12.13"

while [ $# -gt 0 ]; do
  case "$1" in
    --collector) COLLECTOR="$2"; shift 2 ;;
    --token)     TOKEN="$2";     shift 2 ;;
    --machine)   MACHINE="$2";   shift 2 ;;
    --upgrade)   UPGRADE=1;      shift ;;
    --only)      ONLY=",$2,";    shift 2 ;;
    --src)       SRC="$2";       shift 2 ;;   # install this checkout instead of downloading
    --dest)      DEST="$2";      shift 2 ;;   # non-default dest gets its own service label
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
CONFIG="${RENDERDECK_CONFIG:-${XDG_CONFIG_HOME:-$HOME/.config}/renderdeck/config.json}"
if [ -n "$UPGRADE" ]; then
  [ -f "$CONFIG" ] || { echo "nothing to upgrade: no config at $CONFIG" >&2; exit 2; }
else
  [ -n "$COLLECTOR" ] && [ -n "$TOKEN" ] || { echo "need --collector and --token (or --upgrade)" >&2; exit 2; }
fi
# A --dest install must not reuse the default service labels, or a test run
# silently repoints the real watchers at the throwaway copy. Learned live.
[ "$DEST" = "$HOME/renderdeck" ] || SUFFIX="-$(basename "$DEST")"

# Do NOT trust `command -v python3` on macOS. /usr/bin/python3 always exists as
# a SHIM: without Xcode command line tools it prints "No developer tools were
# found, requesting install" and pops a GUI dialog. It looks present, resolves
# on PATH, and does nothing. Verified on a Resolve Studio edit bay with no dev
# tools and no Homebrew -- the single most common state for a working render machine.
PY=""
if command -v python3 >/dev/null 2>&1 && python3 -c 'import ssl,sqlite3' >/dev/null 2>&1; then
  PY=$(command -v python3)
fi
VENDOR="$HOME/.local/share/renderdeck/python/bin/python3"   # outside $DEST: the fetch wipes $DEST
if [ -z "$PY" ] && [ -x "$VENDOR" ]; then PY="$VENDOR"; fi
if [ -z "$PY" ]; then
  echo "==> no usable python3 — installing a private one (no admin, no Xcode)"
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64)  PLAT=aarch64-apple-darwin ;;
    Darwin-x86_64) PLAT=x86_64-apple-darwin ;;
    Linux-x86_64)  PLAT=x86_64-unknown-linux-gnu ;;
    Linux-aarch64) PLAT=aarch64-unknown-linux-gnu ;;
    *) echo "no standalone python for $(uname -s)-$(uname -m)" >&2; exit 1 ;;
  esac
  PBS="https://github.com/astral-sh/python-build-standalone/releases/download/$PBS_TAG"
  TARBALL="cpython-$PBS_VER+$PBS_TAG-$PLAT-install_only_stripped.tar.gz"
  PYROOT="$HOME/.local/share/renderdeck/python"
  STAGE=$(mktemp -d)

  # Download and extract to a staging dir, THEN swap. Removing $PYROOT first
  # meant a network failure mid-download left the machine with no interpreter
  # at all rather than the one it started with.
  curl -fsSL "$PBS/$TARBALL" -o "$STAGE/py.tgz"

  # Verify against the release's published SHA256SUMS. Anything executed by a
  # curl|bash installer has to be checked -- otherwise a compromised mirror or
  # a hijacked connection runs arbitrary code as the user.
  if curl -fsSL "$PBS/SHA256SUMS" -o "$STAGE/sums" 2>/dev/null; then
    want=$(grep " $TARBALL\$" "$STAGE/sums" | awk '{print $1}')
    if [ -n "$want" ]; then
      got=$(shasum -a 256 "$STAGE/py.tgz" 2>/dev/null | awk '{print $1}')
      [ -n "$got" ] || got=$(sha256sum "$STAGE/py.tgz" | awk '{print $1}')
      if [ "$want" != "$got" ]; then
        rm -rf "$STAGE"
        echo "checksum MISMATCH for $TARBALL" >&2
        echo "  expected $want" >&2
        echo "  got      $got" >&2
        exit 1
      fi
      echo "    checksum verified"
    else
      echo "    WARNING: $TARBALL absent from SHA256SUMS — cannot verify" >&2
    fi
  else
    echo "    WARNING: could not fetch SHA256SUMS — python NOT verified" >&2
  fi

  mkdir -p "$STAGE/x"
  tar -xzf "$STAGE/py.tgz" -C "$STAGE/x" --strip-components=1
  [ -x "$STAGE/x/bin/python3" ] || { rm -rf "$STAGE"; echo "bad python tarball" >&2; exit 1; }
  rm -rf "$PYROOT"; mkdir -p "$(dirname "$PYROOT")"; mv "$STAGE/x" "$PYROOT"
  rm -rf "$STAGE"
  PY="$VENDOR"
fi
echo "==> python: $("$PY" -V 2>&1)  ($PY)"

echo "==> fetching renderdeck into $DEST"
# A tarball over curl, never git. On a fresh Mac without Xcode command line tools, `git` is a
# stub that pops a GUI installer and hangs a piped script forever. It also keeps an update
# independent of whatever history an earlier git install had.
if [ -d "$DEST/.git" ] && [ -n "$(git -C "$DEST" status --porcelain 2>/dev/null)" ]; then
  echo "$DEST has local changes; commit or move them first" >&2; exit 1
fi
TMP=$(mktemp -d)
if [ -n "$SRC" ]; then
  mkdir -p "$TMP/x/renderdeck-main" && tar -C "$SRC" --exclude .git -cf - . | tar -C "$TMP/x/renderdeck-main" -xf -
else
  curl -fsSL "$REPO/archive/refs/heads/main.tar.gz" -o "$TMP/rd.tgz"
  mkdir -p "$TMP/x" && tar -xzf "$TMP/rd.tgz" -C "$TMP/x"
fi
# Prove the archive is what we think before replacing the existing install.
[ -f "$TMP/x/renderdeck-main/install/setup.py" ] || {
  rm -rf "$TMP"; echo "downloaded archive doesn't look like renderdeck" >&2; exit 1; }
mkdir -p "$(dirname "$DEST")"
if [ -d "$DEST" ]; then rm -rf "$DEST.previous"; mv "$DEST" "$DEST.previous"; fi
mv "$TMP/x/renderdeck-main" "$DEST"
rm -rf "$TMP"
[ -f "$DEST/install/setup.py" ] || { echo "fetch failed: $DEST looks wrong" >&2; exit 1; }

if [ -n "$UPGRADE" ]; then
  echo "==> keeping config: $CONFIG"
else
  echo "==> writing config"
  "$PY" "$DEST/install/setup.py" --collector "$COLLECTOR" --token "$TOKEN" \
    ${MACHINE:+--machine "$MACHINE"}
fi

mkdir -p "$HOME/.local/share/renderdeck"

install_launchd() {
  local name=$1 script=$2 extra=$3
  local plist="$HOME/Library/LaunchAgents/com.renderdeck.$name$SUFFIX.plist"
  "$PY" - "$plist" "$PY" "$DEST/watchers/$script" "$extra" "$HOME" "$name$SUFFIX" <<'PYEOF'
import plistlib, sys
plist, py, script, extra, home, name = sys.argv[1:7]
args = [py, script] + ([a for a in extra.split() if a])
plistlib.dump({
    "Label": f"com.renderdeck.{name}",
    "ProgramArguments": args,
    "RunAtLoad": True, "KeepAlive": True, "ThrottleInterval": 30,
    "StandardOutPath": f"{home}/.local/share/renderdeck/{name}.log",
    "StandardErrorPath": f"{home}/.local/share/renderdeck/{name}.log",
    "ProcessType": "Background",
}, open(plist, "wb"))
PYEOF
  launchctl unload "$plist" 2>/dev/null || true
  launchctl load "$plist"
  echo "    launchd: com.renderdeck.$name$SUFFIX"
}

install_systemd() {
  local name=$1 script=$2 extra=$3
  mkdir -p "$HOME/.config/systemd/user"
  cat > "$HOME/.config/systemd/user/renderdeck-$name$SUFFIX.service" <<UNIT
[Unit]
Description=renderdeck $name watcher
[Service]
ExecStart=$PY $DEST/watchers/$script $extra
Restart=always
RestartSec=30
[Install]
WantedBy=default.target
UNIT
  systemctl --user daemon-reload
  systemctl --user enable --now "renderdeck-$name$SUFFIX" >/dev/null
  echo "    systemd --user: renderdeck-$name$SUFFIX"
}

# Only install a watcher for a program that is actually here. An edit bay with no AE once
# reported "After Effects: idle" for months: a monitor for absent software is noise that
# trains you to ignore the panel.
want()         { [ -z "$ONLY" ] || case "$ONLY" in *",$1,"*) true ;; *) false ;; esac; }
have_ae()      { want ae && { ls -d /Applications/Adobe*After*Effects* >/dev/null 2>&1 || [ -d "/opt/Adobe" ]; }; }
have_resolve() { want resolve && { [ -d "/Applications/DaVinci Resolve" ] || [ -d "/opt/resolve" ]; }; }
have_baku()    { want baku && { [ -x "$HOME/.local/bin/ba" ] || [ -d "$HOME/.baku" ]; }; }
have_relay()   { want relay && grep -q '"relay"' "$CONFIG" 2>/dev/null; }

echo "==> watchers for this machine"
FOUND=""
for w in ae resolve baku relay; do have_$w && FOUND="$FOUND $w"; done
echo "   ${FOUND:- none}"
[ -n "$FOUND" ] || { echo "no supported program found; install After Effects, Resolve or Baku first" >&2; exit 1; }

echo "==> installing services (survive reboot)"
case "$(uname -s)" in
  Darwin)
    have_ae      && install_launchd ae      renderdeck-ae-sequence "--interval 30"
    have_resolve && install_launchd resolve renderdeck-resolve     ""
    have_baku    && install_launchd baku    renderdeck-baku        ""
    have_relay   && install_launchd relay   renderdeck-relay       ""
    if have_ae; then
      CEP_DEST="$HOME/Library/Application Support/Adobe/CEP/extensions/com.renderdeck.monitor"
      mkdir -p "$(dirname "$CEP_DEST")"
      rm -rf "$CEP_DEST"
      cp -R "$DEST/watchers/cep-renderdeck" "$CEP_DEST"
      for csxs in 11 12 13 14 15 16; do
        defaults write "com.adobe.CSXS.$csxs" PlayerDebugMode 1
      done
      echo "    AE CEP monitor: $CEP_DEST"
      for prefs in "$HOME"/Library/Preferences/Adobe/After\ Effects/[0-9]*; do
        [ -d "$prefs" ] || continue
        mkdir -p "$prefs/Scripts/Startup"
        cp "$DEST/watchers/renderdeck-ae-startup.jsx" "$prefs/Scripts/Startup/"
        rm -f "$prefs/Scripts/Startup/renderdeck-ae-tick.jsx"
        echo "    AE auto-start: $prefs/Scripts/Startup"
        # Startup scripts execute even when AE's file/network scripting access
        # is disabled, but File.write leaves a zero-byte queue file. Enable the
        # required managed preference before AE's next launch. Byte replacement
        # preserves the prefs file's encoding and every unrelated setting.
        "$PY" - "$prefs" <<'PYEOF'
from pathlib import Path
import sys
root = Path(sys.argv[1])
old = b'"Pref_SCRIPTING_FILE_NETWORK_SECURITY" = "0"'
new = b'"Pref_SCRIPTING_FILE_NETWORK_SECURITY" = "1"'
for path in root.glob("Adobe After Effects * Prefs.txt"):
    data = path.read_bytes()
    if old in data:
        path.write_bytes(data.replace(old, new, 1))
        print(f"    AE file/network scripting: enabled in {path.name}")
PYEOF
      done
    fi
    ;;
  Linux)
    have_ae      && install_systemd ae      renderdeck-ae-sequence "--interval 30"
    have_resolve && install_systemd resolve renderdeck-resolve     ""
    have_baku    && install_systemd baku    renderdeck-baku        ""
    have_relay   && install_systemd relay   renderdeck-relay       ""
    # user services die at logout unless lingering is enabled
    loginctl enable-linger "$USER" 2>/dev/null || \
      echo "    note: run 'sudo loginctl enable-linger $USER' so it survives logout"
    ;;
  *) echo "unsupported OS: $(uname -s). On Windows use install/bootstrap.ps1." >&2; exit 1 ;;
esac

sleep 6
echo "==> verifying"
"$PY" - "$DEST" <<'PYEOF'
import sys, urllib.request, json
sys.path.insert(0, sys.argv[1])
from renderdeck.config import load
c = load()
print(f"    machine   : {c['machine']}")
print(f"    collector : {c['collector']}")
try:
    d = json.load(urllib.request.urlopen(c["collector"].rstrip("/") + "/api/state", timeout=8))
    mine = [m for m in d["machines"] if m["machine"] == c["machine"]]
    if mine:
        for m in mine:
            print(f"    reporting : {m['app']}  (age {m['age_s']}s)")
    else:
        print("    reporting : NOT YET VISIBLE — give it 30s, then re-check the dashboard")
except Exception as e:
    print(f"    collector unreachable: {e}")
PYEOF
echo "==> done"
