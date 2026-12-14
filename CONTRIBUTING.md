# Contributing

Use Node.js 24+, npm, Git 2.31+, and OpenCode 2.4.5 to run the full suite.

```sh
npm ci --ignore-scripts
npm run check
npm test
npm run build
npm run check:package
npm run test:runtime
```

- `src/server.ts` registers hooks and owns implementation sessions. `src/tui.ts` owns the six slash commands (`/implement`, `/plans`, `/plan-status`, `/plan-pause`, `/plan-delete`, `/plan-settings`); `src/rpc.ts` connects the two.
- `src/workflow.ts` enforces ordered, verified TODO transitions. `src/store.ts` owns Git identity, filesystem persistence, locks and cleanup.
- The runtime test launches OpenCode with isolated homes and a scripted local provider. It never reads your OpenCode credentials. Use synthetic plans and indexes for additional fixtures.
- Report reproducible bugs with the plugin version, OpenCode version, OS and architecture. Redact config, paths, transcripts and secrets; do not attach production plans or indexes.

## Releasing

1. Update the version in `package.json` and `package-lock.json` together and document changes in `CHANGELOG.md`. Review compatibility against the pinned OpenCode SDK.
2. Run the full checks and `npm pack --dry-run`. Review the tracked files and package inventory; use a fresh checkout for the release check.
3. Merge to `main` after CI passes. Tag the release commit `v<version>`, push that tag without force, and create a GitHub Release. Use `--prerelease` for alpha/beta releases.

Registry and extension-directory releases are separate. Resolve npm name ownership or agree on a different name before publishing; verify the packed install and the target catalog's current submission requirements.
