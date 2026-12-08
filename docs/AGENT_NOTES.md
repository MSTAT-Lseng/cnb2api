# Agent Notes

Extended, code-derived reference for people and agents working on this repo.
`AGENTS.md` intentionally stays short; read this file when more detail is
needed. Everything below was derived by reading the source in `src/`,
`deploy/`, `.cnb.yml`, `package.json`, and the existing docs.

This is a mirror/backup of `dengyie/cnb2api`; upstream fixes should go there
first (see `README.md`). No npm dependencies; Node.js 22+ built-ins only.
Do not run tests or hit the real API during verification — static review only
(`AGENTS.md` rule 3).

## 1. Source modules (`src/`)

| File | Role |
|---|---|
| `config.mjs` | Loads env into one `config` object; fails fast (exit 1) on missing `PROXY_KEY` / `CNB_TOKEN` / upstream URL, and on non-finite or non-positive timeout values. No default API key, ever. |
| `auth.mjs` | `checkAuth(req)`: timing-safe Bearer check, accepts both `Authorization: Bearer` and `x-api-key`; sliding-window failure limiter (60 s / 10 failures → 429 with `Retry-After`). |
| `log.mjs` | One-line JSON logs: `{ts, level, reqId, msg, ...extra}`; reqId correlates a request. |
| `usage.mjs` | In-memory, per-boot token/request/error totals; `bootId` lets external monitors diff across workspace recycles. |
| `models.mjs` | Passive model-name registry: observes `model` echoed in upstream responses (first-seen order, deduped), atomically persisted to `PROXY_MODELS_STATE`. `list()` returns `PROXY_MODELS` first, then observed names appended (deduped), so configured models stay visible even after sniffing. No startup probe. |
| `sse.mjs` | SSE line parsing and non-stream aggregation into a full `chat.completion`: content, reasoning, incremental `tool_calls` merge by index, `usage`, `finish_reason`. |
| `neutralize.mjs` | Single outbound chokepoint: phrase table rewrites, zero-width-space identity obfuscation (path contexts skipped), `developer`→`system` + system hoisting, and the 11128 fallback shapes. |
| `proxy.mjs` | Upstream forwarding for both protocols: strip reasoning triggers, forced `stream:true`, abort/timeout handling, 11128 retry ladder, SSE passthrough with idle watchdog, non-stream aggregation, model/usage recording. |
| `anthropic.mjs` | Anthropic Messages ⇄ OpenAI translation: request/response conversion, stateful streaming event machine, `count_tokens` estimate (~4 chars/token), SSE frame serialization. |
| `server.mjs` | HTTP server, CORS, routing, body limit (4 MiB), JSON validation, console-layer auth, graceful shutdown (`SIGTERM`/`SIGINT`). |
| `console-auth.mjs` | Auth for normal API routes: all business keys (managed + built-in `PROXY_KEY`) verified through the store; shares the sliding-window failure limiter. Admin auth uses `ADMIN_KEY` only. |
| `console-store.mjs` | Key registry (SHA-256 hash + short prefix, no raw keys) and per-key counters. Built-in `PROXY_KEY` is reserved id 0 (credentials derived from env, enabled/stats persisted, deletion blocked); legacy `proxy_key_totals` migrated on load. |
| `console-api.mjs` | `/v1/admin/*` handlers: login/logout/session, key CRUD, disable/enable, stats, and static hosting of the `web/` console. |
| `web/console.{html,css,js}` | Dependency-free web console: login, overview stats, key management. Session lives in an HttpOnly cookie; no framework or build step. |

Note: `docs/DESIGN.md` lists an older, smaller module set and omits
`anthropic.mjs`, `usage.mjs`, and the `console-*.mjs` modules; this file is the
current map. See `docs/CONSOLE.md` for the console layer.

## 2. HTTP routes (`src/server.mjs`)

| Method / path | Auth | Behavior |
|---|---|---|
| `OPTIONS *` | no | 204, CORS headers. |
| `GET /health` | no | `{status:'ok', uptime_sec}`; deliberately leaks no repo identity. |
| `GET /usage` | yes | `usageSnapshot()` — in-memory per-boot totals. |
| `GET /v1/models` (also `/models`) | yes | `PROXY_MODELS` first, then sniffed ids appended (deduped). |
| `POST /v1/chat/completions` (any path ending in it) | yes | OpenAI passthrough via `forward()`. |
| `POST /v1/messages/count_tokens` | yes | Rough token estimate via `countTokensEstimate()`. |
| `POST /v1/messages` | yes | Anthropic Messages: `fromAnthropicRequest` → `forward` with transform → `toAnthropicResponse` / `AnthropicStream`. |
| `/v1/admin/*` | `ADMIN_KEY` | Console management API; see `docs/CONSOLE.md` for the endpoint list. Routed before general auth. |
| anything else | — | 404. |

Normal API routes accept any active key from the shared registry — managed keys
or the built-in `PROXY_KEY` (id 0) — through the console-auth gate; disabling a
key in the console takes effect immediately. The legacy `checkAuth()` still
exists in `auth.mjs` but is no longer used by `server.mjs`. Admin routes accept
`Bearer ADMIN_KEY` or the `console_admin` HttpOnly cookie set by `/v1/admin/login`.

Handler crashes are caught and returned as 500; every request logs one line in
`finally`. `readJsonBody` rejects null, primitives, and arrays (not just
invalid JSON) with 400, in both OpenAI and Anthropic error shapes.

## 3. Request lifecycle

