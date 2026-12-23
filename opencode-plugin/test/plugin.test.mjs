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
function host({ url = "http://deck:8090", reply }) {
    const h = { requests: [], timers: [], slots: {}, commands: {}, opened: [], panel: "closed", route: { kind: "session", sessionId: "s" }, provided: {} };
    const signal = () => { const fs = []; return { Connect: (f) => fs.push(f), Fire: (...a) => fs.forEach((f) => f(...a)), Version: () => 0 }; };
    const stores = {};
    const value = (name, initial) => stores[name] ||= (() => {
        let v = initial; const Changed = signal();
        return { Get: () => v, Set: (x) => { v = structuredClone(x); Changed.Fire(v); }, Version: () => 0, Changed };
    })();
    h.stores = stores;
    const services = {
        App: { PluginOptions: () => ({ url }), Route: () => h.route, VisibilityChanged: signal(), RouteChanged: signal() },
        Contracts: { Provide: (id, v) => { h.provided[id] = v; }, Use: (id) => ({ Get: () => h.provided[id] }) },
        Http: { FetchAsync: async (r) => { h.requests.push(r.url); return reply(); } },
        Layout: { Narrow: () => false, PanelState: () => h.panel, OpenPanel: () => { h.panel = "visible"; }, ClosePanel: () => { h.panel = "closed"; } },
        Store: { Value: value, Memory: value },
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
    h.settle = () => new Promise((r) => setTimeout(r, 5));
    h.poll = async () => { const t = h.timers.find((x) => x.s !== 4); t.cancel(); t.f(); await h.settle(); };
    h.wait = () => h.timers.find((x) => x.s !== 4).s;
    h.pill = () => h.slots.indicator.render()?.props ?? null;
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
    state = feedOf([machine("A", "DaVinci Resolve", [job("Later", { state: "queued" })])]);
    await h.poll();
    assert.equal(h.pill(), null);
});

test("a new failure tints the indicator until the panel is opened; old ones don't", async () => {
    let state = feedOf(RENDERING, [failed(100)]);
    const h = host({ reply: () => ok(state) });
    await h.settle();
    assert.equal(h.pill().tone, undefined);
    state = feedOf(RENDERING, [failed(200), failed(100)]);
    await h.poll();
    assert.equal(h.pill().tone, "danger");
    h.pill().onPress();
    await h.settle();
    assert.equal(h.panel, "visible");
    assert.equal(h.pill().tone, undefined);
    assert.match(h.text(), /Failed.*No footage/);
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
