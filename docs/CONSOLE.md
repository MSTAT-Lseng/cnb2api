# Console Layer

The console layer is an in-process middleware that sits between clients and
the existing reverse-proxy core. It adds per-client API key management and
usage accounting without changing the upstream protocol translation or the
zero-dependency constraint.

## Architecture

```
client ──request + key──▶ server.mjs
                            │
                            ├─ /v1/admin/*  → console-api.mjs (ADMIN_KEY required)
                            │
                            └─ /v1/*, /usage, /models
                                  │  console-auth.mjs (managed key or PROXY_KEY)
                                  ▼
                               proxy.mjs (existing core)
                                  │  identity attached to each forward()
                                  ▼
                              console-store.mjs (per-key stats + JSON persistence)
```

- `src/console-auth.mjs` — authenticates managed console keys and the legacy
  `PROXY_KEY`, and shares the sliding-window failure limiter with the original
  auth path. Admin requests use a separate `ADMIN_KEY` only.
- `src/console-store.mjs` — key registry and counters. Raw keys are never
  persisted; only a SHA-256 hash and a short display prefix are stored.
  State is written atomically to `CONSOLE_STATE_PATH` (default
  `console-state.json`), same pattern as `models.mjs`.
- `src/console-api.mjs` — HTTP handlers for `/v1/admin/*`.
- `src/proxy.mjs` — `forward()` accepts an optional `identity` and records
  requests/errors/tokens to both the existing global totals and the console
  per-key counters at the same points.

## Key model

Two kinds of client credentials are accepted on normal API routes:

| Kind | Source | Tracked as |
|---|---|---|
| Managed key | Created via `POST /v1/admin/keys` | `console_key:<id>` with per-key stats |
| Legacy `PROXY_KEY` | `PROXY_KEY` env var | `proxy_key` (aggregate identity, tracked separately) |

Managed keys can be deleted or disabled. A disabled or unknown key is rejected
before any upstream request is made. Both kinds share the same 401/429 failure
limiter as before.

## Admin API

All endpoints require `Authorization: Bearer <ADMIN_KEY>` (or `x-api-key`).
When `ADMIN_KEY` is unset, every `/v1/admin/*` request returns 401 and no
management operation is possible.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/v1/admin/keys` | List managed keys (id, prefix, label, enabled, stats; no raw key) |
| `POST` | `/v1/admin/keys` | Create a key; body `{ "label": "optional" }`; returns the raw key once |
| `DELETE` | `/v1/admin/keys/<id>` | Delete a key |
| `POST` | `/v1/admin/keys/<id>/disable` | Disable a key |
| `POST` | `/v1/admin/keys/<id>/enable` | Re-enable a key |
| `GET` | `/v1/admin/stats` | Per-key and `proxy_key` totals |
| `GET` | `/v1/admin/ui` | Placeholder for the future web console |

Example — create a key:

```bash
curl -X POST http://127.0.0.1:9001/v1/admin/keys \
  -H "Authorization: Bearer $ADMIN_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"label":"laptop"}'
# {"id":1,"key":"<raw key>","prefix":"abcd1234…","enabled":true,"created_at":"..."}
```

The raw key is shown only in this response. Store it on the client; it cannot
be recovered later (only its hash is persisted).

Example — check stats:

```bash
curl http://127.0.0.1:9001/v1/admin/stats \
  -H "Authorization: Bearer $ADMIN_KEY"
```

Each stats record contains `requests`, `errors`, `prompt_tokens`, and
`completion_tokens`. `proxy_key` is a synthetic record aggregating all requests
made with the legacy top-level key.

## Statistics source

Counters are fed by the same consumption points that already drive the global
per-boot `/usage` totals in `proxy.mjs`: connect failures, upstream HTTP
errors, streaming completion, and non-stream aggregation. Token counts use the
exact upstream `usage` values when present; when upstream omits `usage`, only
request/error counts are incremented.

Counters persist across workspace restarts in `console-state.json`, unlike the
global `/usage` totals which reset on each boot.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `ADMIN_KEY` | (unset) | Admin credential for `/v1/admin/*`; unset disables the admin API |
| `CONSOLE_STATE_PATH` | `console-state.json` | Path to the JSON state file (relative paths resolve against CWD) |

Add `ADMIN_KEY` to the same secret source as `PROXY_KEY` (e.g. the private fork
`.cnb.yml` or the secrets repo). The state file is gitignored.

## Scope and non-goals

- The web console UI is an intentional placeholder (`GET /v1/admin/ui`); no
  frontend is implemented.
- No per-key rate limits, quotas, or spend caps — only enable/disable and
  counting, as specified.
- No new dependencies, no build step; Node.js 22+ built-ins only.
