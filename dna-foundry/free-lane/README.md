# Free-lane QR sidecar

Internal prototype. It does not replace `helix-agent-voice` and it does not listen on port 8011.

| Piece | Setting |
| --- | --- |
| Speech to text | Moonshine `en`, local `base-en` files only |
| Model | Ollama `qwen3:0.6b` at `http://127.0.0.1:11434` |
| Speech | Piper `en_US-lessac-medium`, espeak voice `en-us` |
| Language | `en-US` on every turn |
| Tools | `card_slice` or `hold` |
| Spend | `0`. Paid providers are refused by not being called |

A price, a booking, a send, or another language returns the English hold line and makes zero model calls. The spoken slice keeps nulls and does not include email or phone.

`caller-qr-free-lane.html` is not installed on the live caller site. This seat cannot write `/opt/helixmain/caller-site`. A byte-matched copy is staged at `staging/caller-site/qr/free-lane.html`.

A user systemd service is not available here: the user bus exits, and linger is off. The sidecar runs as this user on `127.0.0.1:8022` instead. Do not enable the unit below while that process is still bound to 8022.

## Root, between jobs

Do not restart `helix-agent-voice` for this lane.

```sh
install -d -o openbot -g openbot /opt/helixmain/caller-site/qr
install -o openbot -g openbot -m 0644 \
  /opt/helixmain/repos/OMO/dna-foundry/free-lane/caller-qr-free-lane.html \
  /opt/helixmain/caller-site/qr/free-lane.html
install -o root -g root -m 0644 \
  /opt/helixmain/repos/OMO/dna-foundry/free-lane/helix-free-lane.service \
  /etc/systemd/system/helix-free-lane.service
systemctl daemon-reload
systemctl enable --now helix-free-lane.service
```

Stop the user process first if it is still listening:

```sh
kill "$(cat /tmp/free-lane-8022.pid)"
```

The unit binds `127.0.0.1:8022` only. Leave `helix-agent-voice.service` running.
