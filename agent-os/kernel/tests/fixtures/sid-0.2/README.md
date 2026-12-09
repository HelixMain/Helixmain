Vendored copy of `conformance/v0.2/` from github.com/cryptonomicsed-byte/sid
(the vectors, the trust anchors and the PUBLIC TEST KEYS). The kernel's
identity verifier must agree with every vector. To refresh:

    cp ../../../../sid/conformance/v0.2/{vectors,trust,test-keys}.json .

`SOURCE_SHA256` is checked by a test so a stale or edited copy is noticed.

## Source

- sid branch: `feat/sid-v2-unified` (sid draft PR #3, "SID V2: one unified
  sid/0.2"), commit `d2948f13de1ce512618d72988ef0d1596d82a3c2`.
- Regenerated there with `python3 conformance/v0.2/generate.py`; the output was
  byte-identical to the committed files, and `python3 conformance/run_vectors_02.py`
  passed 71/71.
- 71 vectors (56 `sid`, 15 `runtime`).

The previous copy came from sid branch `claude/new-session-h812mc` (sid PR #1).
The unified sid/0.2 renames the proven public keys from `bindings` to `keys`,
gives `bindings` its main-branch meaning (hashed contact/payment references),
replaces the `provenance.migrated_from` migration with an upgrade that is the
next version in the same chain (`chain: verified|unchecked`), and reports
`anchored`.

Caveat: sid PR #3 is **not merged**. These vectors track an unmerged branch and
must be refreshed if it changes.
