# Layer 3 local SIP endpoint proof tests: no carrier, no trunk, loopback UDP.
from __future__ import annotations
import importlib.util, socket, unittest
from pathlib import Path

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location("sip_endpoint", HERE / "sip" / "sip_endpoint.py")
ep = importlib.util.module_from_spec(spec); spec.loader.exec_module(ep)

CID = "t1@127.0.0.1"
def request(method, uri, cseq):
    return (f"{method} {uri} SIP/2.0\r\nVia: SIP/2.0/UDP 127.0.0.1:9;branch=z9hG4bK1\r\n"
            f"To: <sip:1001@127.0.0.1>\r\nFrom: <sip:2002@127.0.0.1>;tag=9\r\n"
            f"Call-ID: {CID}\r\nCSeq: {cseq} {method}\r\nContent-Length: 0\r\n\r\n").encode()

class SipEndpointProofTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.logs = []
        cls.sock = ep.serve("127.0.0.1", 0, {"1001": "dna_c1640d90"}, log=cls.logs.append)
        cls.port = cls.sock.getsockname()[1]
        cls.cli = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); cls.cli.settimeout(3)

    @classmethod
    def tearDownClass(cls):
        cls.sock.close(); cls.cli.close()

    def rpc(self, data):
        self.cli.sendto(data, ("127.0.0.1", self.port))
        return self.cli.recvfrom(65535)[0].decode()

    def test_options_200(self):
        out = self.rpc(request("OPTIONS", "sip:127.0.0.1", 1))
        self.assertTrue(out.startswith("SIP/2.0 200 OK"), out)

    def test_invite_mapped_did_200_with_sdp(self):
        out = self.rpc(request("INVITE", "sip:1001@127.0.0.1", 2))
        self.assertTrue(out.startswith("SIP/2.0 200 OK"), out)
        self.assertIn("m=audio", out)
        self.assertIn("mem/card/dna_c1640d90", "\n".join(self.logs))

    def test_invite_unmapped_did_404(self):
        out = self.rpc(request("INVITE", "sip:9999@127.0.0.1", 3))
        self.assertTrue(out.startswith("SIP/2.0 404"), out)

    def test_ack_then_bye(self):
        self.rpc(request("INVITE", "sip:1001@127.0.0.1", 4))
        self.assertIsNone(ep.handle(request("ACK", "sip:1001@127.0.0.1", 4),
                                    ("127.0.0.1", 9), {"1001": "dna_c1640d90"}, lambda _: None))
        out = self.rpc(request("BYE", "sip:1001@127.0.0.1", 5))
        self.assertTrue(out.startswith("SIP/2.0 200 OK"), out)

    def test_namespace_parity_and_validation(self):
        self.assertEqual(ep.namespace_for("dna_c1640d90"), "mem/card/dna_c1640d90")
        with self.assertRaises(ValueError):
            ep.namespace_for("a/b")

    def test_nonloopback_bind_refused(self):
        self.assertEqual(ep.main(["--host", "0.0.0.0"]), 2)

if __name__ == "__main__":
    unittest.main()
