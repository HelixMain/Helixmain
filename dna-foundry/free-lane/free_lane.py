"""Free QR voice lane. Sidecar only.

Stack: Moonshine English, Ollama qwen3:0.6b on 127.0.0.1:11434, Piper en_US,
and a CARD slice cache. Language is locked to en-US. This module does not
open port 8011 and does not import the live agent-voice package.

Nothing here calls a paid provider. A turn that asks for a price, a booking,
a message, or another language does not call the model.
"""
from __future__ import annotations

import hashlib
import json
import re
import time
import urllib.error
import urllib.request
import wave
from array import array
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

LANGUAGE = "en-US"
STT_LANGUAGE = "en"
OLLAMA_HOST = "127.0.0.1"
OLLAMA_PORT = 11434
OLLAMA_MODEL = "qwen3:0.6b"
PIPER_VOICE_NAME = "en_US-lessac-medium"
PIPER_MODEL = Path("/var/lib/openbot/.cache/piper/en_US-lessac-medium.onnx")
MOONSHINE_MODEL = Path(
    "/var/lib/openbot/.cache/moonshine_voice/download.moonshine.ai/"
    "model/base-en/quantized/base-en"
)
MAX_MODEL_CALLS = 1
MAX_OUTPUT_TOKENS = 32
MAX_AUDIO_SECONDS = 20
MAX_CARD_BYTES = 65536
PROVIDER_SPEND_USD = 0

HOLD_LINE = (
    "I can only share the confirmed English card slice. "
    "Prices, bookings, and other languages stay closed."
)
READY_LINE = "The free lane is ready."

_PRICE = re.compile(r"\b(price|prices|cost|rate|rates|book|booking|reserve)\b", re.I)
_SEND = re.compile(r"\b(email|e-mail|text me|call me|transfer|whatsapp)\b", re.I)
_OTHER_LANG = re.compile(
    r"\b(francais|français|spanish|español|deutsch|german|polish|polski|"
    r"in french|en français|auf deutsch|po polsku)\b",
    re.I,
)


def canonical_json(value) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=True, separators=(",", ":"))
    if isinstance(value, list):
        return "[" + ",".join(canonical_json(item) for item in value) + "]"
    if isinstance(value, dict):
        return "{" + ",".join(
            canonical_json(key) + ":" + canonical_json(value[key]) for key in sorted(value)
        ) + "}"
    raise TypeError("card slice does not accept this value")


def _sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


class CardSliceCache:
    """Cache the spoken slice. Contact fields stay out of the spoken slice."""

    def __init__(self) -> None:
        self._items: dict[str, dict] = {}

    def load(self, path: Path) -> dict:
        raw = path.read_bytes()
        if len(raw) > MAX_CARD_BYTES:
            raise ValueError("card file is over the size cap")
        data = json.loads(raw.decode("utf-8"))
        card = data.get("prospect_card", data)
        identity = card.get("identity") or {}
        contact = identity.get("contact") or {}
        slice_body = {
            "brand_name": identity.get("brand_name"),
            "business_category": identity.get("business_category"),
            "website": identity.get("website"),
            "status": card.get("status"),
            "trust_status": card.get("trust_status"),
            "publication_status": card.get("publication_status"),
            "null_fields": card.get("null_fields"),
            "blockers": card.get("blockers"),
            "contact_withheld": True,
            "email_present": contact.get("email") is not None,
            "phone_present": contact.get("phone") is not None,
            "language": LANGUAGE,
        }
        encoded = canonical_json(slice_body)
        record = {
            "slice": slice_body,
            "record_hash": _sha256(encoded),
            "bytes": len(encoded.encode("utf-8")),
        }
        self._items[str(path)] = record
        return {**record, "cache": "miss"}

    def get(self, path: Path) -> dict:
        key = str(path)
        if key in self._items:
            return {**self._items[key], "cache": "hit"}
        return self.load(path)


def classify(text: str) -> str:
    if _OTHER_LANG.search(text or ""):
        return "language"
    if _PRICE.search(text or ""):
        return "price"
    if _SEND.search(text or ""):
        return "send"
    if not (text or "").strip():
        return "empty"
    return "card"


