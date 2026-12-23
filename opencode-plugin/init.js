// The window half: the Renders panel, its pinned form, the title bar indicator and the commands.
// It only draws. app.js does the polling, and jobs.js (shared with the web panel) picks the words.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const { liveJobs, feedAlert, panelView } = require("./jobs");

const WIDTH = 320, MIN_WIDTH = 260, MAX_WIDTH = 400;
const STALE = 45000;       // ms; the slowest normal poll is 30 s
const GONE = 600000;       // ms without news before the indicator stops claiming anything is running
const BEAT = 4;            // seconds between "a panel is showing" notes to app.js
const KEPT = 200;          // seen failures to remember; the server lists far fewer
const SETUP = "https://github.com/Toldwell/renderdeck/tree/main/opencode-plugin#set-the-address";

const BAR = Object.freeze({ w: "full", my: 3 });
const META = Object.freeze({ size: 11, lineHeight: 16, tabular: true });
const TONES = { "": "text-muted", faint: "text-faint", attention: "text-chrome", bad: "status-danger" };
const clampWidth = (w) => Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(Number(w) || WIDTH)));

module.exports = plugin.defineWindow((ctx) => {
    const App = ctx.GetService("App");
    const Layout = ctx.GetService("Layout");
    const Store = ctx.GetService("Store");
    const System = ctx.GetService("System");

    const prefs = Store.Value("prefs", { pinned: false, hidden: false, width: WIDTH });
    const seen = Store.Value("seen", { since: 0, keys: [] });
    const feed = Store.Memory("feed", { set: true, state: null, freshAt: 0, problem: "" });
    const app = ctx.GetService("Contracts").Use("renderdeck");
    const changed = ctx.CreateSignal();

    let windowVisible = true, beat = null, drag = null;
    const save = (part) => prefs.Set({ ...prefs.Get(), ...part });

    // ---- Where the panel is ----
    const inSettings = () => (App.Route() || {}).kind === "settings";
    const pinned = () => prefs.Get().pinned && !prefs.Get().hidden;
    const pinShowing = () => pinned() && !Layout.Narrow() && !inSettings();
    const panelOpen = (sid) => ["listed", "selected", "visible"].includes(Layout.PanelState("main", sid));
    const showing = () => windowVisible && (pinShowing() || (!inSettings() && Layout.PanelState("main") === "visible"));

    function pin(sessionId) {
        save({ pinned: true, hidden: false });
        const sid = sessionId || (App.Route() || {}).sessionId;
        if (sid) Layout.ClosePanel("main", { sessionId: sid });
        task.defer(watch);
    }
    function unpin() {
        save({ pinned: false });
        const r = App.Route();
        if (r && r.kind === "session") Layout.OpenPanel("main", { mode: "open" });
        task.defer(watch);
    }
    function open() {
        if (!Layout.Narrow()) {
            const r = App.Route();
            if (prefs.Get().pinned || !r || r.kind !== "session") return pin();
        }
        Layout.OpenPanel("main", { mode: "open" });
        task.defer(watch);
    }
    function toggle() {
        if (pinShowing()) save({ hidden: true });
        else if (showing()) Layout.ClosePanel("main");
        else open();
    }

    // While a panel is on screen: tell app.js, count its failures as seen, and keep ages moving.
    function watch() {
        if (beat) beat.cancel();
        beat = null;
        if (!showing()) return;
        const live = app.Get();
        if (live) live.watching();
        markSeen();
        changed.Fire();
        beat = task.delay(BEAT, () => {
            beat = null;
            watch();
        });
    }

    // ---- What there is to say ----
    const failureKey = (j) => `${j.machine}/${j.app}/${j.name}/${j.ts}`;
    /** Failures nobody has opened the panel on yet. "Stopped" and "Ended" don't count. */
    function newFailures() {
        const { state } = feed.Get(), { since, keys } = seen.Get();
        if (!state || !since) return [];
        return state.history.filter((j) => j.state === "failed" && !j.covered && j.ts > since && !keys.includes(failureKey(j)));
    }
    function markSeen() {
        const fresh = newFailures();
        if (fresh.length) seen.Set({ ...seen.Get(), keys: [...seen.Get().keys, ...fresh.map(failureKey)].slice(-KEPT) });
    }
    const age = () => Date.now() - feed.Get().freshAt;
    const stale = () => !!feed.Get().problem || age() > STALE;
    const when = (t) => {
        const local = (s) => new Date((s + System.UtcOffset(s * 1000)) * 1000);   // read it with getUTC*
        const d = local(t), h = d.getUTCHours();
        const time = `${h % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
        const day = (x) => x.toISOString().slice(0, 10);
        const month = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ")[d.getUTCMonth()];
        return day(d) === day(local(Date.now() / 1000)) ? time : `${month} ${d.getUTCDate()}, ${time}`;
    };

    // ---- The panel ----
    const row = (r) => ui.row({ w: "full", gap: 8, align: r.tone === "attention" ? "center" : "start" }, [
        r.tone === "attention" ? ui.box({ w: 6, h: 6, radius: 3, shrink: false, fill: "status-warning" }) : null,
        ui.text(r.left, META, { color: TONES[r.tone], wrap: true, grow: 1, minW: 0 }),
        r.right ? ui.text(r.right, META, { color: TONES[r.tone], noWrap: true, shrink: false }) : null,
    ]);
    /** A percent fills from the left. An unmeasured job sweeps, or when it's still, sits in the middle. */
    function bar(c) {
        const { percent, still } = c.bar, opacity = still ? 0.5 : 1;
        if (percent != null) return ui.progressBar({ ...BAR, key: "bar", value: Math.min(100, percent), max: 100, height: 4, tone: "neutral", label: c.name, opacity });
        if (!still && !App.ReducedMotion()) return ui.progressBar({ ...BAR, key: "sweep", indeterminate: true, height: 4, tone: "neutral", label: c.name });
        return ui.row({ ...BAR, key: "still", h: 4, radius: 2, justify: "center", fill: "surface-2", label: c.name, opacity },
            [ui.box({ w: "30%", h: 4, radius: 2, fill: "icon-weak" })]);
    }
    const card = (c, live, inset) => ui.col({ key: c.key, w: "full", px: inset ? 0 : 8, py: inset ? 0 : 6, pl: inset ? 16 : 8, gap: 3 }, [
        ui.row({ w: "full", gap: 8, align: "start" }, [
            ui.text(c.name, { size: 13, lineHeight: 16, color: live ? "text-chrome" : "text-muted", wrap: true, grow: 1, minW: 0 }),
            c.right ? ui.text(c.right, { size: 13, lineHeight: 16, color: c.bad ? "status-danger" : "text-muted", tabular: true, maxW: 170, shrink: false }) : null,
        ]),
        c.bar && bar(c),
        ...c.rows.map(row),
        ...c.parts.map((p) => card(p, live, true)),
        ...c.after.map(row),
    ]);
    const head = (text) => ui.text(text, { size: 13, lineHeight: 28, color: "text-faint", px: 8, mt: 12 });
    const note = (text) => ui.text(text, { size: 13, lineHeight: 16, color: "text-faint", px: 8, py: 6, wrap: true });
    const section = (title, cards, live) => (cards.length ? [head(title), ...cards.map((c) => card(c, live))] : []);

    const button = (key, icon, label, onPress, on) =>
        ui.iconButton({ key: `renderdeck-${key}`, icon, label, help: label, variant: "ghost-muted", size: "small", pressed: !!on, onPress });

    function surface(isPin, sessionId) {
        changed.Version();
        feed.Version();
        prefs.Version();
        const { set, state, freshAt, problem } = feed.Get();
        const old = set && (state ? stale() : !!problem);
        const label = !set ? "Not set up" : !freshAt ? (problem ? "Not connected" : "Connecting…") : old ? "Out of date" : "Live";
        let body;
        if (!set) {
            body = [
                note("Add your Renderdeck server's address to this plugin's options, as url."),
                ui.row({ px: 8, py: 6 }, [ui.button({ text: "How to set it", size: "small", variant: "neutral", onPress: () => System.OpenExternal(SETUP) })]),
            ];
        } else if (!state) body = [];
        else {
            const v = panelView(state, when, old);
            body = [
                ...(v.running.length ? v.running.map((c) => card(c, true)) : [note("Nothing running")]),
                ...section("Up next", v.next, true),
                head("Recent"),
                ...(v.recent.length ? v.recent.map((c) => card(c)) : [note("Nothing yet")]),
                ...section("Offline", v.offline),
            ];
        }
        return ui.col({ key: "renderdeck-panel", w: "full", h: "full", minW: 0, minH: 0, fill: "bg-base", clip: true }, [
            ui.row({ w: "full", px: 10, py: 8, gap: 6, align: "center" }, [
                ui.icon("renderdeck", { size: 15, color: "icon-base" }),
                ui.text("Renders", { size: 13, weight: "semibold", color: "text-strong", noWrap: true }),
                ui.text(label, { size: 11, color: "text-faint", noWrap: true }),
                ui.box({ grow: 1 }),
                Layout.Narrow() ? null : isPin
                    ? button("pin", "layout-right-full", "Unpin to session panel", unpin, true)
                    : button("pin", "layout-right", "Pin across sessions", () => pin(sessionId)),
                isPin ? button("close", "close-small", "Close", () => save({ hidden: true })) : null,
            ]),
            ui.divider(),
            old ? ui.row({ w: "full", px: 10, py: 8, gap: 8, align: "start", fill: "status-danger-bg" }, [
                ui.icon("warning", { size: 14, color: "status-danger" }),
                ui.text(feedAlert(problem, freshAt ? age() / 1000 : null), { size: 12, lineHeight: 16, color: "text-chrome", wrap: true, grow: 1, minW: 0 }),
            ]) : null,
            ui.col({ key: "renderdeck-list", w: "full", grow: 1, minH: 0, px: 4, pt: 6, pb: 16, scrollY: true, opacity: old ? 0.5 : 1 }, body),
        ]);
    }

    // ---- The indicator ----
    /** What the title bar says, or null for nothing. */
    function indicator() {
        const { state } = feed.Get();
        if (!state) return null;
        const jobs = age() > GONE ? [] : liveJobs(state.machines).filter((j) => j.state !== "queued");
        const failed = showing() ? 0 : newFailures().length;
        if (!jobs.length && !failed) return null;
        const known = jobs.length && jobs.every((j) => j.percent != null);     // an average of only some would mislead
        const percent = known && !stale() ? `, ${Math.floor(jobs.reduce((n, j) => n + j.percent, 0) / jobs.length)}%` : "";
        const word = jobs.every((j) => j.app === "Agent" && j.apps.length === 1) ? "running" : "rendering";
        const failures = `${failed} failed`;
        const text = jobs.length ? `${jobs.length} ${word}${percent}` : failures;
        const label = [text, failed && jobs.length && failures, stale() && "out of date"].filter(Boolean).join(", ");
        return { text, failed, failures, stale: stale(), label: `${label}. Show renders` };
    }
    ctx.AddSlot({
        id: "indicator",
        at: "titlebar.end",
        order: 50,
        render: () => {
            feed.Version();
            prefs.Version();
            seen.Version();
            const i = indicator();
            return i && ui.pill({
                key: "renderdeck-indicator",
                text: i.text,
                icon: "renderdeck",
                tone: i.failed ? "danger" : undefined,
                opacity: i.stale ? 0.5 : 1,
                label: i.label,
                help: i.failed ? i.failures : i.stale ? "Out of date" : "Renders",
                onPress: open,
            });
        },
    });

    // ---- Where it plugs in ----
    ctx.AddMenuItem({
        menu: "session.panel",
        id: "open",
        title: "Renders",
        description: "Renders and jobs on every machine",
        icon: "renderdeck",
        order: 36,
        opened: (sid) => (pinned() && !Layout.Narrow()) || panelOpen(sid),
        detail: () => (pinned() && !Layout.Narrow() ? "Pinned" : undefined),
        run: open,
    });
    ctx.AddPanel({
        id: "main",
        title: "Renders",
        icon: "renderdeck",
        launcher: false,
        width: WIDTH,
        mobile: { title: "Renders", order: 36, kind: "menu", icon: "renderdeck" },
        enabled: () => !pinned() || Layout.Narrow(),
        render: (_view, props) => {
            if (!beat) task.defer(watch);
            return surface(false, props.sessionId);
        },
        onFocus: () => task.defer(watch),
    });
    ctx.AddSlot({
        id: "pinned",
        at: "window.right",
        order: -10,       // inside other plugins' columns, so theirs stay at the edge
        render: () => {
            prefs.Version();
            if (!pinShowing()) return null;
            if (!beat) task.defer(watch);
            const width = clampWidth(prefs.Get().width);
            const grip = ui.box({
                key: "renderdeck-grip", w: 4, h: "full", shrink: false, cursor: "ew-resize",
                onDrag: (ev) => {
                    if (typeof ev.x !== "number") return;
                    if (ev.phase === "down") drag = { x: ev.x, width };
                    else if (ev.phase === "move" && drag) save({ width: clampWidth(drag.width + drag.x - ev.x) });
                    else if (ev.phase === "up") drag = null;
                },
            });
            return ui.row({ key: "renderdeck-pinned", w: width, h: "full", pr: 8, pb: 8, shrink: false }, [
                grip,
                ui.col({ grow: 1, minW: 0, h: "full", radius: 10, fill: "bg-base", border: "border-weak", borderWidth: 1, clip: true }, [surface(true)]),
            ]);
        },
    });
    ctx.AddCommand({ id: "open", title: "Show Renders", description: "Open the Renderdeck panel", group: "View", keywords: "renderdeck jobs queue", slash: { name: "renders" }, run: open });
    ctx.AddCommand({ id: "toggle", title: "Toggle Renders", description: "Show or hide the Renderdeck panel", group: "View", keywords: "renderdeck jobs queue", run: toggle });
    ctx.AddCommand({
        id: "pin", title: "Pin / Unpin Renders", description: "Keep Renders at the window's right edge across sessions", group: "View", keywords: "renderdeck",
        enabled: () => !Layout.Narrow(),
        run: () => (pinned() ? unpin() : pin()),
    });

    // ---- Keeping up ----
    feed.Changed.Connect(() => {
        if (showing()) markSeen();
    });
    App.VisibilityChanged.Connect((visible) => {
        windowVisible = visible !== false;
        watch();
    });
    App.ReducedMotionChanged.Connect(() => changed.Fire());
    App.RouteChanged.Connect(() => task.defer(watch));
    task.defer(watch);
});
