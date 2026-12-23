from __future__ import annotations

import contextlib
import http.client
import io
import json
import re
import tempfile
import threading
import time
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path

from test_server_history import load_server

# What the watchers sent before the optional fields existed. They must never need an update.
OLD_RESOLVE = {"machine": "studio-a", "app": "DaVinci Resolve", "jobs": [
    {"id": "r1", "name": "Trailer.mov", "state": "rendering", "percent": 42.0, "elapsed_s": 0.0,
     "output": "/renders/Trailer.mov", "error": None}]}
OLD_AE = {"machine": "studio-a", "app": "After Effects", "jobs": [
    {"id": "seq", "name": "Titles", "state": "stalled", "percent": None, "elapsed_s": 90.0, "output": "", "error": None}]}
AGENT = {"machine": "studio-a", "app": "Agent", "jobs": [
    {"id": "7-20260101120000", "name": "Title loop 4K", "state": "rendering", "percent": 50.0, "elapsed_s": 60.0,
     "stage": "Rendering", "detail": "1 of 2: Loop", "frames_done": 84, "frames_total": 168, "eta_s": 55,
     "progress_age_s": 2, "quiet_s": 1, "covers": ["r1"], "unknown_future_field": {"a": 1}}]}


class Extras(unittest.TestCase):
    def setUp(self) -> None:
        self.server = load_server()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.server.DB = str(Path(tmp.name) / "state.db")
        self.server.TOKEN = "test-token"

    def report(self, payload: dict) -> None:
        self.server.record(*self.server.normalize_report(payload))

    def rows(self) -> dict:
        return {(m["machine"], m["app"]): m for m in self.server.state()["machines"]}

    def test_old_payloads_are_stored_exactly_as_before(self) -> None:
        for payload in (OLD_RESOLVE, OLD_AE):
            self.assertEqual(self.server.normalize_report(payload)[2], payload["jobs"])

    def test_one_machine_keeps_all_three_programs(self) -> None:
        for payload in (OLD_RESOLVE, OLD_AE, AGENT):
            self.report(payload)
        rows = self.rows()
        self.assertEqual({k[1]: v["jobs"][0]["source"] for k, v in rows.items()},
                         {"DaVinci Resolve": "Resolve", "After Effects": "AE", "Agent": "Agent"})
        self.assertEqual(rows["studio-a", "DaVinci Resolve"]["jobs"][0]["percent"], 42.0)

    def test_optional_fields_survive_and_unknown_ones_are_dropped(self) -> None:
        self.report(AGENT)
        job = self.rows()["studio-a", "Agent"]["jobs"][0]
        sent = dict(AGENT["jobs"][0])
        sent.pop("unknown_future_field")
        self.assertEqual({k: job[k] for k in sent}, sent)

    def test_agent_jobs_are_not_active_renders(self) -> None:
        self.report(AGENT)
        self.assertEqual(self.server.state()["active"], 0)
        self.report(OLD_RESOLVE)
        self.assertEqual(self.server.state()["active"], 1)

    def test_bad_optional_values_are_rejected(self) -> None:
        for field, value in (("stage", 5), ("stage", "x" * 81), ("eta_s", -1), ("eta_s", float("nan")),
                             ("eta_s", True), ("frames_done", 1.5), ("frames_total", "9"), ("covers", "r1"),
                             ("covers", [1]), ("covers", ["x"] * 51), ("ended_at", float("inf"))):
            bad = {"machine": "m", "app": "Agent", "jobs": [{"id": "1", "name": "n", "state": "rendering", field: value}]}
            with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                self.server.normalize_report(bad)

    def finished(self, app: str, i: int, **extra) -> dict:
        return {"machine": "studio-a", "app": app,
                "jobs": [{"id": str(i), "name": f"{app} {i}", "state": "complete", **extra}]}

    def test_history_uses_real_end_time_but_never_the_future(self) -> None:
        now = time.time()
        self.report(self.finished("Agent", 1, ended_at=now - 3600))
        self.report(self.finished("Agent", 2, ended_at=now + 9999))
        self.report(self.finished("Agent", 1, ended_at=now - 3600))
        got = {h["name"]: h["ts"] for h in self.server.state()["history"]}
        self.assertEqual(len(got), 2)
        self.assertAlmostEqual(got["Agent 1"], now - 3600, delta=1)
        self.assertLessEqual(got["Agent 2"], time.time())

    def test_agent_jobs_do_not_push_renders_out_of_history(self) -> None:
        self.report(self.finished("After Effects", 0))
        for i in range(40):
            self.report(self.finished("Agent", i))
        apps = [h["name"].rsplit(" ", 1)[0] for h in self.server.state()["history"]]
        self.assertEqual((apps.count("After Effects"), apps.count("Agent")), (1, 25))

    def test_a_wrapped_render_is_marked_in_history(self) -> None:
        self.report({**AGENT, "jobs": [{**AGENT["jobs"][0], "covers": ["1"]}]})
        self.report(self.finished("Baku", 1))
        self.report(self.finished("Baku", 2))
        self.assertEqual({h["name"]: h["covered"] for h in self.server.state()["history"]}, {"Baku 1": True, "Baku 2": False})

    def test_a_wrapped_render_comes_back_unless_its_job_finished(self) -> None:
        def hidden() -> bool:
            return next(h["covered"] for h in self.server.state()["history"] if h["name"] == "Baku 1")

        def agent(state: str | None) -> None:
            job = {"id": "j", "name": "n", "state": state, "covers": ["1"]}
            self.report({**AGENT, "jobs": [job] if state else []})

        self.report(self.finished("Baku", 1))
        for end in ("failed", "cancelled", None):                 # None: the job vanished
            agent("rendering")
            self.assertTrue(hidden())
            agent(end)
            self.assertFalse(hidden(), end)
        agent("rendering")
        db = self.server.db()
        db.execute("UPDATE snapshot SET ts = ts - 200 WHERE app = 'Agent'")       # its machine went quiet
        db.commit()
        db.close()
        self.assertFalse(hidden())
        agent("complete")
        agent(None)
        self.assertTrue(hidden())

    def test_ended_is_kept_in_history_and_is_not_a_failure(self) -> None:
        self.report({"machine": "a", "app": "Baku", "jobs": [
            {"id": "1", "name": "n", "state": "ended", "percent": 93.0, "elapsed_s": 9.0, "error": "15 of 16 frames"}]})
        self.assertEqual([(h["state"], h["error"]) for h in self.server.state()["history"]], [("ended", "15 of 16 frames")])
        self.assertEqual(self.server.state()["active"], 0)

    def test_being_quiet_does_not_change_the_state(self) -> None:
        self.report({"machine": "a", "app": "Agent", "jobs": [
            {"id": "1", "name": "n", "state": "rendering", "percent": None, "elapsed_s": 900.0, "quiet_s": 600}]})
        self.assertEqual(self.server.state()["machines"][0]["jobs"][0]["state"], "rendering")
        self.assertNotIn("No new output", (Path(__file__).parents[1] / "server/panel.html").read_text(encoding="utf-8"))

    # ── what public reads show ──
    def test_folders_never_leave_the_server_without_the_token(self) -> None:
        mac, win = "/Volumes/Secret Client's; Files/Job 9/Trailer v2.mov", "C:\\Secret Client\\Job 9\\Trailer.mov"
        for i, (app, path, state) in enumerate((("DaVinci Resolve", mac, "rendering"), ("After Effects", win, "failed"),
                                                ("Baku", "/Volumes/Secret Client/shot_010/", "complete"))):
            self.report({"machine": "a", "app": app, "jobs": [
                {"id": str(i), "name": "n", "state": state, "percent": 5.0, "elapsed_s": 1.0, "output": path,
                 "error": f"can't write: {path} (disk full)", "detail": f"to {path}"}]})
        text = json.dumps(self.server.state())
        for private in ("Secret", "Job 9", "Volumes", "C:"):
            self.assertNotIn(private, text)
        outputs = {m["app"]: m["jobs"][0]["output"] for m in self.server.state()["machines"]}
        self.assertEqual(outputs, {"DaVinci Resolve": "Trailer v2.mov", "After Effects": "Trailer.mov", "Baku": "shot_010"})
        self.assertIn("can't write: Trailer.mov (disk full)", text)
        self.assertEqual(self.rows()["a", "DaVinci Resolve"]["jobs"][0]["output"], "Trailer v2.mov")
        self.assertIn(mac, json.dumps(self.server.state(full=True)))

    def test_redaction_leaves_ordinary_text_alone(self) -> None:
        for text in ("shot_010 / frames", "1/2 done", "Media offline: A014_C003", "http://example.com/a/b", "24/7 loop / v2"):
            self.assertEqual(self.server.redact({"name": text})["name"], text)

    # ── estimates ──
    def points(self, *rates: float, t: float = 1000.0, p: float = 0.0) -> list:
        out = [(t, p)]
        for r in rates:
            t, p = t + r, p + 1
            out.append((t, p))
        return out

    def test_estimate_waits_for_steady_progress(self) -> None:
        est = self.server.estimate
        steady = self.points(*[10] * 12)
        self.assertEqual(est(steady, steady[-1][0]), 880)
        self.assertEqual(est(steady, steady[-1][0] + 5), 875)
        self.assertIsNone(est(steady[:4], steady[3][0]))                       # too few steps
        fast = self.points(*[2] * 12)
        self.assertIsNone(est(fast, fast[-1][0]))                              # under a minute seen
        uneven = self.points(*[5] * 8, *[30] * 8)
        self.assertIsNone(est(uneven, uneven[-1][0]))                          # speed changed
        self.assertIsNone(est(steady, steady[-1][0] + 60))                     # stopped moving

    def test_estimate_comes_from_reports_an_old_watcher_already_sends(self) -> None:
        clock = [1000.0]
        self.server.time = type("T", (), {"time": staticmethod(lambda: clock[0])})
        seen = []
        for p in range(1, 14):
            clock[0] += 10
            job = {**OLD_RESOLVE["jobs"][0], "percent": float(p)}
            self.report({**OLD_RESOLVE, "jobs": [job]})
            seen.append(self.rows()["studio-a", "DaVinci Resolve"]["jobs"][0].get("eta_s"))
        self.assertIsNone(seen[0])
        self.assertEqual(seen[-1], 870)
        self.report({**OLD_RESOLVE, "jobs": [{**OLD_RESOLVE["jobs"][0], "percent": 2.0}]})   # started again
        self.assertNotIn("eta_s", self.rows()["studio-a", "DaVinci Resolve"]["jobs"][0])

    def test_a_watchers_own_estimate_wins(self) -> None:
        for _ in range(3):
            self.report(AGENT)
        self.assertEqual(self.rows()["studio-a", "Agent"]["jobs"][0]["eta_s"], 55)

    def test_old_resolve_watchers_waiting_jobs_are_not_called_rendering(self) -> None:
        waiting = {**OLD_RESOLVE, "jobs": [{**OLD_RESOLVE["jobs"][0], "percent": 0}]}
        for version, want in ((None, "queued"), ("0.3.0", "queued"), ("0.4.0+abcd1234", "rendering")):
            self.server.record(*self.server.normalize_report(waiting), version)
            self.assertEqual(self.rows()["studio-a", "DaVinci Resolve"]["jobs"][0]["state"], want)

    # ── machine colors ──
    def color(self, machine: str) -> str:
        self.report({"machine": machine, "app": "Baku", "jobs": []})
        return self.server.state()["colors"][machine]

    def test_colors_are_saved_and_reused_least_first(self) -> None:
        palette = list(self.server.COLORS.values())
        self.assertEqual([self.color(f"m{i}") for i in range(9)], [*palette, palette[0]])
        again = load_server()
        again.DB = self.server.DB
        self.assertEqual(again.state()["colors"]["m3"], palette[3])

    def test_color_overrides(self) -> None:
        text = json.dumps({"a": "teal", "b": "#8fc7ff", "orange": "#FF9F0A", "gray": "#8F8F8F", "dark": "#0000AA", "bad": 5})
        with contextlib.redirect_stderr(io.StringIO()) as err:
            got = self.server.color_overrides(text)
            self.assertEqual(self.server.color_overrides("nonsense"), {})
        self.assertEqual(got, {"a": "#38C7CC", "b": "#8FC7FF"})
        self.assertEqual(err.getvalue().count("can't use"), 4)
        self.server.OVERRIDES = {"a": self.server.COLORS["blue"]}
        self.assertEqual((self.color("b"), self.color("a")), (self.server.COLORS["green"], self.server.COLORS["blue"]))

    def test_silent_machine_goes_offline_and_keeps_no_live_jobs(self) -> None:
        self.report(AGENT)
        db = self.server.db()
        db.execute("UPDATE snapshot SET ts = ts - 200")
        db.commit()
        db.close()
        row = self.rows()["studio-a", "Agent"]
        self.assertEqual((row["online"], row["jobs"]), (False, []))
        self.assertEqual(self.server.state()["offline"], 1)

    def test_pages_stay_clear_of_the_iphone_clock_and_home_bar(self) -> None:
        """viewport-fit=cover draws under them, so a page that asks for it must pad every side."""
        for page in ("dashboard.html", "panel.html"):
            html = (Path(__file__).parents[1] / "server" / page).read_text(encoding="utf-8")
            if "viewport-fit=cover" not in html:
                continue
            paddings = re.findall(r"padding:([^;}]*)", "".join(re.findall(r"(?m)^\s*body\s*{[^}]*}", html)))
            self.assertEqual(len(paddings), 1, "a second body padding would drop the insets")
            for side in ("top", "right", "bottom", "left"):
                self.assertIn(f"env(safe-area-inset-{side}", paddings[0])

    def test_panel_and_access_over_http(self) -> None:
        httpd = ThreadingHTTPServer(("127.0.0.1", 0), self.server.H)
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        self.addCleanup(httpd.server_close)
        self.addCleanup(httpd.shutdown)

        def call(method: str, path: str, body: dict | None = None, token: str | None = None):
            c = http.client.HTTPConnection(*httpd.server_address)
            c.request(method, path, json.dumps(body) if body else None,
                      {"Authorization": f"Bearer {token}"} if token else {})
            r = c.getresponse()
            data = r.read()
            c.close()
            return r.status, data, r.headers

        self.assertEqual(call("POST", "/api/report", AGENT)[0], 401)
        self.assertEqual(call("POST", "/api/report", AGENT, "test-token")[0], 200)
        status, page, headers = call("GET", "/panel?x=1")
        self.assertEqual((status, headers["X-Frame-Options"]), (200, None))
        self.assertNotIn(b"test-token", page)
        self.assertEqual(call("GET", "/")[2]["X-Frame-Options"], "DENY")
        self.assertEqual(call("GET", "/inter.woff2")[1][:4], b"wOF2")
        for path in ("/jobs.js", "/logo.svg", "/favicon.svg", "/favicon-32.png", "/favicon-16.png", "/apple-touch-icon.png"):
            self.assertEqual(call("GET", path)[0], 200, path)
        self.assertNotIn(b"test-token", call("GET", "/api/state")[1])
        self.report({**OLD_RESOLVE, "jobs": [{**OLD_RESOLVE["jobs"][0], "output": "/private/place/x.mov"}]})
        for token, shown in ((None, False), ("wrong", False), ("test-token", True)):
            self.assertEqual(b"/private/place" in call("GET", "/api/state", token=token)[1], shown)


if __name__ == "__main__":
    unittest.main()