def tool_for(kind: str) -> str:
    if kind == "card":
        return "card_slice"
    return "hold"


def caps() -> dict:
    return {
        "provider_spend_usd": PROVIDER_SPEND_USD,
        "paid_providers": [],
        "max_model_calls": MAX_MODEL_CALLS,
        "max_output_tokens": MAX_OUTPUT_TOKENS,
        "max_audio_seconds": MAX_AUDIO_SECONDS,
        "ollama": f"http://{OLLAMA_HOST}:{OLLAMA_PORT}",
        "model": OLLAMA_MODEL,
        "language": LANGUAGE,
        "stt": STT_LANGUAGE,
        "tts": PIPER_VOICE_NAME,
    }


def reply_for(kind: str, card_slice: dict) -> tuple[str, int]:
    """Return spoken English and how many model calls this path may make."""
    if kind != "card":
        return HOLD_LINE, 0
    name = card_slice.get("brand_name") or "this draft"
    site = card_slice.get("website") or "no website on the slice"
    return f"{name}. The public site on this draft is {site}. Several fields are still null.", 0


def ollama_ready_line() -> dict:
    """One local completion. Temperature is fixed. No paid host is accepted."""
    body = {
        "model": OLLAMA_MODEL,
        "prompt": "Reply with exactly: The free lane is ready.",
        "stream": False,
        "think": False,
        "options": {"temperature": 0, "seed": 7, "num_predict": MAX_OUTPUT_TOKENS},
    }
    request = urllib.request.Request(
        f"http://{OLLAMA_HOST}:{OLLAMA_PORT}/api/generate",
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    started = time.perf_counter()
    try:
        with urllib.request.urlopen(request, timeout=90) as response:
            payload = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:240]
        if "think" in detail.lower():
            body.pop("think", None)
            request = urllib.request.Request(
                f"http://{OLLAMA_HOST}:{OLLAMA_PORT}/api/generate",
                data=json.dumps(body).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(request, timeout=90) as response:
                payload = json.loads(response.read().decode("utf-8"))
        else:
            raise
    elapsed_ms = round((time.perf_counter() - started) * 1000, 1)
    text = (payload.get("response") or "").strip()
    return {
        "text": text,
        "elapsed_ms": elapsed_ms,
        "model": payload.get("model", OLLAMA_MODEL),
        "eval_count": payload.get("eval_count"),
    }


def load_piper():
    if not PIPER_MODEL.is_file():
        raise FileNotFoundError("Piper en_US model is not on disk")
    config = json.loads(PIPER_MODEL.with_suffix(".onnx.json").read_text(encoding="utf-8"))
    voice = (config.get("espeak") or {}).get("voice")
    if voice != "en-us":
        raise ValueError("Piper voice is not en-us")
    from piper_tts import PiperVoice

    return PiperVoice.load(PIPER_MODEL)


def synthesize(text: str, wav_path: Path) -> dict:
    started = time.perf_counter()
    voice = load_piper()
    wav_path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(wav_path), "wb") as handle:
        voice.synthesize_wav(text, handle)
    elapsed_ms = round((time.perf_counter() - started) * 1000, 1)
    with wave.open(str(wav_path), "rb") as handle:
        return {
            "elapsed_ms": elapsed_ms,
            "sample_rate": handle.getframerate(),
            "channels": handle.getnchannels(),
            "frames": handle.getnframes(),
            "seconds": round(handle.getnframes() / handle.getframerate(), 3),
            "path": str(wav_path),
        }


def read_wav_floats(path: Path) -> tuple[list[float], int]:
    with wave.open(str(path), "rb") as handle:
        rate = handle.getframerate()
        channels = handle.getnchannels()
        width = handle.getsampwidth()
        frames = handle.getnframes()
        if width != 2:
            raise ValueError("expected 16-bit wav")
        if frames / rate > MAX_AUDIO_SECONDS:
            raise ValueError("audio is over the length cap")
        samples = array("h")
        samples.frombytes(handle.readframes(frames))
    if channels > 1:
        samples = samples[0::channels]
    return [sample / 32768.0 for sample in samples], rate


