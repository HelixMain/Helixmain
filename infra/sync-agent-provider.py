#!/usr/bin/env python3
"""sync-agent-provider.py — make the CHAT AGENTS use the key in Settings.

The dashboard's Settings page writes /etc/helix/settings.json. Everything the API
does (extraction, content, landing pages, greeting) resolves provider+model+key
through services/settings.ts and so honours it.

The chat agents did NOT. ZeroClaw reads its own /etc/zeroclaw/config.toml, where
every agent said `model_provider = "openai.deepseek"` and the key sat in a
hand-written provider block. So a user could paste a Google key, watch Settings
confirm it, and every chat reply would still be DeepSeek — which reads exactly
like "the app is hardcoded to DeepSeek".

This closes that gap: it renders ONE provider block from settings.json and points
every agent at it.

    sync-agent-provider.py            apply settings.json to the agent runtime
    sync-agent-provider.py --status   show what the agents are using now

Providers are reached through their OpenAI-compatible endpoints, so one
`kind = "openai-compatible"` block covers all of them. Anthropic is the one
exception (its API is not OpenAI-shaped) and is reported rather than faked.

CREDENTIALS. settings.json holds a REFERENCE (`env:`, `file:`, `vault:`, `kms:`); this
script resolves it and writes the value into one `api_key = "…"` line, because the
agent runtime's config format has no reference syntax. That makes
`/etc/zeroclaw/config.toml` the single place on the host where a provider key exists as
a literal, so it is written 0600 and its generated block says so. Two rules that are
tests, not intentions:

  - a reference that cannot be resolved is a REFUSAL, never an empty `api_key = ""`
    (an agent with an empty key fails every turn with a provider 401, which reads
    like "the provider is down");
  - this script never prints a key, in any input or error path.

A literal left in a `keys` map is refused here as well: it is the file the migration is
supposed to have emptied, and reading it would let a half-migrated host keep working
until the file is copied somewhere.
"""
from __future__ import annotations

import datetime
import json
import os
import re
import shutil
import subprocess
import sys
from typing import NoReturn

CONFIG = os.environ.get("ZEROCLAW_CONFIG", "/etc/zeroclaw/config.toml")
SETTINGS = os.environ.get("HELIX_SETTINGS_FILE", "/etc/helix/settings.json")
COMPANIES_DIR = os.environ.get("HELIX_COMPANIES_DIR", "/etc/helix/companies")
RESTART = os.environ.get("ZEROCLAW_RESTART", "1") == "1"

# provider → (base for chat/completions, api style)
OPENAI_COMPAT: dict[str, str] = {
    "deepseek":   "https://api.deepseek.com/v1",
    "openai":     "https://api.openai.com/v1",
    "gemini":     "https://generativelanguage.googleapis.com/v1beta/openai",
    "groq":       "https://api.groq.com/openai/v1",
    "openrouter": "https://openrouter.ai/api/v1",
    "mistral":    "https://api.mistral.ai/v1",
}
# Anthropic's Messages API is not OpenAI-shaped; mapping it onto this block would
# produce a runtime that 404s on every turn. Say so instead.
NOT_OPENAI_COMPAT = {"anthropic"}

BLOCK_ALIAS = "helix_llm"   # [providers.models.openai.helix_llm]


def die(msg: str) -> NoReturn:
    print(f"error: {msg}", file=sys.stderr)
    raise SystemExit(1)


def read_settings() -> dict:
    try:
        return json.load(open(SETTINGS))
    except FileNotFoundError:
        die(f"no settings at {SETTINGS}")
    except json.JSONDecodeError as e:
        die(f"{SETTINGS} is not valid JSON: {e}")


REF_KINDS = ("env", "file", "vault", "kms")
ENV_NAME = re.compile(r"^[A-Z][A-Z0-9_]*$")


