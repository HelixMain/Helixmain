"""LiveKit spike stays local. No SDK import and no socket."""
import unittest

from livekit_eval import PASSING, evaluate


class LiveKitEvalTests(unittest.TestCase):
    def test_empty_local_config_passes(self) -> None:
        result = evaluate(PASSING)
        self.assertTrue(result["ok"])
        self.assertEqual(result["reasons"], [])
        self.assertEqual(result["spend_usd"], 0)

    def test_cloud_signup_key_and_join_are_refused(self) -> None:
        result = evaluate({
            "signup": True,
            "spend_usd": 5,
            "cloud_url": "https://example.livekit.cloud",
            "api_key": "not-printed",
            "join": True,
            "language": "fr-FR",
        })
        self.assertFalse(result["ok"])
        self.assertEqual(result["reasons"], ["signup", "spend", "cloud_url", "api_key", "join", "language"])
        self.assertNotIn("not-printed", " ".join(result["reasons"]))


if __name__ == "__main__":
    unittest.main()
