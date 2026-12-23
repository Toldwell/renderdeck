from __future__ import annotations

import importlib.machinery
import importlib.util
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path


def load():
    loader = importlib.machinery.SourceFileLoader(
        "renderdeck_relay_test", str(Path(__file__).parents[1] / "watchers" / "renderdeck-relay"))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    loader.exec_module(module)
    return module


class Relay(unittest.TestCase):
    def test_watcher_runs_from_memory_and_its_reports_are_forwarded(self) -> None:
        """`bash -c` stands in for ssh. The other end has an empty home and no Renderdeck."""
        relay, got = load(), []

        class Enough(Exception):
            pass

        def forward(body: dict) -> None:
            got.append(body)
            raise Enough

        with tempfile.TemporaryDirectory() as home:
            entry = {"machine": "Edit Bay 2", "watcher": "baku", "python": sys.executable,
                     "ssh": ["env", f"HOME={home}", f"BAKU_HOME={home}/.baku", "RENDERDECK_TOKEN=", "bash", "-c"]}
            with self.assertRaises(Enough):
                relay.watch(entry, forward)
            # Apple's Python caches bytecode in ~/Library unless it is started with -B.
            self.assertEqual(os.listdir(home), [])
        self.assertEqual(got, [{"machine": "Edit Bay 2", "app": "Baku", "jobs": []}])

    def test_a_silent_connection_behind_a_wrapper_is_dropped(self) -> None:
        relay = load()
        relay.QUIET = 0.5
        with tempfile.TemporaryDirectory() as tmp:
            pid = Path(tmp) / "pid"
            wrapper = f"sleep 60 & echo $! > {pid}; wait; true"      # the sleep is the real ssh
            started = time.time()
            relay.watch({"machine": "x", "watcher": "baku", "ssh": ["bash", "-c", wrapper]}, self.fail)
            self.assertLess(time.time() - started, 10)
            time.sleep(0.2)
            self.assertNotEqual(subprocess.run(["kill", "-0", pid.read_text().strip()], capture_output=True).returncode, 0)

    def test_the_token_is_not_sent(self) -> None:
        self.assertNotIn("token-value", load().bundle("resolve", "Edit Bay 2"))


if __name__ == "__main__":
    unittest.main()
