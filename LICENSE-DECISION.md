# License decision — HelixMain / OMO

**Status:** decided 2026-12-23 by the repository owner.

HelixMain (the OMO repository) is proprietary. The root `LICENSE` states
all rights reserved by HelixMain and requires prior written permission for
copying, modification, distribution, publication, sublicensing, or production
use.

## Scope and third-party terms

- Original HelixMain/OMO code is proprietary under the root `LICENSE`.
- `vendor/card-protocol` keeps its own MIT license (`vendor/card-protocol/LICENSE`).
- Components derived from or interoperating with upstream OpenBot keep any
  applicable upstream terms (upstream OpenBot carries PolyForm Noncommercial
  1.0.0). The root proprietary notice does not override third-party licenses.
- `dashboard/package.json` marks the package `"license": "UNLICENSED"`.

The owner decision closes the earlier open license-choice flag for this repo.
