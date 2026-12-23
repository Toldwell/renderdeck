# Running Renderdeck

How to put the server somewhere your render machines can reach, set up and update those machines,
and undo either. Names and addresses here are made up.

## The server

It needs Python 3.9 or later and nothing else. On a Linux box with systemd:

```bash
sudo git clone https://github.com/Toldwell/renderdeck /opt/renderdeck
sudo useradd --system --home /var/lib/renderdeck renderdeck
echo "RENDERDECK_TOKEN=$(python3 -c 'import secrets;print(secrets.token_urlsafe(32))')" | sudo tee /etc/renderdeck.env >/dev/null
sudo chmod 600 /etc/renderdeck.env
sudo cp /opt/renderdeck/install/renderdeck.service /etc/systemd/system/
sudo systemctl enable --now renderdeck
```

Reading needs no login and there is no TLS. Pages and public reads show machine, job and file names but
not folder paths, which watchers do send and the database keeps. So **keep it on a private network**: a VPN such as
Tailscale or WireGuard, or your LAN. Check two places:

- your firewall lets in only that network on port 8090
- `IPAddressAllow=` in `renderdeck.service` lists the same network (it ships with loopback, Tailscale's
  address range and Docker's default bridge)

Point an uptime monitor at `GET /healthz`. `GET /api/state` has an `offline` count, but don't alert on
it if any of your machines are laptops: they go to sleep.

### Settings

| Variable | |
|---|---|
| `RENDERDECK_TOKEN` | required; watchers must send it to report |
| `RENDERDECK_DB` | database path |
| `RENDERDECK_COLORS` | machine color overrides, e.g. `{"render-01": "teal", "edit-02": "#8FC7FF"}` ([rules](docs/DESIGN.md#machine-colors)) |
| `RENDERDECK_LOGO` | your own logo; or add `server/assets/logo.svg` |

## The machines

On each one, macOS or Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/Toldwell/renderdeck/main/install/bootstrap.sh \
  | bash -s -- --collector http://render-server:8090 --token TOKEN --machine "Edit Bay 1"
```

Windows: `.\install\bootstrap.ps1 -Collector http://render-server:8090 -Token TOKEN -Machine "Edit Bay 2"`

It installs only the watchers for programs it finds. A new machine appears on the dashboard and panel
with its first report. To retire one:
`curl -X POST -H "Authorization: Bearer TOKEN" http://render-server:8090/api/forget/Edit%20Bay%201`

### All of them from one place

List your machines in `~/.config/renderdeck/fleet.json` (format in `install/fleet`), then:

```bash
install/fleet                         # watcher version and last report for every machine
install/fleet install "Edit Bay 1"    # first-time setup over SSH
install/fleet update                  # update everything
```

### A machine that can't reach the server

Don't open its network up. Let a machine that can reach both report for it: add a `relay` entry to
that machine's config (see `watchers/renderdeck-relay`) and run its bootstrap again. The watcher runs
on the other machine over SSH, from memory, with nothing installed there. It covers Resolve and Baku;
After Effects needs files inside the app. If either end goes quiet, the machine shows as offline.

## Updating and undoing

Back up the database first; it is one file:

```bash
sudo sqlite3 /var/lib/renderdeck/state.db ".backup '/var/lib/renderdeck/before-update.db'"
```

Then `git pull` in `/opt/renderdeck` and restart the service. It is down for a second or two, and
watchers retry by themselves. To undo, check out the previous commit and restart. 0.4 only adds
tables, so 0.3 runs on the same database.

On a machine, the copy that was there before an update is `~/renderdeck.previous`. Swap the two
folders and restart the watchers to go back.

## Things that will catch you out

- **`/usr/bin/python3` on a new Mac is a stub.** Without Xcode's command line tools it opens an install
  dialog. The bootstrap tests that Python really runs and otherwise installs a private copy. `git` is
  the same kind of stub, so the bootstrap never calls it on a fresh machine.
- **The free version of Resolve has no scripting API.** Its watcher reports that the machine is there,
  but can't see jobs. Studio also needs Preferences > System > General > External scripting using =
  Local.
- **macOS process checks want `Resolve`, not `DaVinci Resolve`.** `pgrep -x` matches the executable
  name. The bundle name matches nothing and looks exactly like an idle machine.
- **Windows opens a console for every console program a background process runs.** Pass
  `CREATE_NO_WINDOW`, or `tasklist` flashes a window on the editor's desktop at every poll.
- **After Effects needs "Allow Scripts to Write Files and Access Network".** The bootstrap turns it on.
  Without it AE runs the script but writes empty files.
- **After Effects blocks its scripts while it renders.** The job has to be captured while it is still
  queued. A render that was already going when the watcher was installed can't be picked up.
- **AE's `scheduleTask` can stop silently after one call.** That is why there is a small CEP panel. Open
  it once and leave it docked.
- **AE startup scripts are per user and per version:**
  `~/Library/Preferences/Adobe/After Effects/<version>/Scripts/Startup/` on macOS,
  `%APPDATA%\Adobe\After Effects\<version>\Scripts\Startup\` on Windows.
- **A denied VPN rule looks like a dead server.** Tailscale drops blocked traffic without an answer, so
  the watcher just times out. Check the access rules before the server.
- **`ba --session NAME` starts a Baku session that isn't running**, even for a status query. The watcher
  talks to the socket directly for that reason.
