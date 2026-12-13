#!/usr/bin/env python3
"""Layer 3 local SIP endpoint proof — no carrier, no trunk, loopback only.

A minimal RFC 3261 endpoint (stdlib UDP sockets) proving the third door
terminates locally: OPTIONS -> 200, INVITE to a mapped DID -> 100 + 200 OK
with an SDP answer, ACK completes the dialog, BYE -> 200. Unmapped DIDs
get 404. This is NOT a B2BUA/media engine and must not be presented as
one: real call audio is FreeSWITCH's job (see freeswitch/ templates);
this endpoint proves addressing/routing locally where FreeSWITCH is not
installed.

Routing identity comes from the same core as every other door: a DID maps
to a card_id, and the memory namespace is mem/card/<card_id> — identical
to dna-foundry/swarm/session_context.memory_namespace_for. SIP identity
mapping beyond DID->card_id (Agent-phone support) is routed via Bino.

Binds 127.0.0.1 by default. Never bind a public interface with this proof
endpoint: the production door is FreeSWITCH behind the carrier trunk.
"""
from __future__ import annotations
import argparse, re, socket, sys, threading

SERVER = "HelixLayer3Proof/0.1"

def namespace_for(card_id: str) -> str:
    if not card_id or "/" in card_id or card_id.startswith("."):
        raise ValueError(f"invalid card_id: {card_id!r}")
    return f"mem/card/{card_id}"

def _header(msg: str, name: str) -> str:
    m = re.search(rf"^{re.escape(name)}:\s*(.+)$", msg, re.M | re.I)
    return m.group(1).strip() if m else ""

def _did_of(request_uri: str, to: str) -> str:
    m = re.search(r"sip:([^@;>]+)@", request_uri) or re.search(r"sip:([^@;>]+)@", to)
    return m.group(1) if m else ""

def _sdp_answer(call_id: str) -> str:
    return (
        "v=0\r\n"
        f"o=- {abs(hash(call_id)) % 10**10} 1 IN IP4 127.0.0.1\r\n"
        "s=Layer3Proof\r\nc=IN IP4 127.0.0.1\r\nt=0 0\r\n"
        "m=audio 0 RTP/AVP 0\r\n"
    )

def handle(data: bytes, addr, routes: dict[str, str], log) -> bytes | None:
    text = data.decode("utf-8", "ignore")
    first = text.splitlines()[0] if text.splitlines() else ""
    m = re.match(r"(\w+)\s+(\S+)\s+SIP/2\.0", first)
    if not m:
        return None
    method, uri = m.group(1), m.group(2)
    via = _header(text, "Via"); to = _header(text, "To"); frm = _header(text, "From")
    cid = _header(text, "Call-ID"); cseq = _header(text, "CSeq")
    did = _did_of(uri, to)
    card_id = routes.get(did)
    def resp(code, reason, body=""):
        lines = [f"SIP/2.0 {code} {reason}", f"Via: {via}", f"To: {to}",
                 f"From: {frm}", f"Call-ID: {cid}", f"CSeq: {cseq}",
                 f"Server: {SERVER}", "Content-Length: " + str(len(body.encode()))]
        return ("\r\n".join(lines) + "\r\n\r\n" + body).encode()
    log(f"{method} did={did or '-'} card={card_id or '-'} "
        f"ns={namespace_for(card_id) if card_id else '-'} from={addr}")
    if method == "OPTIONS":
        return resp(200, "OK")
    if method == "INVITE":
        if card_id is None:
            return resp(404, "Not Found")
        return resp(200, "OK", _sdp_answer(cid))
    if method == "ACK":
        return None  # dialog confirmed; no response per RFC
    if method == "BYE":
        return resp(200, "OK")
    if method == "CANCEL":
        return resp(200, "OK")
    return resp(501, "Not Implemented")

def serve(host: str, port: int, routes: dict[str, str], log=print) -> socket.socket:
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.bind((host, port))
    def loop():
        while True:
            try:
                data, addr = sock.recvfrom(65535)
            except OSError:
                return
            out = handle(data, addr, routes, log)
            if out:
                sock.sendto(out, addr)
    threading.Thread(target=loop, daemon=True).start()
    return sock

def main(argv=None):
    ap = argparse.ArgumentParser(description="Layer 3 local SIP endpoint proof (loopback only)")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=5060)
    ap.add_argument("--route", action="append", default=[],
                    help="DID=card_id (repeatable), e.g. --route 1001=dna_c1640d90")
    args = ap.parse_args(argv)
    if args.host not in ("127.0.0.1", "localhost", "::1"):
        print("refusing non-loopback bind for the proof endpoint", file=sys.stderr)
        return 2
    routes = {}
    for r in args.route:
        did, _, cid = r.partition("=")
        routes[did] = cid
    sock = serve(args.host, args.port, routes)
    print(f"layer3-proof listening udp {args.host}:{sock.getsockname()[1]} routes={routes}")
    try:
        threading.Event().wait()
    except KeyboardInterrupt:
        pass
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
