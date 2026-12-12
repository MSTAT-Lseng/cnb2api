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

- `src/console-auth.mjs` — authenticates all business keys (managed keys and the
  built-in `PROXY_KEY`) through the store, and shares the sliding-window failure
  limiter with the original auth path. Admin requests use `ADMIN_KEY` only.
- `src/console-store.mjs` — key registry and counters. Raw keys are never
  persisted; only a SHA-256 hash and a short display prefix are stored. The
  built-in `PROXY_KEY` (id 0) is derived from the environment on load; its
  enabled flag and counters persist. State is written atomically to
  `CONSOLE_STATE_PATH` (default `console-state.json`), same pattern as `models.mjs`.
- `src/console-api.mjs` — HTTP handlers for `/v1/admin/*`.
- `src/proxy.mjs` — `forward()` accepts an optional `identity` and records
  requests/errors/tokens to both the existing global totals and the console
  per-key counters at the same points.

## Key model

All client credentials are first-class keys in one registry and share the same
verification, enable/disable, and per-key statistics:

| Kind | Source | Registry record |
|---|---|---|
| Built-in key | `PROXY_KEY` env var (config `.cnb.yml`) | id `0`, label `PROXY_KEY`, `builtin: true` |
| Managed key | Created via `POST /v1/admin/keys` | id `1`, `2`, … |

The built-in key's hash and display prefix are derived from the environment on
load (never persisted as a secret); its `enabled` flag and counters persist in
`console-state.json`, just like a managed key. It appears as a normal row in the
console and can be disabled/re-enabled, but cannot be deleted — deleting id `0`
returns 403, and the UI hides the Delete action. Disabling the built-in key
requires confirmation, because the full value is configured in `.cnb.yml` rather
than the console and all clients using it are rejected until it is enabled again.

A disabled or unknown key is rejected before any upstream request is made. All
keys share the same 401/429 failure limiter as before, with one exception: a key
that exists but is **disabled** is rejected with HTTP 402 and the exact body
`{"message":"[EXCEEDING_LIMIT]AI 积分已用尽，请联系根组织管理员提升配额。\nAI credits are exhausted. Contact the root group administrator to extend the quota."}`
(the same shape as an exhausted-quota upstream error). Unknown keys still return
401 and count toward the failure limiter; disabled keys bypass that limiter.

## Admin API

Management endpoints accept either `Authorization: Bearer <ADMIN_KEY>` (or
`x-api-key`) for scripts, or the HttpOnly cookie set by the login page for the
browser console. When `ADMIN_KEY` is unset, management is disabled.

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `GET` | `/v1/admin/ui` | public | Web console page |
| `GET` | `/v1/admin/ui/<file>` | public | Static asset (`console.css`, `console.js`) |
| `POST` | `/v1/admin/login` | public | Body `{ "secret": "..." }`; sets `console_admin` HttpOnly cookie |
| `POST` | `/v1/admin/logout` | public | Clears the cookie |
| `GET` | `/v1/admin/session` | public | `{ authenticated: true/false }` for the page to choose a view |
| `GET` | `/v1/admin/keys` | admin | List all keys including the built-in one (id, prefix, label, builtin, enabled, stats; no raw key) |
| `POST` | `/v1/admin/keys` | admin | Create a key; body `{ "label": "optional" }`; returns the raw key once |
| `DELETE` | `/v1/admin/keys/<id>` | admin | Delete a managed key; id `0` returns 403 (built-in) |
| `POST` | `/v1/admin/keys/<id>/disable` | admin | Disable any key, including the built-in one |
| `POST` | `/v1/admin/keys/<id>/enable` | admin | Re-enable any key |
| `GET` | `/v1/admin/stats` | admin | Per-key totals for all keys, including the built-in one |

Bearer and cookie auth coexist, so existing `curl` usage keeps working. The
cookie stores the admin key verbatim (as chosen for this deployment), is
`HttpOnly`, `SameSite=Strict`, valid 12 hours, and gains `Secure` when the
request arrives over HTTPS or with `X-Forwarded-Proto: https` (the Nginx
relay case). JavaScript in the page never reads the admin key.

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

Each key record contains `requests`, `errors`, `prompt_tokens`, and
`completion_tokens`. The built-in `PROXY_KEY` is id `0` in `stats.keys` with
`builtin: true`, so it is counted exactly like a managed key. Legacy state files
that stored a separate `proxy_key_totals` object are migrated on load.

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

## Web console

Open `/v1/admin/ui` in a browser. The page is a dependency-free static HTML/CSS/JS
app served by `console-api.mjs` from `web/`:

- **Sign in** — a password field submits to `/v1/admin/login`; the session is an
  HttpOnly cookie, so page JavaScript never handles the admin key.
- **Overview** — request and token totals across all keys.
- **API keys** — create (with a one-time raw key reveal), disable, re-enable,
  and delete (with a confirmation dialog). Per-key counters appear in the table.
  The built-in `PROXY_KEY` is listed as a normal row (labeled `PROXY_KEY`), can be
  disabled/re-enabled, but has no Delete action; disabling it asks for confirmation.
- **Refresh** — reloads both stats and keys.

The interface follows Apple's HIG principles as design guidance translated to
the web: color roles with verified WCAG AA contrast in both light and dark
appearances, system font stack, visible keyboard focus, targets at or above the
desktop minimum, inline errors instead of alerts, and a confirmation dialog only
for irreversible deletion or disabling the built-in key. `prefers-reduced-motion` disables transitions. Its
one characteristic element is a thin status rail that fills on each refresh.

On touch devices, the sign-in and key label fields use 16px text to prevent
Safari from zooming on focus without disabling pinch-to-zoom.

## Scope and non-goals

- No per-key rate limits, quotas, or spend caps — only enable/disable and
  counting, as specified.
- No new dependencies, no build step; Node.js 22+ built-ins only.
- The cookie stores the admin key verbatim by design (chosen for simplicity);
  a signed or server-side session would be stronger if that trade-off changes.