1. `OPTIONS` → 204. Otherwise reqId + start time; CORS headers set.
2. Route auth (`/health` exempt), then body read (4 MiB cap) and JSON object validation.
3. OpenAI path: `forward()` directly. Anthropic path: translate request first.
4. `forward()`: `prepareOutbound()` (in `neutralize.mjs`) normalizes the payload;
   reasoning triggers are stripped; `stream:true` is forced; `fetch` with an
   abort signal (connect timeout 15 s); retry ladder on 400/11128.
5. Streaming: SSE passed through chunk-by-chunk (OpenAI) or converted to
   Anthropic events; idle watchdog per chunk (300 s); client disconnect aborts
   upstream; `usage` and `model` are sniffed from data lines; lines with
   cross-chunk buffering via `sseTail`.
6. Non-streaming: aggregate the whole SSE stream, observe the model, record
   usage, wrap into an Anthropic Messages response if needed.
7. `GET /usage` exposes totals; logs correlate every line by reqId.

## 4. Key invariants / gotchas

- Fail-fast: no `PROXY_KEY` means no server. Never add a default key.
- Auth accepts both header styles and uses `crypto.timingSafeEqual`; byte-length mismatches are treated as failures, not errors.
- `src/neutralize.mjs` is the only place outbound text is rewritten; both protocol stacks converge there. Keep it that way.
- Zero-width spaces must **never** be inserted into file-path contexts — path strings are passed to tools and would break execution (`IDENTITY_RE` uses negative lookbehind/lookahead for `\\` and `/`).
- `PROXY_NEUTRALIZE=0` must remain byte-for-byte passthrough; `PROXY_BLOCK_RETRY=0` disables the retry ladder; `PROXY_SYNTHETIC_SYSTEM` is off by default (synthesizing a system message changes prompt semantics).
- Blocked requests (400/11128) produce no generation, so retries cost no credits; non-11128 400s are never retried.
- No model-list endpoint upstream: model names come only from response echoes; no startup probe (would spend credits).
- `/health` is intentionally unauthenticated and leaks no repo identity.
- `UPSTREAM_OVERRIDE` is a test-only hook; production upstream is `https://api.cnb.cool/<repo>/-/ai/chat/completions`.
- Anthropic request side drops `thinking` blocks (no upstream equivalent); response side maps `reasoning_content` back to thinking blocks. Unknown block types become placeholders to preserve ordering.
- Reasoning/thinking triggers (`reasoning_effort`, `thinking`, etc.) are stripped on the way out: the upstream thinking variant counts reasoning against `max_tokens` and can return empty content.

## 5. Deployment & keepalive

- `.cnb.yml`: `main:` crontab every 5 min uses a fresh short-lived `CNB_TOKEN` to ensure the workspace is running, with optional fixed-domain probing and fake-death recovery. `$: vscode` runs the workspace (`runner.cpus: 2`, `keepAliveTimeout: 18h`) and calls `deploy/start.sh`.
- Cron dormancy: most CI platforms pause crons after days without commits; `deploy/cnb-watchdog.sh` is the external fallback watchdog.
- `deploy/start.sh`: copies `src/*.mjs` to `/workspace/proxy` (or `PROXY_RUN_DIR`), kills any old instance, starts `node server.mjs`, self-checks `/health` and `/v1/models`, prints `PROXY_URI`, and POSTs it to `REGISTER_URL` with `X-Reg-Token: REG_TOKEN` (retries 3×, non-fatal failure). Self-check fails the build after ~10 s.
- Fixed-domain relay: `deploy/cnb-register.py` on a VPS (nginx + systemd) rewrites the nginx upstream map and reloads; see `docs/DEPLOY.md`. Relay holds no long-lived CNB token.
- A workspace restart changes the subdomain but also re-runs `start.sh`, so self-registration closes the loop automatically.

## 6. Configuration surface

Required: `PROXY_KEY`, `CNB_TOKEN` (pipeline-injected), plus `CNB_REPO_SLUG`/`CNB_BUILD_REPO` for the upstream URL.

Optional (defaults): `PROXY_PORT=9001`, `PROXY_MODELS` (fallback list), `PROXY_MODELS_STATE=models-state.json`, `PROXY_UPSTREAM_TIMEOUT_MS=15000`, `PROXY_IDLE_TIMEOUT_MS=300000`, `PROXY_NEUTRALIZE=1`, `PROXY_NEUTRALIZE_AGGRESSIVE=0`, `PROXY_ENSURE_SYSTEM=1`, `PROXY_SYNTHETIC_SYSTEM=0`, `PROXY_BLOCK_RETRY=1`, `REGISTER_URL`, `REG_TOKEN`, `ADMIN_KEY` (unset = admin API disabled), `CONSOLE_STATE_PATH=console-state.json`.

Full descriptions live in `README.md` (Configuration table), `.env.example`, and `docs/SETUP.md`. Numeric timeouts must be positive finite numbers — `config.mjs` fails fast on `NaN` (which would otherwise become a 0 ms timeout).

## 7. Tests (do not run — reference only)

`test/` holds `node:test` suites: `anthropic.test.mjs`, `models.test.mjs`, `neutralize.test.mjs`, `proxy.test.mjs`, `quota.test.mjs`, `usage.test.mjs`. They use a local mock upstream through `UPSTREAM_OVERRIDE` and never call the real API (`docs/DESIGN.md` §5). `npm test` maps to `node --test`; `npm run quota` runs `bin/cnb2api-quota.mjs` against the official charge API (external — do not run under static-only verification).
