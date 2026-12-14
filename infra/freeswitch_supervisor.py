#!/usr/bin/env python3
"""FreeSWITCH supervisor for OMO (§7C): tell agent-phone's router when the PBX restarted.

The production door is FreeSWITCH behind the carrier trunk, event socket
loopback-only (127.0.0.1:8021, see infra/sip/README.md). This supervisor owns
that liveness signal from inside the process that holds the router (the door
process), because `router.pbx_restarted()` closes sessions in that process's
memory — calling it from another process would close nothing.

Wire-up (in the router-owning process)::

    from freeswitch_supervisor import FreeSwitchSupervisor
    supervisor = FreeSwitchSupervisor(router)          # agent-phone InboundRouter
    supervisor.run(poll_interval=5)                     # blocks; or poll_once() per tick

A down -> up transition is a restart: live calls are closed via
`voice_pipeline.pbx_restarted(router)` exactly once per restart (the
watcher is idempotent — steady state never re-fires).

CLI probe (no router): `freeswitch_supervisor.py --probe` exits 0 when the
loopback event socket answers, 1 otherwise. It never prints the ESL password:
`FREESWITCH_ESL_PASSWORD` comes from the host environment only.
"""
from __future__ import annotations

import argparse, os, socket, sys, time
from dataclasses import dataclass, field

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from voice_pipeline import PbxRestartWatcher, pbx_restarted  # noqa: E402

LOOPBACK_HOSTS = {"127.0.0.1", "::1", "localhost"}


def esl_probe(host: str = "127.0.0.1", port: int = 8021, password: str | None = None, timeout: float = 2.0) -> bool:
    """True when the loopback FreeSWITCH event socket answers an auth probe.

    Fail closed: a non-loopback host is refused by name (the event socket is
    a control plane; it is never reachable remotely by design here).
    """
    if host not in LOOPBACK_HOSTS:
        raise ValueError(f"freeswitch event socket host {host!r} refused: loopback only")
    pw = os.environ.get("FREESWITCH_ESL_PASSWORD", "") if password is None else password
    try:
        with socket.create_connection((host, port), timeout=timeout) as sock:
            sock.settimeout(timeout)
            banner = sock.recv(4096).decode("utf-8", "ignore")
            if not banner:
                return False
            if "auth/request" in banner:
                if not pw:
                    return False
                sock.sendall(f"auth {pw}\n".encode())
                reply = sock.recv(4096).decode("utf-8", "ignore")
                return "+OK" in reply
            return True
    except OSError:
        return False


@dataclass
class FreeSwitchSupervisor:
    """Poll loop around PbxRestartWatcher for one router instance."""

    router: object
    host: str = "127.0.0.1"
    port: int = 8021
    poll_interval: float = 5.0
    reason: str = "pbx_restart"
    watcher: PbxRestartWatcher = field(init=False)

    def __post_init__(self) -> None:
        if self.host not in LOOPBACK_HOSTS:
            raise ValueError(f"freeswitch event socket host {self.host!r} refused: loopback only")
        self.watcher = PbxRestartWatcher(self.router, self._alive, reason=self.reason)

    def _alive(self) -> bool:
        return esl_probe(self.host, self.port)

    def poll_once(self) -> int:
        """One supervised tick. Returns sessions closed by a restart, else 0."""
        return self.watcher.poll()

    def run(self, max_cycles: int | None = None) -> int:
        """Poll forever (or `max_cycles` times). Returns total sessions closed."""
        cycles = 0
        closed_total = 0
        while max_cycles is None or cycles < max_cycles:
            closed_total += self.poll_once()
            cycles += 1
            if max_cycles is None or cycles < max_cycles:
                time.sleep(self.poll_interval)
        return closed_total


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--probe", action="store_true", help="check the loopback event socket and exit")
    ap.add_argument("--host", default="127.0.0.1"); ap.add_argument("--port", type=int, default=8021)
    a = ap.parse_args(argv)
    if a.probe:
        try:
            up = esl_probe(a.host, a.port)
        except ValueError as exc:
            print(f"error: {exc}", file=sys.stderr); return 2
        print(f"freeswitch event socket {a.host}:{a.port}: {'up' if up else 'down'}")
        return 0 if up else 1
    ap.print_help(); return 2


__all__ = ["FreeSwitchSupervisor", "esl_probe", "pbx_restarted"]

if __name__ == "__main__":
    raise SystemExit(main())
