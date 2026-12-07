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

Defaults are `~/.opencode/plan` for Markdown plans, `~/.opencode/todo` for progress, and `autoCleanup: true`. Values refer to the machine running the OpenCode **server**; create the plans directory and keep both directories under your account’s control. Paths must be absolute and cannot pass through symlinks. Spaces and Unicode are supported on the tested POSIX platforms.

For custom settings, replace the installer’s string entry with an object using the **same** package path. With the default config location, an example `opencode.jsonc` fragment is:

```jsonc
{
  "experimental": { "todo": true, "full_codemode": false },
  "plugins": [{
    "package": "./local-plugins/plan-manager",
    "options": {
      "plansDirectory": "/path/to/saved plans",
      "indexesDirectory": "/path/to/saved todos",
      "autoCleanup": false
    }
  }]
}
```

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
| `/implement` | Search for a saved plan and start or resume it. Existing indexes appear first. |
| `/plans` | Browse plans and view any saved status without starting work. |
| `/plan-status` | Inspect tasks, checkout, blockers, and verification results. |
| `/plan-pause` | Interrupt the current implementation from its Build session and retain progress. |

```mermaid
flowchart TD
    A["Select a Markdown plan"] --> B["Start a Build session"]
    B --> C["Create or restore native TODOs"]
    C --> D["Implement the next task"]
    D --> E{"Task checks pass?"}
    E -- No --> D
    E -- Yes --> F{"More tasks?"}
    F -- Yes --> D
    F -- No --> G["Pass final checks and finish the turn"]
    G --> H{"Automatic cleanup enabled?"}
    H -- Yes --> I["Remove the plan and index"]
    H -- No --> J["Keep plan and completed index"]
    D -- Pause or restart --> K["Keep persistent progress"]
    K -- Resume --> B
```

### Persistent TODOs and recovery

`plan-manager-<sha256-of-absolute-plan-path>.json` is an atomic, versioned TODO index. It records the Markdown content hash, canonical project/worktree paths, Git branch or detached commit, task order and status, verification commands and their exit codes, blockers, and session IDs. It stays on the server filesystem. The actual plan text and recovery context are sent to the configured model when implementing; use plans you trust and a provider appropriate for their contents.

Native TODOs are experimental in OpenCode v2.4.5. The sidebar reads successful native `todowrite` calls from the session history. Plan Manager waits for that call to write the full list on start or replay the saved list on resume. The model must then update the whole list in order. Verification uses foreground shell calls starting with `# plan-check` followed by a newline. Failed checks must pass on retry; the plugin records results and ordering, while the model chooses what to test.

Run `/implement` again in the original checkout. A new Build session restores the TODOs and requires fresh verification before further edits to an interrupted task. The same plan cannot run concurrently; the kernel releases the lock if its owner exits. Empty `.lock` files may remain and do not indicate an active run.

### Cleanup

Automatic cleanup requires all tasks verified, passing final checks, no open blockers, a successful turn, and unchanged plan contents. The plugin removes only the matching Markdown file and its own index. If the process stops after unlinking the plan, the remaining index serves as the journal; select it again in `/implement` to finish. Invalid indexes, symlinks and changed files stop cleanup. With `autoCleanup: false`, new completed indexes are retained, and pending cleanup journals are left alone.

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
