"""Spike: Silero VAD on a local ONNX file, plus a small noise gate.

This does not download a model and does not call a paid service. If the ONNX
file is missing, Silero is reported as blocked and the gate still runs.
"""
from __future__ import annotations

import math
from pathlib import Path

import numpy as np

MODEL = Path(__file__).with_name("models") / "silero_vad.onnx"
CHUNK = 512
RATE = 16000


def frame_rms(samples: list[float]) -> float:
    if not samples:
        return 0.0
    total = sum(sample * sample for sample in samples)
    return math.sqrt(total / len(samples))


def noise_gate(samples: list[float], threshold: float = 0.02, frame: int = 160) -> list[float]:
    """Drop quiet frames. This is a spike gate, not a trained denoiser."""
    if threshold < 0:
        raise ValueError("threshold must be >= 0")
    out: list[float] = []
    for start in range(0, len(samples), frame):
        piece = samples[start:start + frame]
        if frame_rms(piece) < threshold:
            out.extend([0.0] * len(piece))
        else:
            out.extend(piece)
    return out


def _session():
    if not MODEL.is_file():
        raise FileNotFoundError("silero_vad.onnx is not on disk")
    import onnxruntime as ort

    return ort.InferenceSession(str(MODEL), providers=["CPUExecutionProvider"])


def silero_probability(samples: list[float]) -> dict:
    """One 512-sample window at 16 kHz. Returns the model probability."""
    if len(samples) != CHUNK:
        raise ValueError("silero spike expects 512 samples")
    session = _session()
    audio = np.array(samples, dtype=np.float32)[np.newaxis, :]
    state = np.zeros((2, 1, 128), dtype=np.float32)
    rate = np.array(RATE, dtype=np.int64)
    output, _state = session.run(None, {"input": audio, "state": state, "sr": rate})
    value = float(output[0][0])
    return {"engine": "silero_vad.onnx", "probability": value, "sample_rate": RATE, "samples": CHUNK}


def spike_report(silence: list[float], tone: list[float], noisy: list[float]) -> dict:
    gated = noise_gate(noisy)
    before = frame_rms(noisy)
    after = frame_rms(gated)
    report = {
        "noise_gate": {
            "engine": "spike-rms-gate",
            "rms_before": round(before, 6),
            "rms_after": round(after, 6),
            "quiet_frames_removed": after < before,
        },
        "silero": None,
        "silero_blocker": None,
    }
    try:
        quiet = silero_probability(silence)
        speech = silero_probability(tone)
        report["silero"] = {
            "silence": quiet["probability"],
            "tone": speech["probability"],
            "tone_above_silence": speech["probability"] > quiet["probability"],
        }
    except FileNotFoundError as exc:
        report["silero_blocker"] = str(exc)
    return report
