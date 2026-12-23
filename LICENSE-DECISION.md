# LICENSE decision — flagged for Bino (owner decision; not chosen here)

Status: **BLOCKED — owner decision required (Bino)**.
No license has been selected or applied to this repository by this change, and
no `LICENSE` file has been written. This file exists so the decision is visible
and cannot be made silently by an agent.

## Why this needs Bino

- The upstream OpenBot repository carries **PolyForm Noncommercial 1.0.0**
  (`/opt/helixmain/repos/openbot/LICENSE`; see
  `docs/openbot-connection-layer.md` and `docs/openbot-architecture-audit.md`).
  That is a noncommercial source-available license, not an OSI license, and it
  constrains commercial use and redistribution of derivative work.
- OMO/HelixMain contains original code plus code derived from or interoperating
  with OpenBot, Card-Protocol, agent-voice, minipae, SparkGatekeeper, and other
  components whose own license terms have not all been recorded in this repo.
- Choosing a license is a commercial/legal decision with effects on customers,
  contributors, redistribution, and hosted-service terms. An automated change
  must not pick one.

## Options to decide (not a recommendation)

1. **Proprietary / all rights reserved** — matches a closed hosted commercial
   product; requires explicit commercial terms.
2. **PolyForm Noncommercial 1.0.0** — consistent with upstream OpenBot, but
   forbids commercial use without a separate commercial agreement.
3. **An OSI license (e.g. Apache-2.0 or MIT)** — only if every incorporated
   component is compatible; likely incompatible with PolyForm Noncommercial
   upstream code unless separated/dual-licensed by the rights holder.
4. **Dual license / component carve-outs** — e.g. OMO-owned code under one
   license, upstream-derived files under PolyForm Noncommercial with NOTICE.

## What Bino needs to do

1. Confirm ownership and the license of each incorporated upstream component.
2. Choose one option (or a carve-out plan) and record the decision here.
3. Add the actual `LICENSE`/`NOTICE` files and SPDX identifiers to package
   manifests, then remove the BLOCKED flag.

Until then: no commercial license is granted by this repository, and nothing
in this change should be read as selecting a license.
