from __future__ import annotations

import importlib.machinery
import importlib.util
import json
import os
import socket
import struct
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock


def load():
    loader = importlib.machinery.SourceFileLoader(
        "renderdeck_baku_test", str(Path(__file__).parents[1] / "watchers" / "renderdeck-baku"))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    loader.exec_module(module)
    return module


class Daemon:
    """A stand-in session: answers status requests, and records what it was asked."""

    def __init__(self, home: Path, name: str) -> None:
        self.ping, self.jobs, self.asked = {"running": None, "gpu_queue": None}, [], []
        self.log = home / f"{name}.log"
        self.log.write_text("")
        path = home / f"{name}.sock"
        self.server = socket.socket(socket.AF_UNIX)
        self.server.bind(str(path))
        self.server.listen()
        (home / "sessions").mkdir(exist_ok=True)
        (home / "sessions" / f"{name}.json").write_text(json.dumps({
            "session_id": name, "socket_path": str(path), "token": "t", "protocol": 4,
            "started_at": 1000.0, "log_file": str(self.log)}))
        threading.Thread(target=self.run, daemon=True).start()

    def run(self) -> None:
        while True:
            try:
                c, _ = self.server.accept()
            except OSError:
                return
            with c:
                n = struct.unpack(">I", c.recv(4))[0]
                req = json.loads(c.recv(n))
                self.asked.append(req["cmd"])
                result = {"session.ping": self.ping, "job.list": {"jobs": self.jobs},
                          "job.status": next((j for j in self.jobs if j["job_id"] == req["params"].get("job_id")), None)}
                body = json.dumps({"ok": True, "result": result[req["cmd"]]}).encode()
                c.sendall(struct.pack(">I", len(body)) + body)


