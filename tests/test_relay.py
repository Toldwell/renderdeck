from __future__ import annotations

import importlib.machinery
import importlib.util
import os
import sys
import tempfile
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

    def test_the_token_is_not_sent(self) -> None:
        self.assertNotIn("token-value", load().bundle("resolve", "Edit Bay 2"))


if __name__ == "__main__":
    unittest.main()
