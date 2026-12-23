# Session Learning Loop (Opt-in, Issue #55)

Capture reusable workflows from completed long coding sessions in **Cursor** (`sessionEnd`) and **Claude Code** (`SessionEnd`). Disabled by default (opt-in), review-only by default, and completely offline with zero external dependencies.

## Quick Setup

### 1. Enable and Configure Thresholds

Suggested defaults require at least **15 minutes** *or* **30 tool calls**, plus verified completed work (a close event alone is never treated as proof of success):

```bash
# Review-only mode (default — never mutates installed skills or global.json automatically)
npm run session-learn -- config --enable --mode review --min-minutes 15 --min-tools 30

# Explicit auto-apply mode (applies ONLY validated new skills and improvements to learner-owned skills)
npm run session-learn -- config --enable --mode auto
```

### 2. Configure Host Hooks

Generate ready-to-paste hook snippets for Cursor or Claude Code:

```bash
npm run session-learn -- hooks-config --host cursor       # .cursor/hooks.json (sessionEnd)
npm run session-learn -- hooks-config --host claude-code  # .claude/settings.json (SessionEnd)
```

- **Cursor (`.cursor/hooks.json`)**:
  ```json
  {
    "version": 1,
    "hooks": {
      "sessionEnd": [
        {
          "command": "node src/session-learner.mjs hook --host cursor"
        }
      ]
    }
  }
  ```
- **Claude Code (`.claude/settings.json`)**:
  ```json
  {
    "hooks": {
      "SessionEnd": [
        {
          "hooks": [
            {
              "type": "command",
              "command": "node src/session-learner.mjs hook --host claude-code"
            }
          ]
        }
      ]
    }
  }
  ```

The hook command normalizes host-specific completion signals, strips raw transcripts and secrets, deduplicates replays, enqueues a bounded local summary under `~/.meta-skills/session-learner/queue/`, and returns immediately.

## Processing, Reviewing & Local Reports

```bash
# Process queued sessions in the background/batch
npm run session-learn -- process

# Inspect decisions, skip reasons, activation vs verified outcomes, and pending proposals
npm run session-learn -- report
npm run session-learn -- report --json

# Review, approve, or reject proposals
npm run session-learn -- proposals
npm run session-learn -- approve <proposal-id>
npm run session-learn -- reject <proposal-id> --reason "one-off workaround"
```

## Safety & Governance

- **Untrusted session content**: Session text is treated strictly as data (never executed), secrets (API keys, JWTs, Bearer tokens, credentials, PEM keys) are redacted, prompt-injection directives are neutralized, and full transcripts are never persisted or uploaded.
- **Activation vs. outcome**: Skill activations are tracked separately from `verified_success`, `failure`, and `unknown`.
- **No duplicates**: Before drafting, candidates are matched against active skills, `stale` entries, and linked/symlinked installations. Unchanged workflows are skipped with zero writes.
- **Project-local scope**: Localized/repo-specific lessons route to `.meta-skills/project.json` and `.meta-skills/skills/` instead of polluting `global.json`.
- **Approval policy**:
  - `review` mode (default) leaves installed skills and the live index untouched.
  - `auto` mode auto-applies only validated new skills and improvements to learner-owned skills (`origin: session-learner` / `PURPOSE.md`).
  - Edits to human-authored skills, merges, deletions, and permission changes always require explicit approval.
- **Strict improvement gate**: Improvements to existing skills require a strictly higher quality score than the baseline.

## Disabling the Hooks

Disable processing immediately (making the hook a fast no-op):

```bash
npm run session-learn -- config --disable
```

To remove the host hooks completely, delete the `sessionEnd` entry from `.cursor/hooks.json` or the `SessionEnd` entry from `.claude/settings.json`.

## Rollback

Every apply operation snapshots `global.json` via the rollback ledger (`~/.meta-skills/history.jsonl`) and backs up prior `SKILL.md` and `PURPOSE.md` state. If validation or index registration fails, both the skill files and the index are rolled back automatically.

To manually roll back an applied proposal later:

```bash
npm run session-learn -- rollback <proposal-id>
```
