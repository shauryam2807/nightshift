# AGENTS.md

Rules for every task in BugDrill. Follow these strictly:

- Only install `@future-agi/omega-core`, `@future-agi/omega-sdk`, and `@future-agi/omega-memory` from npm. Never install anything from the `@omega` scope (unrelated third party).
- Use `github.com/future-agi/omega` as the reference, especially `examples/cookbook/39-crash-safe-workflow` and `examples/cookbook/41-nightly-scheduled-agent`. Read the recipe before writing Omega code and use exactly the APIs shown there. Never invent APIs.
- Never commit secrets. Keys come from env vars.
- Before using any Omega API, open its .d.ts under node_modules/@future-agi/ and match the exact signature. Never guess.

## Additional Project Conventions

- Node.js >= 22.18, TypeScript, ESM (`"type": "module"`).
- Write timestamped logs of every step to `runs/` (gitignored).
- Persist agent progress to disk after every step so a restarted process resumes from its last saved step and never redoes finished work.
- Run tests (`vitest`) and type checks before finalizing changes.
- Keep code clean, strictly typed, and passing SonarQube checks (no unused variables, no hardcoded secrets, low cognitive complexity, explicit error handling, safe file path handling).
