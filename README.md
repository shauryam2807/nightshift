# BugDrill

Plant tiny fake bugs with mutation testing, measure which ones your tests miss, and hand each surviving gap to **Tirion** to write a regression test.

## What BugDrill does

1. **Scout**: scans a target repo and deterministically generates small source mutations.
2. **Mutation test run**: applies each mutant and runs the configured test command.
3. **Writer (Tirion)**: for every **SURVIVED** mutant, writes a prompt under `runs/tasks/<mutantId>.md`, runs headless **Tirion**, and persists the generated regression test path and Tirion metadata.
4. **Crash-safe resume**: progress is persisted after each step so a restarted run continues where it left off.

## Architecture

- **Omega Scout + Writer agents** (built on `@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`)
- **Tirion headless client** (`src/tools/tirion.ts`) to generate one new test file per surviving mutant
- **Crash-safe progress** in `runs/progress.json` (atomically written after each step)
- **Workflow checkpoints** using Omega durability (`durability: "sync"`)
- **JSONL step logs** via `RunLogger` into `runs/bugdrill-<runId>.log.jsonl`

## SonarQube Cloud (quality gate on main)

The GitHub Actions CI workflow runs tests and then triggers a SonarQube Cloud scan:

- CI workflow file: `.github/workflows/ci.yml`
- Sonar scanning happens in the **“SonarQube Cloud scan”** step.

Whether this **blocks merges on `main`** depends on how your SonarQube Cloud quality gate is wired into GitHub branch/PR checks.

## Quick start

1. Install dependencies:

   ```bash
   npm install
   ```

2. Configure environment variables:

   ```bash
   cp .env.example .env
   ```

   Set:
   - `OMEGA_MODEL` (provider/model identifier)
   - One of `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `GEMINI_API_KEY`

   Optional:
   - `BUGDRILL_TARGET_DIR`
   - `BUGDRILL_RUNS_DIR`
   - `BUGDRILL_SCHEDULE_FILE`
   - Tirion overrides:
     - `BUGDRILL_TIRION_PROVIDER` (default: `github_copilot`)
     - `BUGDRILL_TIRION_MODEL` (default: `gpt-5.4-nano`)
     - `BUGDRILL_TIRION_BIN` (Tirion executable; default: `tirion`)

3. Typecheck + test:

   ```bash
   npm run typecheck
   npm run test
   ```

4. Build + run the overnight workflow:

   ```bash
   npm run build
   npm run run:once
   ```

## Crash/resume design (and its test)

BugDrill maintains a persistent `progress.json` and uses a `pendingMutation` marker:

- Before editing a file, it writes a crash-safety marker into `progress.json`.
- On startup, it calls `restorePendingMutantIfAny(...)` to undo any partially-applied mutation and then clears the marker.
- Writer work is tracked via `completedItemIds` and per-mutant outcomes, so a restart skips finished writer items.

Tests covering this behavior:

- **Restore correctness after a simulated crash**: `tests/workflow.test.ts` ("restores files after a simulated crash between apply and restore")
- **Writer crash-resume without redoing finished work**: `tests/workflow.test.ts` ("crash-resumes after the first Writer item without redoing finished work")

## Status

**Works today**

- Mutation scanning and mutation test execution (Scout)
- Writer handling of **SURVIVED** mutants by delegating to headless **Tirion**
- Crash-safe resume based on persisted `progress.json`
- JSONL step logging (`runs/bugdrill-<runId>.log.jsonl`)
- CI SonarQube Cloud scanning after tests

**Planned**

- Prover: validate generated tests before accepting them
- Enforce SonarQube quality gate results for PRs (so PR checks can reliably block bad changes)
- Supervisor / chaos: improve long-run operational robustness
- Morning report: consolidate run health + results for the day

## Built with Tirion

- **Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`)
- **Tirion** (headless generation for each surviving mutant)
- **SonarQube Cloud** (CI scan)
- **GitHub Actions** (CI workflow + SonarQube scan)
- **Vitest** (test execution + unit tests)
- **Claude** (planning and review)

## License

Apache-2.0 — see `LICENSE`.
