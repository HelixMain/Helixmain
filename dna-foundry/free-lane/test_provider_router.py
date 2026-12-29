"""Router falls through to local Ollama. No key is read or returned."""
import json
import unittest

from provider_router import load_config, route


class RouterTests(unittest.TestCase):
    def test_default_config_selects_ollama(self) -> None:
        config = load_config()
        result = route(config)
        self.assertEqual(result["chosen"]["name"], "ollama")
        self.assertEqual(result["chosen"]["model"], "qwen3:0.6b")
        self.assertEqual(result["chosen"]["api_base"], "http://127.0.0.1:11434")
        self.assertEqual([row["name"] for row in result["trace"]], ["kilo", "ovh", "nemotron", "ollama"])
        self.assertEqual(result["spend_usd"], 0)
        self.assertFalse(result["key_material"])
        blob = json.dumps(result)
        self.assertNotIn("hk_", blob)
        self.assertNotIn("api_key", blob)

    def test_down_ollama_selects_nobody(self) -> None:
        result = route(load_config(), {"ollama": "down"})
        self.assertIsNone(result["chosen"])
        self.assertEqual(result["trace"][-1]["reason"], "down")

    def test_a_public_base_is_not_selected(self) -> None:
        config = load_config()
        config["providers"]["kilo"] = {
            "api_base": "https://example.invalid",
            "model": "kilo",
            "requires_key": False,
        }
        result = route(config)
        self.assertEqual(result["chosen"]["name"], "ollama")
        self.assertEqual(result["trace"][0]["reason"], "unconfigured")


if __name__ == "__main__":
    unittest.main()
