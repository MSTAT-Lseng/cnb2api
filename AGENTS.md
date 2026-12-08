# AGENTS.md

Collaboration rules for this repository:

1. Only implement features or tasks explicitly requested by the user. Do not add functionality the user did not ask for. Prefer writing a placeholder over implementing unspecified details.
2. If anything is uncertain, ambiguous, or open to multiple interpretations, ask the user for clarification before proceeding. Do not make assumptions or decide on your own.
3. Static verification only (e.g. reading code, type checking, static analysis, build checks). Do not run dynamic verification that executes the program or accesses external services.
4. Always write documentation in English.
5. Keep this file under 200 lines and include only the most essential content. Put extended details in the `docs/` directory and read them on demand.
6. When updating code, also update the corresponding documentation.
7. Always obtain explicit user confirmation before committing to git.
8. Write git commit messages in English.
9. Reply to the user in Chinese.

## Project quick facts

- Zero npm dependencies; Node.js 22+ only. Never add packages or a build step.
- Tests live in `test/` (`node:test`, mock upstream via `UPSTREAM_OVERRIDE`). Do not run them — static review only, see rule 3.
- Entry point: `src/server.mjs` (`npm start`). Workspace boot/self-registration: `deploy/start.sh`.
- Invariants: fail-fast on missing `PROXY_KEY`/`CNB_TOKEN`; `src/neutralize.mjs` is the single outbound chokepoint shared by both protocol stacks; never insert zero-width characters into file-path contexts; do not synthesize a system message by default.
- Console layer (`/v1/admin/*` + per-key auth/stats) is described in [docs/CONSOLE.md](docs/CONSOLE.md).
- Details: [docs/DESIGN.md](docs/DESIGN.md) for architecture; [docs/AGENT_NOTES.md](docs/AGENT_NOTES.md) for the current module/route map and invariants.
