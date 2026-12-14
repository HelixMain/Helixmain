# First-company onboarding — one-command sequence (ready to run)

> **Host note (2026-12-14):** the first real company now exists on Contabo as
> `helix-admin` under **`/opt/helixmain/companies/`**, not `/etc/helix/companies`.
> The scripts default to `/etc/helix/companies`, so every run against the live
> host must export `HELIX_COMPANIES=/opt/helixmain/companies` (and
> `HELIX_STATE_ROOT` alongside it). Never rotate or overwrite
> `helix-admin`'s `seckey`, `api-keys.json` or `account.json`.
> Its passkeys are bound to `dashboard.iadooh.duckdns.org` (helix-api drop-in
> `HELIX_RP_ID`/`HELIX_RP_ORIGIN`); moving the dashboard host means
> re-enrollment.

Status: **ready, not yet run for a real company.** Everything below is
exercised already (provider registry, provisioning, loopback bridge) with a
throwaway company on Contabo; it has never been run for a real one.

**Only blocker: the user naming the company and giving its facts + the LLM
key source.** No company exists until the user names one. Do not invent one,
and never put a raw key in this repo (registry takes `credential_ref` only).

Host assumed below: Contabo VPS `vmi3841448` via `ssh contabo-vps` (root),
OMO checkout at `/opt/helixmain/repos/OMO`. The services this sequence
starts are loopback-only (see the authoritative port table in
`docs/install-and-recovery.md`); nothing is exposed publicly by this sequence.

## 0. Inputs needed from the user (via Bino)

Company facts for `create`: `--name`, `--type`
(`restaurant|service|retail`), `--location`, `--phone`, `--hours`,
`--pitch`, plus optional `--offerings`, `--policies`, `--review-url`,
`--socials`, `--specials`, `--sla`, `--policy-donts`. And the LLM key source:
which provider, and where its key lives on the host (env var name or secrets
file path) — the *reference*, not the key itself in chat or git.

## 1. One-time host path fixes in `helix-onboard.sh`

The script still carries the old host's hardcoded paths (no env override for
these three lines). Point them at Contabo once:

```bash
cd /opt/helixmain/repos/OMO
sed -i 's|^VPS="hostinger"|VPS="localhost"|' helix-onboard.sh
sed -i 's|^COMPILER=.*|COMPILER="/opt/helixmain/repos/OMO/dna-foundry/compiler"|' helix-onboard.sh
# HELIX_DIR="/etc/helix/companies" is already right; create it:
mkdir -p /etc/helix/companies
```

(`provision-voice.py` and `provider_registry.py` already honour `HELIX_*`
env overrides — commit `2efd2ef` — so no edits needed there.)

## 2. Create the company (writes CARD.md + identity + env + unit)

```bash
cd /opt/helixmain/repos/OMO
./helix-onboard.sh create --id <slug> --name "<name>" --type <restaurant|service|retail> \
  --location "<location>" --phone "<phone>" --hours "<hours>" --pitch "<pitch>"
```

Slug rules: lowercase alphanumeric/hyphens (`^[a-z0-9-]+$`). The bridge
decision defaults to loopback: add `--bridge off` only if the HTTP bridge
must be off for this company (`HELIX_VOICE_BRIDGE=off` also works).

What this writes under `/etc/helix/companies/<slug>/`: `CARD.md` (canonical,
compiled), `card.json`, `identity` (sk/pk/npub), `env` (chmod 0600, per-company
minipae vars), and the systemd unit. It also mints the company's Ed25519
identity key once, at `/etc/helix/identity/<slug>.ed25519.key` (PKCS8 PEM, 0600,
directory 0750) with a public sidecar `<slug>.ed25519.pub` (raw 64 hex, 0644),
and references both from `env` as `HELIX_IDENTITY_KEY` and
`HELIX_IDENTITY_PUBKEY_FILE` — path only, never the material. That is the key
that signs binding records and invite tokens; it is not `HELIX_BUNDLE_KEY`. A
second run reuses it, and a key that is not 0600 stops provisioning instead of
being used. `card_id` comes from `CARD.md` — the
memory namespace is `mem/card/<card_id>`, never `mem/card/<slug>`.

