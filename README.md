# OpenCode Plan Manager

**Plan once. Implement anywhere. Never lose progress.**

[Русский](README.ru.md) · [Releases](https://github.com/ducknes/opencode-plan-manager/releases) · [Contributing](CONTRIBUTING.md)

[![CI](https://github.com/ducknes/opencode-plan-manager/actions/workflows/ci.yml/badge.svg)](https://github.com/ducknes/opencode-plan-manager/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Run saved Markdown plans in OpenCode’s standard Build agent. If a turn ends or the server restarts midway, resume from another session in the original checkout. The tasks and their verification results live outside the conversation, so you can pick up without asking the model to reconstruct your progress.

- Search saved plans and inspect their progress, checks, and blockers in the TUI.
- Break a plan into an ordered native TODO list. Record actual shell exit codes before completing tasks.
- Pause and restore work across sessions. Refuse to resume against changed Markdown or a different checkout.
- Recover interrupted cleanup, or keep verified plans and TODO indexes for reference.

![The Saved plans dialog in the OpenCode TUI](assets/plan-picker.png)

*Captured in OpenCode v2.4.5 with two synthetic plans.*

## Requirements

| Component | Requirement |
| --- | --- |
| OpenCode | **v2.4.5** is the minimum and only verified version. The server and TUI SDKs are version-sensitive. |
| Platform | macOS with `lockf` and `shasum`, or Linux with util-linux `flock`, `/proc`, and `sha256sum`. Windows runtime and installer are unsupported. |
| Tools | Git 2.31+ on `PATH` (also used to identify non-Git directories). Node.js 24+ and npm for the installer and development. |
| OpenCode model | A model that supports tool calls. Set `experimental.todo: true`; use direct tools with `experimental.full_codemode` off. |

## Install

From a release checkout, with OpenCode v2.4.5 on `PATH`:

```sh
git clone --branch v0.1.0-alpha.1 https://github.com/ducknes/opencode-plan-manager.git
cd opencode-plan-manager
npm ci --ignore-scripts
npm run build
./install.sh
```

The script backs up changed global `opencode.json(c)` files, installs the server and TUI parts in `local-plugins/plan-manager` under the OpenCode config directory, and enables native TODOs if unset. It respects `XDG_CONFIG_HOME`, leaves `cli.json` alone, and refuses to overwrite a different copy or an explicitly disabled TODO setting. For an older script-managed copy, use that version’s uninstaller before installing this one. Run `/reload` if OpenCode hasn't picked up the change.

The release is distributed through GitHub. The `opencode-plan-manager` name on npm belongs to an unrelated project.

### Configure storage and cleanup

Defaults are `~/.opencode/plan` for Markdown plans, `~/.opencode/todo` for progress, and `autoCleanup: false` (completed Markdown plans and TODO indexes are **retained by default** until you delete them with `/plan-delete`). Values refer to the machine running the OpenCode **server**; create the plans directory and keep both directories under your account’s control. Paths must be absolute and cannot pass through symlinks. Spaces and Unicode are supported on the tested POSIX platforms.

For custom settings, replace the installer’s string entry with an object using the **same** package path. With the default config location, an example `opencode.jsonc` fragment is:

```jsonc
{
  "experimental": { "todo": true, "full_codemode": false },
  "plugins": [{
    "package": "./local-plugins/plan-manager",
    "options": {
      "plansDirectory": "/path/to/saved plans",
      "indexesDirectory": "/path/to/saved todos",
      "autoCleanup": true
    }
  }]
}
```

You can also toggle auto-cleanup per project directly in the TUI with `/plan-settings` (or from the command palette) without `/reload` or editing `opencode.json(c)`. Changing or resetting the setting applies on the next successful completion commit and never deletes already retained `completed` plans or alters pending `cleanup` journals.

For script-managed installs, preserve the exact absolute `package` value the installer wrote so `./uninstall.sh` can recognize it. For a manual install, `package` can point directly to a checkout after `npm ci` and `npm run build`; register it once in server config. The server loads the TUI export too.

## Use

Save a UTF-8 Markdown file such as `greeting.md` in the plans directory. For example:

```markdown
# Add a greeting

Create `greeting.txt` containing one line: `Hello, world!`.
Verify the complete contents and confirm the project tests still pass, if present.
```

Open OpenCode in the project you want to change and enter `/implement`. Select **greeting**; the plugin opens a Build session and supplies the full plan. The model creates the native TODO list before implementation tools are allowed.

| Command | Action |
| --- | --- |
| `/implement` | Search for a saved plan and start or resume it. Retained `completed` plans appear last. |
| `/plans` | Browse plans and view any saved status without starting work. |
| `/plan-status` | Inspect tasks, checkout, blockers, verification results, and cleanup retries. |
| `/plan-pause` | Interrupt the current implementation from its Build session and retain progress. |
| `/plan-delete` | Search and explicitly delete one `completed` plan or retry one pending `cleanup` after confirmation. |
| `/plan-settings` | View, toggle, or reset per-project `autoCleanup` in the TUI without `/reload`. |

```mermaid
flowchart TD
    A["Select a Markdown plan"] --> B["Start a Build session"]
    B --> C["Create or restore native TODOs"]
    C --> D["Implement the next task"]
    D --> E{"Task checks pass?"}
    E -- No --> D
    E -- Yes --> F{"More tasks?"}
    F -- Yes --> D
    F -- No --> G["Pass final checks, call finish, and end the turn"]
    G --> H["Resolve project autoCleanup once, commit result, release session to Build"]
    H --> I{"Project autoCleanup enabled?"}
    I -- No default --> K["Keep immutable completed index and plan (delete later via /plan-delete)"]
    I -- Yes --> J["Remove plan and index (or defer/retry up to 3 times on error)"]
    H --> L["Continue normal Build edits in the same session"]
    D -- Stop/Esc or input/decision blocker --> M["Save progress and reason; reply in same session to continue"]
    D -- /plan-pause or restart --> N["Save progress; resume via /implement (or reply after technical interruption)"]
```

### After completion: continuing in normal Build

Once all tasks and final checks pass, `plan_checkpoint finish` is accepted, the turn succeeds, and the verified result is durably saved, Plan Manager immediately releases **that** session back to normal OpenCode Build — regardless of whether `autoCleanup` is `true` or `false`:

- Continue in the same conversation with full history, normal OpenCode permissions, and direct `write`, `edit`, `shell`, and native `todowrite` tools — without `Plan is paused`, `/implement`, a new session, or a summary.
- When `autoCleanup` is `false` (the default) and keeps the plan and index, the saved `completed` index remains an immutable historical record. Follow-up edits, new native TODOs, and `# plan-check` commands do not modify it. Selecting the completed plan in `/implement` only reports completion without starting a new session, and `/plan-pause` in that session reports no active plan while leaving Build available.
- When `autoCleanup` is `true` or `/plan-delete` removes the plan and index, the release persists across restarts in session metadata (without recreating deleted files).

### Project settings (`/plan-settings`)

Run `/plan-settings` (or open **Configure Plan Manager settings** from the TUI command palette) at any time — no active plan is required. The dialog shows the canonical project, current `autoCleanup` mode, and its source:

1. **TUI project choice** (highest priority) — persisted on the OpenCode server per canonical project (shared across linked Git worktrees, isolated per non-Git directory). Survives restarts and is visible across TUI clients without editing `opencode.json(c)`.
2. **`opencode.json(c)` config** — used when no TUI project choice is stored (or after selecting **Use configuration**).
3. **Default (`false`)** — used when neither TUI choice nor config option is set.

- Turning auto-cleanup **on** from **off** (including **Use configuration** when config has `autoCleanup: true`) always warns about the project and permanent deletion of both the Markdown plan and TODO index on future completions, and requires explicit confirmation. Canceling or pressing `Esc` leaves the previous value and source unchanged.
- Changes take effect on the next completion commit without `/reload` and never delete or modify existing `completed` plans or pending `cleanup` journals.

### Explicit deletion (`/plan-delete`), cleanup, and retries

Run `/plan-delete` to search and delete one retained `completed` plan (or retry one pending `cleanup` journal). Unfinished plans (new, running, paused, interrupted, awaiting input/decision) cannot be deleted.

- **Worktree scope**: Deleting or retrying cleanup requires the original canonical project and worktree (or original canonical directory outside Git). Switching or deleting the Git branch after a merge, or being on a detached HEAD, is allowed. Resuming or finalizing an active plan still requires the exact original branch/commit and unchanged Markdown.
- **Informed confirmation**: Before deleting, `/plan-delete` displays the plan name, exact server paths of the files to delete, the loss of saved progress/checks, and confirmation that your OpenCode session and Build access remain intact. If Markdown is already missing, it offers to delete only the remaining index; if both files are already gone, it shows a single Close action. Closing or pressing `Esc` changes nothing and spends no retries.
- **Modified Markdown exception**: Automatic cleanup and regular retries (from notifications, `/implement`, or the `cleanup` RPC) always stop if the Markdown file changed after completion. Only `/plan-delete` can delete an edited regular Markdown file — after an explicit warning about losing subsequent edits and one-time confirmation bound to that exact file version. Any further edit invalidates the confirmation and requires a new review; the original verified `planHash` in the index is never overwritten.
- **Cleanup failures do not block Build**: Implementation success is reported separately from cleanup warnings. You can edit immediately in Build and either defer cleanup or explicitly retry it from the warning prompt, `/implement`, or `/plan-delete`.
- **Up to 3 explicit retries**: The initial automatic or confirmed manual deletion attempt does not count toward the 3 user-initiated retries (shared across all retry paths and restarts). Closing a prompt, viewing status, or restarting never consumes a retry. After 3 failed retries (`cleanup exhausted`), further retries are disabled and Plan Manager lists the remaining files for manual verification.
- **Tampered or unsafe targets**: If a symlink, unsafe storage directory, corrupted/foreign index, or unexpected file swap is detected, cleanup stops immediately with a specific warning and cannot be bypassed by confirmation.

### Persistent TODOs and index compatibility

`plan-manager-<sha256-of-absolute-plan-path>.json` is an atomic, versioned TODO index (schema v2). It records the Markdown content hash, canonical project/worktree paths, Git branch or detached commit, task order and status, verification commands and their exit codes, blockers, stop reason and diagnostic detail, cleanup retry count, and session IDs. It stays on the server filesystem. The actual plan text and recovery context are sent to the configured model when implementing; use plans you trust and a provider appropriate for their contents.

**Index compatibility and rollback:** Version 2 reads existing version 1 indexes (`running`, `paused`, `cleanup`, `completed`) without rewriting them on inspection, preserving tasks, checks, blockers, and session IDs. Upgrading to version 2 happens atomically on the next save under the plan lock. Legacy `paused` indexes remain protected until explicitly resumed; legacy `running` indexes whose owner is gone recover as interrupted; legacy `completed` and `cleanup` indexes are checked against `lastSessionID`, and legacy `cleanup` journals start with all 3 explicit retries available. Older plugin versions only understand schema v1: before rolling back, stop active runs and keep the v2 indexes intact (do not downgrade them or run cleanup with an older version; reinstall a v2-compatible plugin to continue them).

Native TODOs are experimental in OpenCode v2.4.5. The sidebar reads successful native `todowrite` calls from the session history. Plan Manager waits for that call to write the full list on start or replay the saved list on resume. The model must then update the whole list in order. Verification uses foreground shell calls starting with `# plan-check` followed by a newline. Failed checks must pass on retry; the plugin records results and ordering, while the model chooses what to test.

### Stop/Esc, waiting states, `/plan-pause`, and recovery

Plan Manager records why a run stopped and shows it with progress in `/implement` and `/plan-status`:

- **Stop/Esc (`awaiting_input`)**: Safely stops the current attempt and saves progress. Reply in the same session to adjust and continue without `/implement`; the interrupted task is revalidated before new edits.
- **Waiting for input or decision (`awaiting_input` / `awaiting_decision`)**: When a blocker requires external access (e.g. VPN) or a user choice, Plan Manager saves the task and diagnostics and blocks autonomous edits until you reply. After replying to an input blocker, availability is rechecked before continuing.
- **Explicit `/plan-pause` (`paused`)**: Intentionally pauses the run and releases the plan lock. Unmanaged edits remain blocked until you explicitly resume via `/implement`.
- **Technical interruption (`interrupted`)**: Server restart, execution error, or lost owner saves the last durable state. Reopening history via `/resume` does not trigger edits or a second run; continue by replying in that session or by selecting the plan in `/implement` from a new session. Completed steps are never re-run, and the interrupted step requires fresh verification.

Run `/implement` again in the original checkout to resume from a new session. The same plan cannot run concurrently; the kernel releases the lock if its owner exits, and an older session remains protected after another session takes over or completes the plan. Empty `.lock` files may remain and do not indicate an active run.

## Troubleshooting and limits

| Symptom | What to check |
| --- | --- |
| No slash commands | Check OpenCode v2.4.5, a built plugin registered in **server** config, and `/reload`. There is no Desktop UI. |
| No plans listed | Check the server-side plans path and use a regular `.md` file directly in it. |
| Native `todowrite` missing | Enable `experimental.todo` and disable `experimental.full_codemode`. Select a tool-capable model. |
| Resume rejects plan or checkout | Restore the original Markdown and return to the same project, worktree and branch. Save intentionally changed requirements under a new filename. |
| Plan is already running | Pause it from its active session. A leftover lock file is harmless. |
| Cleanup fails | Check for a changed file, symlink or missing directory. Restore the original directory and file before trying again; disable cleanup to retain files. |

Managed sessions use direct tools, without subagents, background shell calls, or Code Mode. Normal OpenCode permissions still apply. The tool hooks are a workflow guard, not a filesystem sandbox; only use private user-controlled storage and review the agent’s changes. There is no hosted sync and no runtime support on Windows.

## Uninstall

Run `./uninstall.sh` from the same release checkout, then use `/reload` if necessary. For a manually registered checkout, remove its `plugins` entry instead. The script preserves saved plans, TODO indexes, config backups, and the shared native TODO setting.

## Develop and test

```sh
npm ci --ignore-scripts
npm run check
npm test
npm run build
npm run check:package
npm run test:runtime
```

The runtime smoke test needs `opencode` v2.4.5 on `PATH`. It launches real OpenCode with isolated config and storage and a scripted local model endpoint; no provider credentials or user configuration are used. See [Contributing](CONTRIBUTING.md) for release checks.
