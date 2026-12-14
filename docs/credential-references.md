# Credential references — a pointer in the file, a secret at the call

Provider keys used to be stored in `settings.json` and per-company `ai.json` as
literals, and the dashboard kept a company API key in `localStorage`. Both are gone.
This page is the rule now, and the shape of the refusal when someone tries to put a
value back.

## The rule

A settings file holds a **reference**. The value lives where values live (an env var, a
0600 file, a vault), and it is resolved at the moment of a call:

| Reference | Where the value is | Resolved by |
| --- | --- | --- |
| `env:OPENAI_API_KEY` | the process environment | `process.env` |
| `file:/etc/helix/secrets.json#providers.openai` | a JSON file, dotted path | `fs.readFileSync` + walk |
| `file:/run/secrets/openai` | a file whose whole content is the secret | `fs.readFileSync` |
| `vault:helix/acme#openai` | a vault item | **no adapter yet** — refused |
| `kms:alias/openai` | a KMS key | **no adapter yet** — refused |

`vault:` and `kms:` are accepted when stored and refused when used, with a message
that says no adapter exists. Refusing is honest. Silently resolving to `undefined`
would send the call without a credential and turn a configuration mistake into an
`PORT_AUTH_FAILED` from the provider.

## Two refusals, both on purpose

1. **A literal is refused, not guessed at.** There is no heuristic that rescues
   something starting with `sk-`, because a heuristic that knows today's key prefixes
   will miss tomorrow's. Anything that is not one of the four schemes is a literal.
2. **A refusal names the field and never the value.** `keys.openai must be a
   credential reference (env:NAME, …)` — the field is what an operator fixes, and a
   message that quotes the rejected key has just written the key to a log. Same reason
   the old public view's `hint` (first four and last three characters) was removed:
   seven characters of a credential is still a credential.

## Where the checks live

| Layer | File | What it does |
| --- | --- | --- |
| grammar + resolver | `dna-foundry/api/src/services/credentials.ts` | `parseRef`, `resolveRef`, `describeRef`, `redact` |
| account settings | `dna-foundry/api/src/services/settings.ts` | `key_refs` in, `keys` reported as legacy and **not used** |
| routes | `PUT /settings`, `PUT /settings/:orgId` | 400 with `{ error, field, refHelp }`, nothing written |
| dashboard | `dashboard/src/lib/credentials.ts` | the same grammar, for an instant answer |
| dashboard keys | `dashboard/src/api.ts` | break-glass key in memory only, gone on reload |
| migration | `infra/migrate-settings-keys.py` | literals → `env:` or `file:#…`, prints no values |
| agent runtime | `infra/sync-agent-provider.py` | resolves `key_refs` at sync time into `/etc/zeroclaw/config.toml` (0600) |

## The one place a value is written

The chat-agent runtime's `config.toml` has no reference syntax: it needs
`api_key = "…"`. So the sync resolves the reference and writes the value, which makes
that file the single place on the host where a provider key exists as a literal. Three
properties keep it from becoming a second settings file:

- it is written 0600, and the generated block says so in a comment, because a comment
  is what stops someone copying the block into a ticket;
- an unresolvable reference is a **refusal**, never `api_key = ""` — an empty key fails
  every turn with a provider 401, which reads like "the provider is down";
- a literal still sitting in `keys` in settings.json **or in any tenant `ai.json`** is
  refused before anything is written, and the message names the file, not the value.

The tenant check is deliberately unconditional, including companies that have no agent
block: a literal in a file something else reads is a leak either way, and one command
fixes it. The grammar is duplicated in Python (`parse_ref`) rather than shelling out to
node, and a test compares both parsers directly instead of comparing their scheme lists.

## A file that still has literals

The server does not quietly keep reading it. `GET /settings` reports:

```json
{ "legacy": { "count": 1, "providers": ["openai"],
  "reason": "literal keys found in the settings file; they are NOT used. Run infra/migrate-settings-keys.py…" } }
```

and `hasKey` is `false` for those providers, so the stack fails closed instead of
half-working. The migration is one command:

```bash
python3 infra/migrate-settings-keys.py            # dry run: prints the plan, writes nothing
python3 infra/migrate-settings-keys.py --apply    # rewrites settings 0600 + a 0600 secrets file
```

A value that already equals the provider's environment variable becomes `env:VAR`;
anything else is written into `HELIX_SECRETS_FILE` (default `/etc/helix/secrets.json`)
and referenced by path. The script prints provider names and targets, never values,
and verifies afterwards by re-reading the files and searching for the values.

## The dashboard

The passkey session cookie is the credential: HttpOnly, `SameSite`, server-side
expiry. The break-glass API key path still exists for a device whose WebAuthn is
broken, and the key now lives in a module-level variable, so it dies with the page.
A reload asks again. That is the trade: a credential that survives a reload is a
credential on disk.

## What this does not solve

- **No vault or KMS adapter.** The reference is storable, the value is not reachable
  from this process. Choosing the vault product is an owner decision, not a code one.
- **The secrets file is a 0600 file**, not a secret manager. It is better than a
  settings file because it has one job, one reader and no other content, and worse
  than a vault because root can read it. `vault:`/`kms:` are the upgrade path.
- **`card.json` never holds a credential** and neither does a prompt; the extraction
  schema has no field for one. That is a property, not a check: nothing validates it.