class Baku(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory(dir="/tmp")           # socket paths have a short limit
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.mod = load()
        self.mod.HOME = self.home
        self.out = self.home / "shot_010"
        self.out.mkdir()
        self.now = time.time()

    def session(self, name: str = "a") -> Daemon:
        d = Daemon(self.home, name)
        self.addCleanup(d.server.close)
        return d

    def frames(self, *numbers: int, at: float | None = None, size: int = 1) -> None:
        for n in numbers:
            p = self.out / f"frame_{n:04d}.png"
            p.write_bytes(b"x" * size)
            os.utime(p, (at or self.now, at or self.now))

    def job(self, **over) -> dict:
        return {"job_id": "job-1", "cmd": "render.sequence", "name": "render.sequence", "state": "running", "stage": "render",
                "created_at": self.now - 100, "started_at": self.now - 100, "finished_at": None, "total_frames": 10,
                "frames_done": 99, "error": None,
                "params": {"out_dir": str(self.out), "frame_start": 1, "frame_end": 10}, **over}

    def test_progress_counts_finished_frames_not_the_daemons_claim(self) -> None:
        self.session().jobs = [self.job()]
        self.frames(1, 2, 3)
        self.frames(4, size=0)                                  # still being written
        self.frames(5, at=self.now - 5000)                      # from an earlier render
        self.frames(40)                                         # outside the range
        (j,) = self.mod.Watcher().poll(self.now)
        self.assertEqual((j["name"], j["state"], j["frames_done"], j["frames_total"], j["percent"]),
                         ("shot_010", "rendering", 3, 10, 30.0))
        self.assertNotIn("eta_s", j)

    def test_estimate_stall_and_encoding(self) -> None:
        d = self.session()
        d.jobs = [self.job(params={**self.job()["params"], "encode_mp4": "x.mp4"})]
        w = self.mod.Watcher()
        for i in range(1, 6):
            self.frames(i)
            (j,) = w.poll(self.now + i * 10)
        self.assertEqual(j["eta_s"], 50)
        (j,) = w.poll(self.now + 50 + self.mod.STALL_SECONDS + 1)
        self.assertEqual(j["state"], "stalled")
        self.frames(*range(6, 11))
        (j,) = w.poll(self.now + 800)
        self.assertEqual((j["state"], j["stage"]), ("rendering", "Encoding"))

    def test_waiting_for_the_gpu_is_queued(self) -> None:
        self.session().jobs = [self.job(stage="gpu_wait")]
        (j,) = self.mod.Watcher().poll(self.now)
        self.assertEqual((j["state"], j["stage"]), ("queued", "Waiting for the GPU"))

    def test_success_with_missing_frames_is_a_failure(self) -> None:
        d, w = self.session(), self.mod.Watcher()
        d.jobs = [self.job()]
        self.frames(1, 2, 3)
        w.poll(self.now)
        d.jobs = [self.job(state="succeeded", finished_at=self.now)]
        (j,) = w.poll(self.now)
        self.assertEqual((j["state"], j["error"]), ("failed", "Ended with 3 of 10 frames in the output folder"))

    def test_failed_and_cancelled(self) -> None:
        d = self.session()
        d.jobs = [self.job(state="failed", finished_at=self.now, error={"message": "No camera"}),
                  self.job(job_id="job-2", state="cancelled", finished_at=self.now)]
        self.assertEqual([(j["state"], j["error"]) for j in self.mod.Watcher().poll(self.now)],
                         [("failed", "No camera"), ("cancelled", None)])

    def test_session_that_dies_mid_render(self) -> None:
        d, w = self.session(), self.mod.Watcher()
        d.jobs = [self.job()]
        self.frames(1)
        w.poll(self.now)
        d.server.close()
        os.unlink(self.home / "a.sock")
        (j,) = w.poll(self.now)
        self.assertEqual((j["state"], j["frames_done"]), ("failed", 1))

    def test_a_render_someone_waits_on(self) -> None:
        d, w = self.session(), self.mod.Watcher()
        d.ping = {"running": {"command": "render.sequence", "ms": 5000}, "gpu_queue": None}
        with mock.patch.object(self.mod, "client_args", return_value={}):
            (j,) = w.poll(self.now)
        self.assertEqual((j["state"], j["percent"], j["detail"]), ("rendering", None, "frame count not available"))
        self.frames(1, 2)
        d.log.write_text("".join(f"00:01.000  render | Saved: '{self.out}/frame_{n:04d}.png'\n" for n in (1, 2)))
        d.ping = {"running": None}
        (j,) = w.poll(self.now + 5)
        self.assertEqual((j["name"], j["state"], j["frames_done"], j["output"]), ("shot_010", "complete", 2, str(self.out)))

    def test_command_line_gives_folder_and_range(self) -> None:
        ps = (f"/x/bin/ba --session ab render.sequence --out_dir /other --frame_start 1 --frame_end 5\n"
              f"/x/bin/ba --session a render.sequence --out_dir /r/my shot --frame_start 1 --frame_end 5 --samples 8\n")
        with mock.patch.object(self.mod.subprocess, "run", return_value=mock.Mock(stdout=ps)):
            args = self.mod.client_args("a")
        self.assertEqual((args["out_dir"], self.mod.expected(args)), ("/r/my shot", 5))
        with mock.patch.object(self.mod.subprocess, "run", return_value=mock.Mock(stdout="ba --session a render.sequence --out_dir rel\n")):
            self.assertEqual(self.mod.client_args("a"), {})

    def test_quick_stills_and_test_sessions_are_left_out(self) -> None:
        self.session().ping = {"running": {"command": "render.frame", "ms": 2000}, "gpu_queue": None}
        self.session("test-x").jobs = [self.job()]
        self.assertEqual(self.mod.Watcher().poll(self.now), [])

    def test_only_asks_status_questions(self) -> None:
        d = self.session()
        d.jobs = [self.job()]
        self.mod.Watcher().poll(self.now)
        self.assertLessEqual(set(d.asked), {"session.ping", "job.list", "job.status"})


if __name__ == "__main__":
    unittest.main()
