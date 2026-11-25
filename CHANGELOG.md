# Changelog

All notable changes to this package are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-11-25

First release under the package name `pi-goal-delegate`. It replaces
`goal-handoff`: the primitive did not change, the lifecycle around it did.

### Added

- `delegate_start`, `delegate_await`, and `delegate_cancel` tools, plus the
  `/delegate` command.
- A detached supervisor that owns the child output, so a run survives `/reload`
  and a `workspace` run survives Pi itself.
- Claims, coalesced completion messages, and a completion that never arrives
  twice.
- A cancellation ladder with a verified process-tree fence: tag, descendant walk,
  and owned process group, each pid re-read before it is signalled.
- Retention for run records, bounded by age and count
  (`PI_DELEGATE_RETENTION_DAYS`, `PI_DELEGATE_MAX_RUNS`).
- A `delegate` skill for choosing goals, writing `doneWhen`, fanning out through
  codemode, and reading outcomes.
- Static type checking (`tsconfig.json`, `pnpm run typecheck`) and a test suite
  covering the command, the worker circuit breakers, retention, session
  isolation, and the supervisor's exit.

### Fixed

- Workspace adoption is directory-scoped. A session started in another project
  no longer claims delegations that belong to it.
- The in-process registry is keyed by session. A session switch no longer carries
  another session's handles, claims, or completion messages.
- The supervisor exits with a status code instead of signalling `SIGKILL` to
  itself, and a capped stream is recorded per stream rather than last-writer-wins.
- The child's no-progress rule now ends the run after two identical idle turns,
  as documented, instead of three.
- `/delegate` matches the tools: prefix resolution for `cancel`, an `--isolated`
  flag, `--cwd` resolved against the session directory, and the same
  `maxTurns`/`timeoutMinutes` limits as the tool schema.
- The end-to-end suite resolves Pi's host packages from the project's own
  dependencies before falling back to a managed runtime, so a clean clone runs
  with no configuration.

[0.1.0]: https://github.com/Zhuocheng-Lang/pi-goal-delegate/releases/tag/v0.1.0
