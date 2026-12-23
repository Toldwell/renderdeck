// The app half: one poll for the whole app. Windows read what it finds from the `feed` store, and
// call `watching` while a panel is on screen.

const plugin = require("@opencode/plugin");
const { liveJobs } = require("./jobs");

const TIMEOUT = 20;      // seconds; a slow answer beats none
const WATCHED = 12000;   // ms a window's last word that its panel is showing holds for
const MAX_RETRY = 60;
const DAY = 86400;

/** The server's address from the plugin's options, with or without /panel, or "" if there is none. */
function address(options) {
    const url = String((options && options.url) || "").trim().replace(/\/+$/, "").replace(/\/panel$/, "");
    return /^https?:\/\/[^/\s]/i.test(url) ? url : "";
}

/** Seconds until the next poll. */
function wait(watched, running, failures) {
    const usual = watched ? (running ? 2 : 5) : running ? 10 : 30;
    return failures ? Math.min(MAX_RETRY, Math.max(usual, 5 * 2 ** (failures - 1))) : usual;
}

module.exports = plugin.defineApp((ctx) => {
    const App = ctx.GetService("App");
    const Http = ctx.GetService("Http");
    const Store = ctx.GetService("Store");
    const feed = Store.Memory("feed", { set: true, state: null, freshAt: 0, problem: "" });
    const Contracts = ctx.GetService("Contracts");

    const seen = Store.Value("seen", { since: 0, keys: [] });

    let timer = null, busy = false, failures = 0, watchedAt = 0;
    const watched = () => Date.now() - watchedAt < WATCHED;

    async function poll() {
        if (busy) return;
        busy = true;
        if (timer) timer.cancel();
        timer = null;
        const url = address(App.PluginOptions()), was = feed.Get();
        let next;
        if (!url) next = { set: false, state: null, freshAt: 0, problem: "" };
        else {
            let problem = "", state = null;
            try {
                const r = await Http.FetchAsync({ url: `${url}/api/state`, timeout: TIMEOUT });
                if (!r.status) problem = "Can't reach the render server.";
                else if (!r.ok) problem = `The status feed returned an error (${r.status}).`;
                else if (!r.json || !Array.isArray(r.json.machines) || !Array.isArray(r.json.history)) problem = "That address isn't a Renderdeck server.";
                else state = r.json;
            } catch (_) {
                problem = "Can't reach the render server.";
            }
            const moved = state && (!was.state || state.now !== was.state.now);
            next = { set: true, state: state || was.state, freshAt: moved ? Date.now() : was.freshAt, problem };
        }
        failures = next.problem ? failures + 1 : 0;
        // First use: failures from more than a day ago aren't news.
        if (next.state && !seen.Get().since) seen.Set({ since: next.state.now - DAY, keys: [] });
        feed.Set(next);
        busy = false;
        const running = next.state ? liveJobs(next.state.machines).length > 0 : false;
        timer = task.delay(wait(watched(), running, failures), () => {
            timer = null;      // cancelling a running task also drops its request
            void poll();
        });
    }

    Contracts.Provide("renderdeck", {
        watching() {
            const opened = !watched();
            watchedAt = Date.now();
            if (opened) task.defer(poll);      // don't make a new panel wait out the slow interval
        },
    });
    task.defer(poll);
});

module.exports.address = address;
module.exports.wait = wait;
