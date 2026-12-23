// Runs both halves against a fake host. `node --test opencode-plugin/test/`
import assert from "node:assert/strict";
import fs from "node:fs";
import Module, { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const load = Module._load;
const node = (kind) => (...a) => {
    const kids = a.find(Array.isArray) || [];
    const props = Object.assign({}, ...a.filter((x) => x && typeof x === "object" && !Array.isArray(x)));
    return { kind, props: typeof a[0] === "string" ? { text: a[0], ...props } : props, kids: kids.filter(Boolean) };
};
const ui = new Proxy({}, { get: (_t, kind) => node(kind) });
Module._load = (id, ...r) => id === "@opencode/ui" ? ui
    : id === "@opencode/plugin" ? { defineWindow: (f) => f, defineApp: (f) => f } : load(id, ...r);

const job = (name, more) => ({ id: name, name, state: "rendering", percent: null, ...more });
const machine = (name, app, jobs = [], more) => ({ machine: name, app, online: true, age_s: 1, jobs, ...more });
const feedOf = (machines, history = []) => ({ now: Math.random(), machines, history });
const failed = (ts) => ({ machine: "A", app: "After Effects", name: "Titles", state: "failed", error: "No footage", ts, elapsed_s: 5 });
const RENDERING = [machine("A", "DaVinci Resolve", [job("Film", { percent: 60 }), job("Later", { state: "queued" })]), machine("B", "After Effects", [job("Titles", { percent: 77 })])];

/** One app, with both halves running. `reply` answers each request. */
function host({ url = "http://deck:8090", reply, disk = {} }) {
    const h = { requests: [], timers: [], slots: {}, commands: {}, opened: [], panel: "closed", route: { kind: "session", sessionId: "s" }, provided: {} };
    const signal = () => { const fs = []; return { Connect: (f) => fs.push(f), Fire: (...a) => fs.forEach((f) => f(...a)), Version: () => 0 }; };
    const stores = {};
    const store = (kept) => (name, initial) => kept[name] ||= (() => {
        let v = initial; const Changed = signal();
        return { Get: () => v, Set: (x) => { v = structuredClone(x); Changed.Fire(v); }, Version: () => 0, Changed };
    })();
    h.stores = stores;
    const services = {
        App: { ReducedMotion: () => !!h.calm, ReducedMotionChanged: signal(), PluginOptions: () => ({ url }), Route: () => h.route, VisibilityChanged: signal(), RouteChanged: signal() },
        Contracts: { Provide: (id, v) => { h.provided[id] = v; }, Use: (id) => ({ Get: () => h.provided[id] }) },
        Http: { FetchAsync: async (r) => { h.requests.push(r.url); return reply(); } },
        Layout: { Narrow: () => false, PanelState: () => h.panel, OpenPanel: () => { h.panel = "visible"; }, ClosePanel: () => { h.panel = "closed"; } },
        Store: { Value: store(disk), Memory: store(stores) },
        System: { UtcOffset: () => 0, OpenExternal() {} },
    };
    globalThis.task = {
        defer: (f) => { queueMicrotask(f); },
        delay: (s, f) => { const t = { s, f, cancel() { h.timers = h.timers.filter((x) => x !== t); } }; h.timers.push(t); return t; },
    };
    const ctx = { GetService: (n) => services[n], CreateSignal: signal, AddMenuItem() {}, AddPanel: (p) => { h.main = p; },
        AddSlot: (s) => { h.slots[s.id] = s; }, AddCommand: (c) => { h.commands[c.id] = c; } };
    require("../app.js")(ctx);
    require("../init.js")(ctx);
    h.openWindow = () => {
        const w = { slots: {} };
        require("../init.js")({ ...ctx, AddPanel() {}, AddCommand() {}, AddSlot: (s) => { w.slots[s.id] = s; } });
        w.pill = () => w.slots.indicator.render()?.props ?? null;
        return w;
    };
    h.settle = () => new Promise((r) => setTimeout(r, 5));
    h.poll = async () => { const t = h.timers.find((x) => x.s !== 4); t.cancel(); t.f(); await h.settle(); };
    h.wait = () => h.timers.find((x) => x.s !== 4).s;
    h.pill = () => h.slots.indicator.render()?.props ?? null;
    h.bars = () => { const out = []; const walk = (n) => { if (n.kind === "progressBar" || n.props.key === "still") out.push([n.props.label, n.kind === "row" ? "still" : n.props.indeterminate ? "sweep" : n.props.value, n.props.opacity ?? 1]); n.kids.forEach(walk); }; walk(h.main.render({}, { sessionId: "s" })); return out; };
    h.text = () => { const out = []; const walk = (n) => { out.push(n.props.text); n.kids.forEach(walk); }; walk(h.main.render({}, { sessionId: "s" })); return out.filter(Boolean).join("|"); };
    return h;
}
const ok = (json) => ({ ok: true, status: 200, json });

test("jobs.js is the server's copy", () => {
    const read = (p) => fs.readFileSync(new URL(p, import.meta.url), "utf8");
    assert.equal(read("../jobs.js"), read("../../server/jobs.js"), "run: cp server/jobs.js opencode-plugin/");
});

test("no address: asks for one and sends nothing", async () => {
    for (const url of ["", "deck:8090"]) {
        const h = host({ url, reply: () => assert.fail() });
        await h.settle();
        assert.deepEqual(h.requests, []);
        assert.match(h.text(), /Not set up/);
        assert.equal(h.pill(), null);
    }
});

test("the address may be the web panel's", () => {
    const { address } = require("../app.js");
    for (const url of ["http://deck:8090", " http://deck:8090/ ", "http://deck:8090/panel"]) assert.equal(address({ url }), "http://deck:8090");
    assert.equal(address({ url: "file:///etc" }), "");
});

test("the indicator counts what is running and hides when nothing is", async () => {
    let state = feedOf(RENDERING);
    const h = host({ reply: () => ok(state) });
    await h.settle();
    assert.equal(h.pill().text, "2 rendering, 68%");
    state = feedOf([machine("A", "Agent", [job("Tidy")])]);
    await h.poll();
    assert.equal(h.pill().text, "1 running");
    state = feedOf([...RENDERING, machine("C", "Agent", [job("Tidy")])]);
    await h.poll();
    assert.equal(h.pill().text, "3 rendering", "no average when one is unmeasured");
    state = feedOf([machine("A", "DaVinci Resolve", [job("Later", { state: "queued" })])]);
    await h.poll();
    assert.equal(h.pill(), null);
});

test("every running job has a bar, and only measured ones show an amount", async () => {
    const jobs = [job("Measured", { percent: 40 }), job("None yet", { percent: 0 }), job("Unmeasured", { elapsed_s: 501 }), job("Stuck", { state: "stalled" }),
        job("Stuck at 40", { state: "stalled", percent: 40 }), job("Old percent", { percent: 9, progress_age_s: 300 }), job("Paused", { stage: "Paused" }), job("Later", { state: "queued" })];
    let reply = () => ok(feedOf([machine("A", "Agent", jobs), machine("B", "Agent", [job("Silent")], { age_s: 90 })]));
    const h = host({ reply: () => reply() });
    await h.settle();
    const bars = () => Object.fromEntries(h.bars().map(([name, ...rest]) => [name, rest]));
    assert.deepEqual(bars(), { "Measured": [40, 1], "None yet": [0, 1], "Unmeasured": ["sweep", 1], "Stuck": ["still", 0.5],
        "Stuck at 40": [40, 0.5], "Old percent": [9, 0.5], "Paused": ["still", 0.5], "Silent": ["still", 0.5] });
    assert.match(h.text(), /Unmeasured\|Running\|A, Agent\|8m 21s so far/);
    h.calm = true;
    assert.deepEqual(bars().Unmeasured, ["still", 1]);
    h.calm = false;
    reply = () => ({ ok: false, status: 0 });
    await h.poll();
    assert.deepEqual([bars().Unmeasured, bars().Measured], [["still", 0.5], [40, 0.5]], "nothing moves when the feed is out of date");
});

test("repeated successes share a line; failures and gaps don't", () => {
    const { foldHistory, panelView } = require("../jobs.js");
    const done = (ts, more) => ({ machine: "A", app: "Baku", name: "drive", state: "complete", elapsed_s: 10, ts, covered: false, ...more });
    const lines = (history) => panelView({ machines: [], history }, String).recent.map((c) => c.name);
    const elsewhere = (ts) => done(ts, { machine: "B", app: "Agent", name: "backup" });
    const history = [done(1000), done(980), elsewhere(970), done(960)];
    const before = structuredClone(history);
    assert.deepEqual(lines(history), ["drive, 3 renders", "backup"]);
    assert.deepEqual(history, before);
    assert.match(panelView({ machines: [], history }, String).recent[0].rows[0].left, /took 30s in all/);
    assert.deepEqual(lines([done(1000), done(980, { state: "failed" }), done(960, { state: "failed" }), done(940)]), ["drive", "drive", "drive", "drive"]);
    assert.deepEqual(lines([done(1000), done(980, { state: "cancelled" }), done(960)]), ["drive", "drive", "drive"]);
    assert.deepEqual(lines([done(1000), done(980, { name: "other" }), done(960)]), ["drive", "other", "drive"]);
    assert.deepEqual(lines([done(1000), done(980, { machine: "C" }), done(960, { app: "Agent" })]), ["drive", "drive", "drive"]);
    assert.deepEqual(lines([done(9000), done(1000)]), ["drive", "drive"], "hours apart");
    assert.deepEqual(lines([elsewhere(1000), elsewhere(980)]), ["backup, 2 runs"]);
    assert.deepEqual(lines(Array.from({ length: 25 }, (_, i) => done(9000 - i * 20))), ["drive, 25+ renders"], "the server sends no more than that");
    assert.equal(foldHistory([]).length, 0);
});

const NOW = 1e6, DAY = 86400;
const at = (history, machines = []) => ({ now: NOW + Math.random(), machines, history });

test("a failure shows until the panel is opened, running or not", async () => {
    let state = at([failed(NOW - 60)]);
    const h = host({ reply: () => ok(state) });
    await h.settle();
    assert.deepEqual([h.pill().text, h.pill().tone], ["1 failed", "danger"]);
    state = at([failed(NOW - 60)], RENDERING);
    await h.poll();
    assert.deepEqual([h.pill().text, h.pill().tone], ["2 rendering, 68%", "danger"]);
    assert.match(h.pill().label, /1 failed/);
    state = at([failed(NOW - 30), failed(NOW - 60)]);
    await h.poll();
    assert.equal(h.pill().text, "2 failed");
    h.pill().onPress();
    await h.settle();
    assert.equal(h.panel, "visible");
    assert.equal(h.pill(), null);
    assert.match(h.text(), /Failed.*No footage/);
    h.panel = "closed";
    assert.equal(h.pill(), null);
    state = at([failed(NOW - 30), failed(NOW - 60), failed(NOW - 90)]);
    await h.poll();
    assert.equal(h.pill().text, "1 failed", "reported late, with an earlier end time");
});

test("seen failures stay seen after a restart and in other windows; unseen ones stay", async () => {
    const disk = {}, state = at([failed(NOW - 60)]);
    let h = host({ disk, reply: () => ok(state) });
    await h.settle();
    h = host({ disk, reply: () => ok({ ...state, now: NOW + 3 * DAY }) });
    await h.settle();
    assert.equal(h.pill().text, "1 failed", "still unseen days later");
    const other = h.openWindow();
    assert.equal(other.pill().text, "1 failed");
    h.commands.open.run();
    await h.settle();
    h.panel = "closed";
    assert.equal(other.pill(), null);
    h = host({ disk, reply: () => ok(state) });
    await h.settle();
    assert.equal(h.pill(), null);
});

test("old failures, stops and unclear endings aren't news", async () => {
    const other = (state) => ({ ...failed(NOW - 5), state, error: "logs say nothing" });
    const h = host({ reply: () => ok(at([other("cancelled"), other("ended"), other("complete"), { ...failed(NOW - 5), covered: true }, failed(NOW - DAY - 60)])) });
    await h.settle();
    assert.equal(h.pill(), null);
});

test("a failure outlasts a lost server, but running jobs don't forever", async () => {
    let reply = () => ok(at([failed(NOW - 60)], RENDERING));
    const h = host({ reply: () => reply() });
    await h.settle();
    reply = () => ({ ok: false, status: 0 });
    await h.poll();
    h.stores.feed.Set({ ...h.stores.feed.Get(), freshAt: Date.now() - 700000 });
    assert.equal(h.pill().text, "1 failed");
});

test("one poll at a time, fast only while a panel is showing", async () => {
    let state = feedOf(RENDERING);
    const h = host({ reply: () => ok(state) });
    await h.settle();
    assert.equal(h.wait(), 10);
    h.commands.open.run();
    await h.settle();
    assert.equal(h.requests.length, 2, "opening the panel polls at once");
    assert.equal(h.wait(), 2);
    h.provided.renderdeck.watching();      // a second window
    await h.settle();
    assert.equal(h.requests.length, 2);
    state = feedOf([]);
    await h.poll();
    assert.equal(h.wait(), 5);
    assert.equal(h.timers.filter((t) => t.s !== 4).length, 1);
    assert.equal(require("../app.js").wait(false, false, 0), 30);
});

test("errors keep the old data, say so and back off", async () => {
    let reply = () => ok(feedOf(RENDERING));
    const h = host({ reply: () => reply() });
    await h.settle();
    const problems = [[() => ({ ok: false, status: 0 }), /Can't reach the render server\. Showing what was true/],
        [() => { throw new Error("x"); }, /Can't reach/], [() => ({ ok: false, status: 502 }), /error \(502\)/], [() => ok({ hello: 1 }), /isn't a Renderdeck server/]];
    for (const [r, words] of problems) {
        reply = r;
        await h.poll();
        assert.match(h.text(), words);
        assert.match(h.text(), /Out of date.*Film/);
        assert.equal(h.pill().text, "2 rendering");
    }
    assert.equal(h.wait(), 40);
    reply = () => ok(feedOf(RENDERING));
    await h.poll();
    assert.match(h.text(), /Live/);
    assert.equal(h.pill().text, "2 rendering, 68%");
});

test("never connected isn't shown as an empty queue", async () => {
    const h = host({ reply: () => ({ ok: false, status: 0 }) });
    await h.settle();
    assert.match(h.text(), /Not connected.*Can't reach the render server\./);
    assert.doesNotMatch(h.text(), /Nothing running|Showing what was true/);
});