def parse_ref(ref: str, field: str) -> tuple[str, str]:
    """Parse one credential reference. Same grammar as services/credentials.ts.

    Deliberately duplicated rather than shelling out to node: this script runs from a
    systemd unit and from the API, and a Python parser that reads the same four
    schemes is smaller than a dependency. The parity test lives in
    infra/test_sync_agent_provider.py, and it exercises this function directly — the
    earlier version of that test only checked the scheme list, which is why a looser
    Python grammar could pass while the TypeScript one refused the same string.

    The structural rules matter as much as the scheme:
      - `env:` must be UPPER_SNAKE, because a lower-case name is almost always a
        provider name typed into the wrong field;
      - `file:` must be absolute and must not walk up with `..`. A relative or
        walk-up path resolves fine here and then writes an unrelated file's contents
        into the agent config as `api_key`, which is the worst possible outcome of a
        convenience fallback;
      - `vault:` must name a field (`item#field`), since an item without one is not a
        credential.
    """
    if not isinstance(ref, str) or not ref.strip():
        die(f"{field} must be a credential reference "
            f"(env:NAME, file:/abs/path[#dotted.path], vault:item#field, kms:key-id)")
    kind, sep, rest = ref.strip().partition(":")
    if not sep or kind not in REF_KINDS or not rest:
        die(f"{field} is not a credential reference (env:/file:/vault:/kms:) — "
            f"a literal key is refused; run infra/migrate-settings-keys.py")
    if kind == "env":
        if not ENV_NAME.match(rest):
            die(f"{field} env reference must name an UPPER_SNAKE variable "
                f"(e.g. OPENAI_API_KEY)")
    elif kind == "file":
        path, _, pointer = rest.partition("#")
        if not path.startswith("/"):
            die(f"{field} file reference must be an absolute path")
        if ".." in path:
            die(f"{field} file reference must not walk up with ..")
    else:
        target, _, fragment = rest.partition("#")
        if not target.strip():
            die(f"{field} {kind} reference is missing its target")
        if kind == "vault" and not fragment:
            die(f"{field} vault reference must name a field: vault:item#field")
    return kind, rest


def resolve_ref(ref: str, field: str) -> str:
    """Resolve one reference. Refusals name the field and never echo a value."""
    kind, rest = parse_ref(ref, field)
    if kind == "env":
        value = os.environ.get(rest, "")
        if not value:
            die(f"{field} names {rest}, which is not set")
        return value
    if kind == "file":
        path, _, pointer = rest.partition("#")
        try:
            raw = open(path).read()
        except OSError:
            die(f"{field} cannot read {path}")
        if not pointer:
            value = raw.strip()
            if not value:
                die(f"{field}: {path} is empty")
            return value
        try:
            node: object = json.loads(raw)
        except json.JSONDecodeError:
            die(f"{field}: {path} is not JSON, so {pointer} cannot be read")
        for part in pointer.split("."):
            if not isinstance(node, dict) or part not in node:
                die(f"{field}: {path} has no {pointer}")
            node = node[part]
        if not isinstance(node, str) or not node:
            die(f"{field}: {path} has no string at {pointer}")
        return node
    die(f"{field} is a {kind} reference and this host has no {kind} adapter, so the "
        f"agents are left unchanged rather than pointed at an empty credential")


def seeded(settings: dict) -> tuple[str, str]:
    provider = settings.get("provider") or "deepseek"
    model = settings.get("model") or ""
    return provider, model


def legacy_literals(doc: dict) -> list[str]:
    """Providers whose `keys` entry is a non-empty literal, i.e. a value not a reference."""
    keys = doc.get("keys") or {}
    if not isinstance(keys, dict):
        return []
    return sorted(k for k, v in keys.items() if isinstance(v, str) and v.strip())


def refuse_legacy(doc: dict, where: str) -> None:
    """A file the migration was meant to empty, still holding a literal.

    Every provider is checked, not just the selected one: a leftover `sk-…` for a
    provider the card no longer uses is exactly as leaky as the active one, and it is
    the value that survives a provider switch.
    """
    found = legacy_literals(doc)
    if found:
        die(f"{where} still holds a literal key for {', '.join(repr(p) for p in found)}. "
            f"Run infra/migrate-settings-keys.py --apply, then sync again. The agents are "
            f"left on their current config rather than read a value that is meant to be gone.")


def refuse_tenant_literals() -> None:
    """Refuse before writing anything if ANY tenant file still holds a literal.

    Unconditional on purpose. A tenant file is read only for companies that have an
    agent in the config, so checking only those would let a literal sit unnoticed in a
    file that a different component reads — and the API refuses such a file already,
    so the tenant is broken either way. Failing the whole sync is loud, one command to
    fix, and cannot half-work.
    """
    if not os.path.isdir(COMPANIES_DIR):
        return
    culprits: list[str] = []
    for org in sorted(os.listdir(COMPANIES_DIR)):
        p = os.path.join(COMPANIES_DIR, org, "ai.json")
        try:
            doc = json.load(open(p))
        except (FileNotFoundError, json.JSONDecodeError, NotADirectoryError):
            continue
        if legacy_literals(doc):
            culprits.append(f"companies/{org}/ai.json")
    if culprits:
        die(f"{', '.join(culprits)} still hold a literal key. Run "
            f"infra/migrate-settings-keys.py --apply, then sync again. No agent config "
            f"was written.")


