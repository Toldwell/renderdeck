from __future__ import annotations

import http.client
import json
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

    def test_silent_machine_goes_offline_and_keeps_no_live_jobs(self) -> None:
        self.report(AGENT)
        db = self.server.db()
        db.execute("UPDATE snapshot SET ts = ts - 200")
        db.commit()
        db.close()
        row = self.rows()["studio-a", "Agent"]
        self.assertEqual((row["online"], row["jobs"]), (False, []))
        self.assertEqual(self.server.state()["offline"], 1)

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
        self.assertNotIn(b"test-token", call("GET", "/api/state")[1])


if __name__ == "__main__":
    unittest.main()
