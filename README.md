# BugDrill

Overnight mutation testing powered by two cooperating agents built on **Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`).

- **Agent 1 (`scout`)**: Scans the target directory and lists deterministic mutation testing work items.
- **Agent 2 (`writer`)**: Processes one work item at a time and records its test summary and suggested Vitest assertion.
- **Crash-safe persistence**: Progress is written atomically after every single step to `runs/progress.json`, and Omega workflow checkpoints are saved synchronously (`durability: "sync"`) to `runs/workflow-checkpoint.json`. Restarting resumes from the last saved step and never redoes finished work.
- **Timestamped step log**: Every step, checkpoint, skipped item, and error is appended as ISO-8601 JSON Lines in `runs/bugdrill-<runId>.log.jsonl` with automatic secret redaction.
- **Nightly scheduling**: Backed by SQLite (`runs/nightly.sqlite`) using Omega's `SqliteDurableRunStore`, `DurableRunController`, `DurableRunDueTaskScheduler`, `DurableRunWorker`, and `runDueOmegaDurableTaskSchedules` so repeated ticks never queue the same epoch twice.

## Requirements

- Node.js `>= 22.18.0` (ESM, `"type": "module"`)
- npm

## Setup

1. Install dependencies:

   ```bash
   npm install
   ```

2. Copy `.env.example` to `.env` and fill in the API key matching your configured `OMEGA_MODEL`:

   ```bash
   cp .env.example .env
   ```

   Environment variables:
   - `OMEGA_MODEL`: Model identifier in `provider:model` format (default: `openai:gpt-4o-mini`).
   - `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `GEMINI_API_KEY`: Provider API key (never committed).
   - `BUGDRILL_TARGET_REPO_DIR`: Target repository directory scanned by Scout (default: `./examples/sample-lib`).
   - `BUGDRILL_RUNS_DIR`: Directory for progress state, checkpoints, SQLite queue, and logs (default: `./runs`, gitignored).
   - `BUGDRILL_SCHEDULE_FILE`: Path to schedule JSON (default: `./nightly.schedule.json`).

3. Build and test:

   ```bash
   npm run typecheck
   npm run build
   npm test
   ```

## Usage

Run the full Scout -> Writer workflow (resuming automatically from `runs/progress.json` if present):

```bash
npm run run:once
```

Check saved progress:

```bash
node dist/cli.js status
```

Run only Scout:

```bash
npm run run:scout
```

Start fresh (ignoring saved progress):

```bash
node dist/cli.js run --fresh
```

Run one idempotent nightly scheduler tick:

```bash
npm run run:tick
```

## Project Rules

See `AGENTS.md`:

- Only install `@future-agi/omega-core`, `@future-agi/omega-sdk`, and `@future-agi/omega-memory` from npm. Never install anything from the `@omega` scope.
- Reference `github.com/future-agi/omega`, especially `examples/cookbook/39-crash-safe-workflow` and `examples/cookbook/41-nightly-scheduled-agent`.
- Never commit secrets; load keys from environment variables.

## SonarQube

`sonar-project.properties` is configured for `src/` and `tests/` with strict TypeScript checking enabled in `tsconfig.json`.

## Built with

Tirion wrote the code for this project.

## License

Apache-2.0 — see `LICENSE`.
