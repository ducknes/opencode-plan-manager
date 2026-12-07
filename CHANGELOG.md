# Changelog

## 0.1.0-alpha.1

- First standalone release of the OpenCode 2.4.5 server and TUI plugin.
- Browse, start, inspect, pause, and resume Markdown implementations with persistent native TODO progress and recorded shell verification.
- Configure the plan and index directories independently. Keep completed plans and their indexes by disabling automatic cleanup.
- Recover interrupted cleanup without deleting changed plans or following symlinks. Use kernel-backed locks on macOS and Linux.
- Add isolated runtime tests, local install and uninstall scripts, and an npm package build.