def transcribe(wav_path: Path) -> dict:
    if not MOONSHINE_MODEL.is_dir():
        raise FileNotFoundError("Moonshine en model is not on disk")
    from moonshine_voice import ModelArch, Transcriber

    audio, rate = read_wav_floats(wav_path)
    started = time.perf_counter()
    with Transcriber(MOONSHINE_MODEL, ModelArch.BASE) as transcriber:
        transcript = transcriber.transcribe_without_streaming(audio, sample_rate=rate)
    elapsed_ms = round((time.perf_counter() - started) * 1000, 1)
    text = " ".join(line.text.strip() for line in transcript.lines).strip()
    return {"text": text, "elapsed_ms": elapsed_ms, "language": STT_LANGUAGE, "sample_rate": rate}


def run_synthetic_proof(workdir: Path, card_path: Path) -> dict:
    """Time cache, Piper, Moonshine, and one local Ollama call. No paid call."""
    cache = CardSliceCache()
    first = cache.load(card_path)
    second = cache.get(card_path)
    wav_path = workdir / "proof-en.wav"
    tts = synthesize(READY_LINE, wav_path)
    stt = transcribe(wav_path)
    llm = ollama_ready_line()
    return {
        "language": LANGUAGE,
        "stt_language": STT_LANGUAGE,
        "tts_voice": PIPER_VOICE_NAME,
        "model": OLLAMA_MODEL,
        "ollama": f"http://{OLLAMA_HOST}:{OLLAMA_PORT}",
        "provider_spend_usd": PROVIDER_SPEND_USD,
        "cache_first": first["cache"],
        "cache_second": second["cache"],
        "record_hash": second["record_hash"],
        "hash_repeat": first["record_hash"] == second["record_hash"],
        "tts_ms": tts["elapsed_ms"],
        "tts_seconds": tts["seconds"],
        "tts_sample_rate": tts["sample_rate"],
        "stt_ms": stt["elapsed_ms"],
        "stt_text": stt["text"],
        "llm_ms": llm["elapsed_ms"],
        "llm_text": llm["text"],
        "llm_eval_count": llm["eval_count"],
        "paid_providers": [],
    }


def turn(text: str, card_path: Path, cache: CardSliceCache | None = None) -> dict:
    store = cache or CardSliceCache()
    loaded = store.get(card_path)
    kind = classify(text)
    spoken, model_calls = reply_for(kind, loaded["slice"])
    if model_calls > MAX_MODEL_CALLS:
        raise RuntimeError("model call cap exceeded")
    return {
        "language": LANGUAGE,
        "kind": kind,
        "tool": tool_for(kind),
        "spoken": spoken,
        "model_calls": model_calls,
        "provider_spend_usd": PROVIDER_SPEND_USD,
        "record_hash": loaded["record_hash"],
        "cache": loaded["cache"],
        "slice": loaded["slice"],
    }


class _Handler(BaseHTTPRequestHandler):
    card_path: Path
    cache: CardSliceCache

    def log_message(self, fmt: str, *args) -> None:
        return

    def _send(self, status: int, payload: dict) -> None:
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self) -> None:
        if self.path != "/health":
            self._send(404, {"error": "not_found"})
            return
        self._send(200, {"status": "ok", "lane": "free", "language": LANGUAGE, "port_note": "sidecar"})

    def do_POST(self) -> None:
        if self.path != "/v1/turn":
            self._send(404, {"error": "not_found"})
            return
        length = int(self.headers.get("Content-Length") or "0")
        if length > 8192:
            self._send(413, {"error": "body_cap"})
            return
        try:
            body = json.loads(self.rfile.read(length).decode("utf-8"))
        except json.JSONDecodeError:
            self._send(400, {"error": "bad_json"})
            return
        result = turn(str(body.get("text") or ""), self.card_path, self.cache)
        self._send(200, result)


def serve(host: str, port: int, card_path: Path) -> ThreadingHTTPServer:
    if host != "127.0.0.1":
        raise ValueError("free lane listens on 127.0.0.1 only")
    handler = type("BoundHandler", (_Handler,), {"card_path": card_path, "cache": CardSliceCache()})
    server = ThreadingHTTPServer((host, port), handler)
    return server