def resolve(settings: dict) -> tuple[str, str, str]:
    provider, model = seeded(settings)
    refuse_legacy(settings, "settings.json")
    refs = settings.get("key_refs") or {}
    key = resolve_ref(refs[provider], f"key_refs.{provider}") if refs.get(provider) else ""

    # Fall back to env exactly like services/settings.ts keyFor() does, so the
    # agents and the API never disagree about which key is in play.
    if not key:
        env_name = {
            "deepseek": "DEEPSEEK_API_KEY", "openai": "OPENAI_API_KEY",
            "gemini": "GEMINI_API_KEY", "groq": "GROQ_API_KEY",
            "openrouter": "OPENROUTER_API_KEY", "mistral": "MISTRAL_API_KEY",
            "anthropic": "ANTHROPIC_API_KEY",
        }.get(provider, "")
        key = os.environ.get(env_name, "")
    return provider, model, key


def status() -> None:
    s = read_settings()
    provider, model, key = resolve(s)
    print(f"settings.json : provider={provider} model={model or '(default)'} key={'yes' if key else 'NO'}")
    cfg = open(CONFIG).read()
    used = sorted(set(re.findall(r'(?m)^model_provider = "([^"]+)"', cfg)))
    print(f"agents say    : {', '.join(used) if used else '(none)'}")
    block = re.search(rf'(?m)^\[providers\.models\.openai\.{BLOCK_ALIAS}\]\n(.*?)(?=\n\[|\Z)', cfg, re.S)
    if block:
        b = block.group(1)
        m = re.search(r'uri = "([^"]+)"', b)
        mm = re.search(r'model = "([^"]+)"', b)
        print(f"generated block: uri={m.group(1) if m else '?'} model={mm.group(1) if mm else '?'}")
    else:
        print("generated block: (absent — agents are on a hand-written provider)")


def render_block(provider: str, model: str, key: str, alias: str, owner: str) -> str:
    uri = OPENAI_COMPAT[provider]
    return f"""
# ─── Chat-agent provider: {owner} ─────────────
# Written by infra/sync-agent-provider.py. Editing by hand is pointless: the next
# Settings save overwrites it. The Settings page is the source of truth for
# provider/model/key — the ACCOUNT page for {BLOCK_ALIAS}, a card's own settings
# page for that card.
#
# This block holds a RESOLVED api_key because this runtime's config format has no
# reference syntax. settings.json holds `env:`/`file:`/`vault:`/`kms:` instead, and
# this file is 0600. Do not copy it into a repo, a ticket or a backup that is not
# private.

[providers.models.openai.{alias}]
api_key = "{key}"
uri = "{uri}"
model = "{model}"
kind = "openai-compatible"
"""


def agents_in(cfg: str) -> list[str]:
    return re.findall(r"(?m)^\[agents\.([^\].]+)\]$", cfg)


def company_ai(org: str) -> dict:
    """A card's own AI settings, if it has any (matches services/settings.ts)."""
    p = os.path.join(COMPANIES_DIR, org, "ai.json")
    try:
        return json.load(open(p))
    except (FileNotFoundError, json.JSONDecodeError):
        return {}


def resolve_for(org: str, account: tuple[str, str, str]) -> tuple[str, str, str, str]:
    """(provider, model, key, owner) for ONE agent.

    Card override wins over the account — the same precedence the API's
    keyForProvider()/resolveModel() use, so the chat agents and the API can never
    disagree about which key a business is billed/authenticated with.
    """
    a_provider, a_model, a_key = account
    ai = company_ai(org)
    provider = ai.get("provider") or a_provider
    model = ai.get("model") or (a_model if provider == a_provider else "")
    refs = ai.get("key_refs") or {}
    own = resolve_ref(refs[provider], f"companies/{org}/key_refs.{provider}") if refs.get(provider) else ""
    key = own or (a_key if provider == a_provider else "")
    if provider == a_provider and model and key:
        owner = "card override + account fallback" if ai else "account settings"
    else:
        owner = "card settings"
    return provider, model or "", key, owner


