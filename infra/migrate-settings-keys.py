#!/usr/bin/env python3
"""Move literal provider keys out of settings files and behind a reference.

Before: `settings.json` holds `{"keys": {"openai": "sk-..."}}` — a secret in a file
that gets backed up, copied between hosts and read by a dashboard.
After:  `{"key_refs": {"openai": "env:OPENAI_API_KEY"}}` or
        `{"key_refs": {"openai": "file:/etc/helix/secrets.json#providers.openai"}}`
        and the value lives in a 0600 file that exists only for that purpose.

Usage:
    python3 infra/migrate-settings-keys.py            # dry run, prints the plan
    python3 infra/migrate-settings-keys.py --apply    # writes (settings stay 0600)

Never prints a value, on any path: the point of the exercise is that the secret stops
travelling, and stdout is a place it travels to. A key that already matches the
provider's environment variable becomes an `env:` reference; anything else is written
into the secrets file and referenced by path.
"""
from __future__ import annotations

import argparse
import json
import os
import stat
import sys
from pathlib import Path

PROVIDER_ENV = {
    "deepseek": "DEEPSEEK_API_KEY",
    "openai": "OPENAI_API_KEY",
    "anthropic": "ANTHROPIC_API_KEY",
    "gemini": "GEMINI_API_KEY",
    "groq": "GROQ_API_KEY",
    "openrouter": "OPENROUTER_API_KEY",
    "mistral": "MISTRAL_API_KEY",
}


def read_json(path: Path) -> dict:
    try:
        data = json.loads(path.read_text())
    except FileNotFoundError:
        return {}
    except json.JSONDecodeError:
        print(f"skip {path}: not JSON (left untouched)", file=sys.stderr)
        return {}
    return data if isinstance(data, dict) else {}


def write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as fh:
        json.dump(data, fh, indent=2)
        fh.write("\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)
    os.chmod(path, 0o600)


def literal_keys(doc: dict) -> dict[str, str]:
    """Literal values in a `keys` map. `key_refs` entries are already references."""
    keys = doc.get("keys")
    if not isinstance(keys, dict):
        return {}
    out = {}
    for provider, value in keys.items():
        if provider not in PROVIDER_ENV:
            continue
        if isinstance(value, str) and value.strip():
            out[provider] = value
    return out


def plan_ref(provider: str, value: str, secrets_path: Path, pointer: str, env: dict[str, str]) -> tuple[str, bool]:
    """Return (reference, needs_secrets_write)."""
    var = PROVIDER_ENV[provider]
    if env.get(var) and env[var] == value:
        return f"env:{var}", False
    return f"file:{secrets_path}#{pointer}", True


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Move literal provider keys behind credential references.")
    ap.add_argument("--settings", default=os.environ.get("HELIX_SETTINGS_FILE", "/etc/helix/settings.json"))
    ap.add_argument("--companies-dir", default=os.environ.get("HELIX_COMPANIES_DIR", "/etc/helix/companies"))
    ap.add_argument("--secrets-file", default=os.environ.get("HELIX_SECRETS_FILE", "/etc/helix/secrets.json"))
    ap.add_argument("--apply", action="store_true", help="write changes (default: dry run)")
    args = ap.parse_args(argv)

    settings_path = Path(args.settings)
    secrets_path = Path(args.secrets_file)
    companies_dir = Path(args.companies_dir)
    env = dict(os.environ)

    settings = read_json(settings_path)
    company_docs: list[tuple[Path, dict]] = []
    if companies_dir.is_dir():
        for entry in sorted(companies_dir.iterdir()):
            ai = entry / "ai.json"
            if entry.is_dir() and ai.is_file():
                company_docs.append((ai, read_json(ai)))

    moves: list[tuple[str, str, str]] = []          # (where, provider, reference)
    migrated_values: list[str] = []                  # held only to verify they are gone
    secrets = read_json(secrets_path)
    secrets.setdefault("providers", {})
    secrets.setdefault("companies", {})

    for provider in literal_keys(settings):
        value = settings["keys"][provider]
        ref, needs_write = plan_ref(provider, value, secrets_path, f"providers.{provider}", env)
        if needs_write:
            secrets["providers"][provider] = value
        migrated_values.append(value)
        moves.append(("settings", provider, ref))

    for ai_path, doc in company_docs:
        slug = ai_path.parent.name
        for provider in literal_keys(doc):
            value = doc["keys"][provider]
            ref, needs_write = plan_ref(provider, value, secrets_path, f"companies.{slug}.{provider}", env)
            if needs_write:
                secrets.setdefault("companies", {}).setdefault(slug, {})[provider] = value
            migrated_values.append(value)
            moves.append((f"companies/{slug}", provider, ref))

    if not moves:
        print("nothing to migrate: no literal provider keys found")
        return 0

    mode = "applied" if args.apply else "dry run"
    for where, provider, ref in moves:
        print(f"{where}: {provider} -> {ref}")

    if args.apply:
        refs = dict(settings.get("key_refs") or {})
        for where, provider, ref in moves:
            if where == "settings":
                refs[provider] = ref
        if any(where == "settings" for where, _, _ in moves):
            settings["key_refs"] = refs
            settings.pop("keys", None)
            write_json(settings_path, settings)

        for ai_path, doc in company_docs:
            slug = ai_path.parent.name
            refs = dict(doc.get("key_refs") or {})
            changed = False
            for where, provider, ref in moves:
                if where == f"companies/{slug}":
                    refs[provider] = ref
                    changed = True
            if changed:
                doc["key_refs"] = refs
                doc.pop("keys", None)
                write_json(ai_path, doc)

        if secrets["providers"] or secrets["companies"]:
            write_json(secrets_path, secrets)
            os.chmod(secrets_path, stat.S_IRUSR | stat.S_IWUSR)

    print(f"{len(moves)} key(s) migrated ({mode})")
    if args.apply:
        # Verify by re-reading the files, not by trusting the in-memory copies, and by
        # looking for the VALUES: a `keys` map that lost the key but kept it elsewhere
        # in the same file would pass a shape check.
        touched = [settings_path] + [p for p, _ in company_docs]
        leftover: list[str] = []
        for path in touched:
            try:
                text = path.read_text()
            except OSError:
                continue
            for value in migrated_values:
                if value in text:
                    leftover.append(str(path))
                    break
            if literal_keys(read_json(path)):
                leftover.append(str(path))
        if leftover:
            print(f"WARNING: a literal may remain in {', '.join(sorted(set(leftover)))}", file=sys.stderr)
            return 2
        print("verified: no literal provider key remains in the settings files")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
