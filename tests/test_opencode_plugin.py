"""The OpenCode Desktop plugin's own tests, run with the rest when Node is here."""
import shutil
import subprocess
import unittest
from pathlib import Path

PLUGIN = Path(__file__).parents[1] / "opencode-plugin"


class OpenCodePluginTest(unittest.TestCase):
    def test_jobs_js_is_the_servers_copy(self) -> None:
        self.assertEqual((PLUGIN / "jobs.js").read_bytes(), (PLUGIN.parent / "server/jobs.js").read_bytes())

    @unittest.skipUnless(shutil.which("node"), "needs node")
    def test_plugin(self) -> None:
        r = subprocess.run(["node", "--test", str(PLUGIN / "test/plugin.test.mjs")], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stdout)


if __name__ == "__main__":
    unittest.main()
