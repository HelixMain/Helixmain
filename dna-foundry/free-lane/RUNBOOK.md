# Staging caller runbook

Internal. This runbook does not restart the live voice service or the API on port 3101. Do those only between jobs, and only when the thread says so.

The staging caller is the page on `127.0.0.1:8030`. The free-lane answers on `127.0.0.1:8022`. Port `8011` is the live voice service and is out of scope.

## What ready means

- `GET /health` returns 200 when the process is up.
- `GET /ready` returns 200 only when the page, the style, the boot script, the WebRTC helper, and the Silero file are all present. Otherwise it returns 503.
- Responses send a content security policy with no inline script, `nosniff`, `no-referrer`, and `DENY`.
- A path over 128 characters, a query over 64 characters, or a `..` segment is refused.
- POST and PUT are refused.
- Each request is logged as one JSON line in `/tmp/staging-caller.jsonl`. The log has method, path, status, and time. It does not store a query string.

## Deploy, root, between jobs

Do not run this while a voice call or an API job is in progress. Do not restart `helix-agent-voice.service` or `helix-api.service` for this page.

```sh
install -d -o openbot -g openbot /opt/helixmain/caller-site/qr
install -o openbot -g openbot -m 0644 \
  /opt/helixmain/repos/OMO/dna-foundry/free-lane/staging/caller-site/qr/free-lane.html \
  /opt/helixmain/repos/OMO/dna-foundry/free-lane/staging/caller-site/qr/free-lane.css \
  /opt/helixmain/repos/OMO/dna-foundry/free-lane/staging/caller-site/qr/free-lane-boot.js \
  /opt/helixmain/repos/OMO/dna-foundry/free-lane/staging/caller-site/qr/free-lane-rtc.js \
  /opt/helixmain/caller-site/qr/
```

The localhost process is not that copy. To replace the process already on 8030:

```sh
if [ -f /tmp/staging-caller-8030.pid ]; then kill "$(cat /tmp/staging-caller-8030.pid)" || true; fi
cd /opt/helixmain/repos/OMO/dna-foundry/free-lane
setsid nohup /opt/helixmain/venv/bin/python -c "import staging_server; staging_server.serve('127.0.0.1', 8030).serve_forever()" > /tmp/staging-caller-8030.log 2>&1 < /dev/null &
echo $! > /tmp/staging-caller-8030.pid
curl -fsS http://127.0.0.1:8030/ready
```

Leave port 8022 and port 8011 running.

## Rollback

```sh
if [ -f /tmp/staging-caller-8030.pid ]; then kill "$(cat /tmp/staging-caller-8030.pid)" || true; fi
rm -f /opt/helixmain/caller-site/qr/free-lane.html \
  /opt/helixmain/caller-site/qr/free-lane.css \
  /opt/helixmain/caller-site/qr/free-lane-boot.js \
  /opt/helixmain/caller-site/qr/free-lane-rtc.js
```

Rollback stops the staging page only. It does not restart the live voice service or the API.

## Watchdog proof

`watchdog.py` is a test double. It starts a child, and if that child exits it starts it one more time. It is not installed as a system service.
