Vendored copy of `conformance/qr/vectors.json` from
github.com/cryptonomicsed-byte/sid (helix-qr/1). The Go resolver-side verifier
in `../qr.go` must agree with every vector it can judge. To refresh:

    cp ../../../../../sid/conformance/qr/vectors.json .

`SOURCE_SHA256` is checked by a test so a stale or edited copy is noticed.

## Source

- sid branch: `feat/sid-v2-unified` (sid draft PR #3, "SID V2: one unified
  sid/0.2"), commit `d2948f13de1ce512618d72988ef0d1596d82a3c2`.
- Regenerated there with `python3 conformance/qr/generate.py`; the output was
  byte-identical to the committed file, and `python3 conformance/run_vectors_qr.py`
  passed 116/116 (reference 63, resolution-envelope 24, resolution 29).

The previous copy came from sid branch `claude/new-session-h812mc` (sid PR #1).
The unified spec changes the QR card link to exactly `{id, hash, format}`:
`id` must start with `dna_`, and `format` is `business-card/0.1` or
`business-card/0.2`. Typed endpoints name a certificate `keys` entry with `key`
(was `binding`).

Caveat: sid PR #3 is **not merged**. These vectors track an unmerged branch and
must be refreshed if it changes.
