"""Restart a local command when it exits. Proof only. Not a live service.

The child must stay on 127.0.0.1. This module does not touch port 8011 or 3101.
"""
from __future__ import annotations

import json
import subprocess
import time
from pathlib import Path


def watch_once(command: list[str], *, marker: Path, log_path: Path, pause_s: float = 0.05) -> dict:
    """Run the command. If it exits, run it once more. Stop the second child."""
    starts = []
    child = _start(command)
    starts.append(child.pid)
    code = child.wait(timeout=5)
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with log_path.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps({"event": "exit", "code": code, "pid": starts[0]}) + "\n")
    time.sleep(pause_s)
    child = _start(command)
    starts.append(child.pid)
    deadline = time.time() + 5
    while time.time() < deadline and not marker.is_file():
        if child.poll() is not None:
            break
        time.sleep(pause_s)
    alive = child.poll() is None and marker.is_file()
    if child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=2)
        except subprocess.TimeoutExpired:
            child.kill()
    return {"starts": len(starts), "pids": starts, "first_code": code, "second_alive": alive}


def _start(command: list[str]) -> subprocess.Popen:
    return subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
