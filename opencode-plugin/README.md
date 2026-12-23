# Renderdeck in OpenCode Desktop

A native side panel with what's running, up next, recent and offline, and a small title bar
indicator such as `2 rendering, 68%` that opens it. Read-only: it only fetches `/api/state` from your
Renderdeck server.

Needs OpenCode Desktop with plugin contract 1.22 (2.6.6 or later). The plugin API is experimental,
so an app update can break it; the web panel at `/panel` keeps working either way.

## Install

Add it to `~/.config/opencode/opencode.json`, with your server's address:

```json
{
  "plugins": [
    { "package": "/path/to/renderdeck/opencode-plugin", "options": { "url": "http://your-server:8090" } }
  ]
}
```

Restart the app. It asks before running the plugin, and lists the one permission it wants: network.
It asks again whenever the plugin's files change, so after every update.

### Set the address

`url` is the only option, and there is no default. If you put the folder (or a link to it) in the
app's own `plugins` folder instead, set the address in `opencode.json` beside that folder. On a Mac
that is `~/Library/Application Support/rune-opencode.stable/`:

```json
{ "plugin_options": { "renderdeck": { "url": "http://your-server:8090" } } }
```

Restart the app after changing it.

## Use

- **Open it** from the indicator, **+ > Renders** in the side panel, or `Show Renders` in the command
  palette (`/renders` in the composer). The pin keeps it at the window's right edge across sessions.
- The indicator shows while something is running. With several jobs, the percent is their average,
  and it's left out if any of them is unmeasured.
- A bar that fills is a real percent. A piece that sweeps means the job is running but nothing has
  measured it; the time it has run is beside it. A dimmed bar that doesn't move is stuck, paused or out
  of date. With reduced motion on, unmeasured jobs show a still piece in the middle.
- The same job finishing several times in a row is one line under Recent, such as `drive, 6 renders`.
- When a job fails its icon turns red, and it stays as `1 failed` if nothing is running, until you open
  the panel. Jobs that were stopped, or that ended without a clear result, don't count. There are no
  notifications or sounds.
- When the server can't be reached, the last data stays, dimmed, with its age.

It polls once for the whole app: every 2 seconds with the panel open and something running, up to
every 30 seconds with it closed and nothing running, and less often while the server is failing.

## Change it

Plain JavaScript, no build. `app.js` polls, `init.js` draws, and `jobs.js` is a copy of
`server/jobs.js`, which holds the wording shared with the web panel. Test with
`node --test opencode-plugin/test/plugin.test.mjs`.