## 3. Wire the LLM key by reference (registry, no raw secrets in git)

The tenant registry file carries a `credential_ref` only; the key itself
lives in a protected host file (chmod 0600) or the process env:

```bash
# tenant file: /etc/helix/companies/<slug>/providers.json  (credential_ref only)
cat > /etc/helix/companies/<slug>/providers.json <<'JSON'
{"schema":"helix.provider-registry/1","tenant":"<slug>","providers":{
 "llm":{"adapter":"openai-compat","base_url":"<provider base_url>",
        "model":"<provider model>","credential_ref":"env:<KEY_ENV_NAME>"}}}
JSON
# put the actual key ONLY in the protected env the unit reads (never in git):
#   /etc/helix/companies/<slug>/env  (already 0600), via env:<NAME> refs; or the
#   encrypted store /etc/helix/secrets.enc.json (0600) via secret:// refs, with the
#   32-byte master key only in HELIX_SECRETS_KEY (see docs/secret-store.md). Plaintext
#   /etc/helix/secrets.json is legacy input for the one-time migration, never read at runtime.
```

Changing provider later = editing this file's `base_url`/`model`/
`credential_ref`. No code change, no identity recreation. Verify resolution
(prints no secret):

```bash
python3 infra/provider_registry.py --role llm --tenant <slug>
```

## 4. (Re)provision the voice unit from the registry

On Contabo the agent-voice venv/repo differ from the script defaults, so set
the host overrides (this is the exact shape proven with the throwaway company):

```bash
cd /opt/helixmain/repos/OMO
export HELIX_COMPANIES=/etc/helix/companies
python3 infra/provision-voice.py --check <slug>    # report only, changes nothing
HELIX_AGENT_VOICE_PY=/opt/helixmain/venv/bin/python \
HELIX_AGENT_VOICE_DIR=/opt/helixmain/repos/agent-voice \
HELIX_MINIPAE_DIR=/opt/helixmain/repos/minipae \
  python3 infra/provision-voice.py --force <slug>  # rewrite env + unit, restart
```

## 5. Verify on-host (names and states only — never values)

```bash
systemctl is-active agent-voice-<slug>
python3 infra/provision-voice.py --check <slug>    # env var NAMES + bridge value only
# loopback listener only (must show 127.0.0.1, nothing public):
ss -tlnp | grep -E 'agent|8000|8011' 
curl -s http://127.0.0.1:8011/health             # bridge health (loopback)
# env var names in the generated env (names only):
grep -o '^[A-Z_][A-Z0-9_]*' /etc/helix/companies/<slug>/env
```

Expected env var names (values never printed): `LLM_API_KEY`, `LLM_BASE_URL`,
`LLM_MODEL`, `AGENT_VOICE_RELAYS`, `AGENT_VOICE_STATE`, `AGENT_VOICE_CARD`,
`AGENT_VOICE_SECKEY`, `DEEPSEEK_API_KEY` (legacy ref only), `NIPAE_NSEC`,
`NIPAE_OWNER`, `NIPAE_NAMESPACE` (= `mem/card/<card_id>`), `NIPAE_RELAYS`,
`AGENT_VOICE_HTTP_BRIDGE` (`loopback` or `off`).

## 6. Rollback

`./helix-onboard.sh update --id <slug> ...` changes fields while keeping the
identity; `provision-voice.py --force <slug>` re-derives env+unit from the
current CARD/registry (same identity, never a second one). To remove a
company: stop/disable `agent-voice-<slug>.service` and delete
`/etc/helix/companies/<slug>/`.

## Not in this sequence

- No public/TLS exposure (by design — loopback only; put nginx+auth or a
  tailnet in front before any public bind).
- No SIP number/trunk: Layer 3 carrier gateway stays commented out until the
  user supplies trunk credentials + number approval (see `infra/sip/README.md`).
- No secrets in git: registry files hold `credential_ref` only; raw keys fail
  closed in `provider_registry.py`.
