from __future__ import annotations

import re
import unittest
from pathlib import Path

SCRIPT = (Path(__file__).parents[1] / "install/bootstrap.ps1").read_text(encoding="utf-8-sig")


class WindowsInstaller(unittest.TestCase):
    """Can't run PowerShell here; these are the two mistakes that reached a real machine."""

    def test_watchers_run_without_a_console_window(self) -> None:
        self.assertIn("New-ScheduledTaskAction -Execute $pyw", SCRIPT)
        self.assertNotIn("run-", re.sub(r"(?m)^\s*#.*", "", SCRIPT))

    def test_an_update_stops_watchers_started_either_way(self) -> None:
        pattern = re.search(r"\$_\.Name -match '([^']+)'[^\n]*\$watcherPattern", SCRIPT).group(1)
        for name in ("python.exe", "pythonw.exe"):
            self.assertRegex(name, pattern)


if __name__ == "__main__":
    unittest.main()
