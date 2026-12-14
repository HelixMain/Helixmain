# OpenBot architecture audit: upstream surface vs Eco-specific

Scope: the fork actually deployed on Contabo — `/opt/helixmain/repos/openbot`
at `865fa236851d5b01ac1e6a845925e9cc6edca8c9` (0.81.3) — against its
upstreams, plus every Eco-specific addition around it. Measured 2026-12-14
(`git` in the clone + GitHub compare API). Companion: `openbot-eco-acp.md`
(ACP mechanism, file/line evidence) and `docs/install-and-recovery.md` (ports table).

## 1. The fork boundary, measured

| Question | Evidence |
| --- | --- |
| What is HelixMain/openbot forked from? | GitHub: `fork: true`, parent `cryptonomicsed-byte/openbot`, source `nightly-labs/openbot` |
| Does the Eco fork change any upstream code? | **No.** Compare `cryptonomicsed-byte/openbot:main...HelixMain/openbot:main` → `identical`, ahead_by 0, behind_by 0, 0 files. HEAD `865fa2368` is an ordinary upstream commit ("docs: explain the OpenBot referral program (#21469)") |
| How far is the parent from nightly-labs? | Diverged: 5,966 ahead / 7,242 behind (parent's own fork lineage — cryptonomicsed-byte's history, not an Eco merge debt) |
| Clone completeness | Full history (not shallow), 6,299 commits; top authors are the upstream team (Aleksander Dygoń, NB, Norbert Bodziony…) |
| Eco-named code in the tree | None. `git ls-files \| grep -i helix/eco` finds nothing Eco; `company` hits are upstream's company-sign-in feature (`apps/auth-api/.../company-sign-in`) |

**Fork diff boundary: empty.** There is no Eco patch set inside the fork to
maintain, rebase, or lose in an upgrade. Everything Eco lives outside the
fork's code (next two sections).

## 2. Upstream OpenBot surface (inherited, unmodified)

| Surface | Where | Relevance to Eco |
| --- | --- | --- |
| Electron shell + preload | `src/main/`, `src/preload/` | Host process; owns `userData`, incl. `custom-agents.json` store (`src/main/custom-agent-store.ts`) |
| Agent runtime (backend) | `src/backend/` (`agent-service`, `provider-runtime`, …) | Runs agents/providers; includes the ACP client stack (`acp-client.ts`, `acp-agent-check.ts`, `acp-flavor-*`) — upstream feature, not Eco code |
| ACP custom-agent registration | IPC `packages/contracts/src/ipc-custom-agents.ts`; store schema above | The seam Eco uses (§3): register external agents (Cline, VTCode, Kiro, helix-agent) without forking |
| Shared contracts/UI/i18n | `packages/contracts`, `packages/ui`, `packages/i18n`, `packages/team-client`, `packages/logging`, `packages/telemetry` | Protocol shapes Eco's docs cite; team-client is the host API surface |
| Satellite apps | `apps/mobile`, `apps/telegram-app`, `apps/discord-app`, `apps/slack-app`, `apps/browser-extension`, `apps/auth-api`, `apps/site-router`, `apps/status` | Not deployed on Contabo; present in tree only |
| Build/release tooling | bun (`bun.lock`), `electron-builder.yml`, `package.json` scripts (`dist:linux` → AppImage) | How the pinned build on Contabo was produced (Node 24 + bun in `/opt/helixmain/tools`) |
| Licence | `LICENSE` — PolyForm Noncommercial 1.0.0 | Tracked commercial gate only; never a build blocker (Bino decision logged in `AGENT-CHECKLIST.md`) |

## 3. Eco-specific additions (all outside fork code)

| Addition | Where | Type |
| --- | --- | --- |
| Provider registry seed (free+premium), schema usage, onboarding/provisioning scripts | this repo (`agent-os/contracts/provider-registry.eco-seed.json`, `infra/provider_registry.py`, docs incl. this file) | Config + docs in OMO |
| ACP agent registrations (cline, vtcode, kiro, helix) | `/var/lib/openbot/.config/OpenBot/custom-agents.json` on Contabo (0600, env **names** only, `secret: null`) | Host config, written via upstream store schema |
| VTCode ACP enable flag | `/var/lib/openbot/.vtcode/vtcode.toml` (`[acp] enabled = true`) | Host config |
| helix-agent ACP wrapper + venv | `/opt/helixmain/tools/bin/helix-agent-acp`, `/opt/helixmain/tools/acpvenv` | Host plumbing (adapter itself lives in the helix-agent repo) |
| ACP probe tool | `/opt/helixmain/tools/acp_probe.py` | Host test tooling |
| Pinned-fork service | `openbot.service` (own user `openbot`, own data dir `/var/lib/openbot`, installed tree `/opt/OpenBot`); `openbot-update.timer` stopped+disabled so hourly upstream updates cannot replace the pinned build | Host ops |
| Build toolchain | `/opt/helixmain/tools/node24`, `/opt/helixmain/tools/bun` | Host ops |

```mermaid
flowchart LR
  NL[nightly-labs/openbot] -->|parent fork lineage| CP[cryptonomicsed-byte/openbot]
  CP -->|identical: 0 ahead / 0 behind| HM[HelixMain/openbot 865fa2368]
  HM -->|built AppImage, pinned| CB[Contabo openbot.service]
  ECO[Eco additions: OMO registry/docs + Contabo host config] -->|custom-agents.json, registry seed| CB
```

## 4. What tracking upstream would cost

- **From the parent (`cryptonomicsed-byte/openbot`): a fast-forward.** Zero
  Eco commits exist to rebase, so there are no merge conflicts from Eco code.
  Real cost is operational, measured on this host's own build record:
  `bun install --frozen-lockfile` (1,592 pkgs) + `bun run dist:linux`
  (AppImage ≈249M) with Node 24/bun from `/opt/helixmain/tools`, install via
  the AppImage's `openbot-server-setup`, restart `openbot.service`, then
  re-run the ACP probe matrix in `openbot-eco-acp.md` §8 (custom-agents
  store loads, VTCode session/new, Cline/Kiro auth-required behaviour,
  helix-agent fail-closed). Config risk is low today: registered agents carry
  `secret: null` and env names only, so nothing needs the `safeStorage`
  cipher to survive.
- **Guardrail that must travel with any upgrade:** keep
  `openbot-update.timer` disabled (or pin equivalently), or hourly upstream
  updates silently replace the tested build.
- **From nightly-labs directly: that is the parent's decision, not Eco's.**
  Adopting it means taking over the parent's 5,966-ahead/7,242-behind
  divergence as a deliberate fork-point change — a Bino/user decision with a
  full re-audit, not a routine sync this doc can bless.

## 5. Honest limits

- Divergence numbers are GitHub compare API results at audit time; the clone
  itself has only the `origin` (HelixMain) remote configured.
- "Identical to parent" was verified at branch-tip level (0/0, 0 files), not
  by re-hashing every tree object locally.
- Satellite apps (`apps/*`) were inventoried by directory, not functionally
  audited; none are deployed on Contabo.
