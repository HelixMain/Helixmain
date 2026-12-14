# Layer 3 — SIP/telephone number door (scaffold)

Third, separate door to the same agent core (user direction 2026-12-13,
`business/AGENT-CHECKLIST.md` "Access layers"): SID identity, CARD
`acting_hash`, one minipae memory namespace (`mem/card/<card_id>`), and
the SparkGatekeeper policy gate behind every door.

```
Layer 1  Website QR scan -> WebRTC browser call -> Agent-Voice   (web door)
Layer 2  Mesh network    -> mesh call            -> Agent-Mesh   (mesh door)
Layer 3  Phone number    -> SIP trunk -> FreeSWITCH (this dir)   (phone door)
```

SIP is a third door, not a replacement for Layers 1-2. Signalling,
credentials and session routing stay separate per layer; identity,
memory namespace and policy do not.

## What is scaffold vs proven (honest split)

| Piece | Status |
| --- | --- |
| `sip_endpoint.py` local proof endpoint (UDP SIP, loopback) | **Proven locally** by `infra/test_sip_endpoint.py`: OPTIONS→200, INVITE to mapped DID→200+SDP, ACK dialog, BYE→200, INVITE to unmapped DID→404, non-loopback bind refused. No external service involved. |
| `freeswitch/sofia-internal.xml`, `freeswitch/dialplan-layer3.xml`, `helix-sip-gateway.service` | **Templates; proven on Contabo (2026-12-14)** by a from-source build (no noble apt package; SignalWire binary repo requires auth). Installed v1.10.11 at `/usr/local/freeswitch`, profile bound loopback-only (127.0.0.1:5062; event socket 127.0.0.1:8021), test DID answered `answer+sleep` (200+SDP, ACK, BYE 200), unmapped DID refused. Host-adapted config, not the raw template: `sip-ip` (not just `bind-server-ip`) controls the socket bind. Carrier gateway block stays commented out; no credentials exist in-repo. |
| Real phone number / carrier trunk | **Blocked on user** — see unblock below. Not invented, not purchased, not claimed. |

## Identity mapping

DID → card_id is provisioning data held on the host (protected config),
never committed. The endpoint proof takes `--route DID=card_id` and derives
`mem/card/<card_id>` with the same rule as
`dna-foundry/swarm/session_context.py::memory_namespace_for`.
SIP↔SID identity mapping beyond DID→card goes via Bino (Agent-phone is
support for this layer; its repo is not edited from here).

## Loopback rule

The agent bridge behind the gateway is loopback-only
(`127.0.0.1:${layer3_bridge_port}`, cf. `AGENT_VOICE_HTTP_BRIDGE` from
provision-voice). The gateway must never forward to a public
unauthenticated `/chat`.

## Exact unblock (user, via Bino)

1. Carrier SIP trunk credentials (realm, username, password, outbound
   proxy) delivered into the host's protected env — never into git.
2. Approval to purchase/assign a real telephone number on that trunk.
3. Host decision: where FreeSWITCH runs (same VPS vs separate) and the
   firewall/NAT posture for inbound SIP signalling + RTP.

Until then: local proof only. No number is reachable, no trunk is live.