def apply() -> None:
    s = read_settings()
    refuse_tenant_literals()      # before anything is resolved or written
    account = resolve(s)          # (provider, model, key) — the account default
    a_provider, a_model, a_key = account

    if a_provider in NOT_OPENAI_COMPAT:
        die(f"provider '{a_provider}' is not OpenAI-compatible; the agent runtime "
            f"cannot be pointed at it through this block. Pick another provider in "
            f"Settings, or wire a native {a_provider} provider block by hand.")
    if a_provider not in OPENAI_COMPAT:
        die(f"unknown provider '{a_provider}'")
    if not a_model:
        die(f"settings.json has no model for provider '{a_provider}' — set one in Settings")
    if not a_key:
        die(f"no key for provider '{a_provider}' (not in settings.json and no "
            f"environment fallback) — the agents cannot authenticate")

    cfg = open(CONFIG).read()
    before = cfg
    blocks: list[str] = []
    plan: dict[str, str] = {}     # agent alias → provider alias it should use

    for org in agents_in(cfg):
        provider, model, key, owner = resolve_for(org, account)
        if provider in NOT_OPENAI_COMPAT:
            scope = "the account" if org == a_provider else f"card '{org}'"
            print(f"  {org:<18} SKIPPED — {scope} selects '{provider}', which is not "
                  f"OpenAI-compatible")
            plan[org] = f"openai.{BLOCK_ALIAS}"
            continue
        if provider == a_provider and model == a_model and key == a_key:
            plan[org] = f"openai.{BLOCK_ALIAS}"
            continue
        # this card overrides the account — it needs its own block
        alias = f"{BLOCK_ALIAS}_{re.sub(r'[^a-zA-Z0-9_-]', '_', org)}"
        blocks.append(render_block(provider, model, key, alias, f"card '{org}' ({owner})"))
        plan[org] = f"openai.{alias}"
        print(f"  {org:<18} own block: {alias} ({provider} / {model})")

    # the account block ALWAYS exists (agents fall back to it)
    blocks.insert(0, render_block(a_provider, a_model, a_key, BLOCK_ALIAS, "account settings"))
    print(f"  account block: {BLOCK_ALIAS} ({a_provider} / {a_model})")

    # drop our previously-generated blocks, then re-add the current set
    cfg = re.sub(rf"(?m)^# ─── Chat-agent provider:.*?(?=^\[|\Z)", "", cfg, flags=re.S)
    cfg = re.sub(rf"(?m)^\[providers\.models\.openai\.{BLOCK_ALIAS}[^\]]*\]\n(?:.*?\n)*?(?=\n\[|\Z)",
                 "", cfg)
    # remove the old auto-generated comment banner too
    cfg = re.sub(r"(?m)^# ─── Chat-agent provider.*\n(?:#.*\n)*\n?", "", cfg)

    # point each agent at the provider its own scope resolves to
    lines = cfg.split("\n")
    out: list[str] = []
    current: str | None = None
    for ln in lines:
        m = re.match(r"^\[agents\.([^\].]+)\]$", ln)
        if m:
            current = m.group(1)
        if ln.startswith("model_provider = ") and current in plan:
            ln = f'model_provider = "{plan[current]}"'
        out.append(ln)
    cfg = "\n".join(out)

    cfg = cfg.rstrip("\n") + "\n\n" + "\n".join(b.strip("\n") for b in blocks) + "\n"
    print(f"  provider blocks written: {len(blocks)}")
    print(f"  agents repointed: {len(plan)}")

    if cfg == before:
        print("  no change")
        return

    stamp = f"{datetime.datetime.now(datetime.timezone.utc):%Y%m%d%H%M%S}"
    shutil.copy2(CONFIG, f"{CONFIG}.bak-llmsync-{stamp}")
    # The generated block carries a resolved key, so the file is 0600 even before it
    # is written: a backup of it must not be world-readable either, hence copy2 (which
    # preserves the mode) after this chmod below.
    os.chmod(CONFIG, 0o600)
    with open(CONFIG, "w") as fh:
        fh.write(cfg)
    os.chmod(CONFIG, 0o600)

    if not RESTART:
        print("  (ZEROCLAW_RESTART=0 — not restarting)")
        return
    subprocess.run(["systemctl", "restart", "zeroclaw"], check=False)
    print("  zeroclaw restarted — agents now use the Settings provider(s)")


def main(argv: list[str]) -> None:
    if argv and argv[0] == "--status":
        return status()
    apply()


if __name__ == "__main__":
    main(sys.argv[1:])
