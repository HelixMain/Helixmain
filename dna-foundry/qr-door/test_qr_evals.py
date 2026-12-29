"""The signed QR eval set must fail closed, except one fresh token."""
import unittest

from qr_evals import run_evals


class QrEvalTests(unittest.TestCase):
    def test_every_case_matches_its_expected_reason(self) -> None:
        rows = run_evals()
        failed = [row for row in rows if not row["passed"]]
        self.assertEqual(failed, [])
        groups = {row["group"] for row in rows}
        self.assertEqual(groups, {"replay", "tamper", "expiry", "fuzz"})
        self.assertEqual(sum(1 for row in rows if row["reason"] == "ok"), 5)
        self.assertGreaterEqual(sum(1 for row in rows if row["group"] == "fuzz"), 26)
        self.assertGreaterEqual(sum(1 for row in rows if row["group"] == "expiry"), 4)
        self.assertTrue(any(row["name"] == "revoked" and row["passed"] for row in rows))


if __name__ == "__main__":
    unittest.main()
