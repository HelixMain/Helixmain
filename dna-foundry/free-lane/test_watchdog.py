"""The watchdog starts a child again after the first exit."""
import sys
import tempfile
import unittest
from pathlib import Path

from watchdog import watch_once

CHILD = (
    "import pathlib,sys,time\n"
    "path=pathlib.Path(sys.argv[1])\n"
    "count=int(path.read_text()) if path.exists() else 0\n"
    "path.write_text(str(count+1))\n"
    "if count==0: raise SystemExit(1)\n"
    "time.sleep(30)\n"
)


class WatchdogTests(unittest.TestCase):
    def test_one_restart_then_stop(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            marker = Path(tmp) / "runs"
            log_path = Path(tmp) / "watch.jsonl"
            result = watch_once(
                [sys.executable, "-c", CHILD, str(marker)],
                marker=marker,
                log_path=log_path,
            )
        self.assertEqual(result["starts"], 2)
        self.assertEqual(result["first_code"], 1)
        self.assertTrue(result["second_alive"])
        self.assertEqual(result["pids"][0] != result["pids"][1], True)


if __name__ == "__main__":
    unittest.main()
