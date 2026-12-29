"""Silero window plus the noise gate. No network."""
import math
import unittest

from vad_spike import CHUNK, MODEL, noise_gate, spike_report


def _tone() -> list[float]:
    return [0.4 * math.sin(2 * math.pi * 440 * i / 16000) for i in range(CHUNK)]


class VadSpikeTests(unittest.TestCase):
    def test_gate_drops_quiet_samples(self) -> None:
        quiet = [0.001] * 160 + [0.2] * 160
        gated = noise_gate(quiet, threshold=0.02, frame=160)
        self.assertEqual(gated[:160], [0.0] * 160)
        self.assertEqual(gated[160:], [0.2] * 160)

    def test_silero_window_if_model_is_present(self) -> None:
        silence = [0.0] * CHUNK
        tone = _tone()
        noisy = [0.001] * 160 + tone[:160]
        report = spike_report(silence, tone, noisy)
        self.assertTrue(report["noise_gate"]["quiet_frames_removed"])
        if not MODEL.is_file():
            self.assertIsNotNone(report["silero_blocker"])
            return
        silero = report["silero"]
        self.assertIsNotNone(silero)
        self.assertGreaterEqual(silero["silence"], 0.0)
        self.assertLessEqual(silero["tone"], 1.0)
        self.assertTrue(silero["tone_above_silence"])


if __name__ == "__main__":
    unittest.main()
