# Changelog

All notable changes to this package are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Security

- A run id is validated before it is joined to the record root. A value from the
  model or a command line can no longer name a path outside
  `PI_DELEGATE_HOME`.
- Run directories are created `0700` and their records written `0600`. The
  record holds the goal, the context note, and the child's full output.
- `PI_DELEGATE_ENV_DROP` names variables that must not reach the child. The
  environment is still inherited by default, because a provider key in it is how
  the child authenticates.

### Fixed

- The child's circuit breakers are no longer reset at every turn boundary. One
  identical failing call per turn is the usual shape of a stuck goal loop, and it
  was exempt from both the consecutive-error rule and the repeated-call rule.
- A repeated call is compared on canonicalised input, so the same call with its
  keys in a different order is the same call.
- A settle is delivered to the session that started the run. While another
  session is active it waits there and is reported when that session comes back,
  instead of waking the wrong conversation.
- Adoption records the new owner, so a second session opened in the same
  directory does not adopt the same run a second time.
- A run is registered with its registry at admission, so it appears in the
  footer and can be cancelled while the bounded inline wait is still open.
- The inline wait clears its timer when the run settles first, and the watcher no
  longer runs overlapping polls on a large log.
- A supervisor that dies without sealing its exit record is caught even where
  procfs is unavailable, and the identity wait is skipped there instead of paid
  for.
- `delegate_cancel` honours `graceMs`. The ladder always ran its default three
  seconds, so a caller asking for an immediate fence waited anyway.
- The status footer counts concurrent runs. It returned the first run for any
  number of live runs, which made the `N running` branch unreachable.

### Changed

- `delegate_await` waits on the settle itself instead of polling every 100ms.
- `/delegate log` reads the last 64 KiB of the child log rather than the whole
  file.
- The supervisor's fd 3 carries no in-band protocol: EOF is the owner's death,
  and the unused `release` line is gone.

### Added

- Tests for the paths that had none: the supervisor's owner watch, live
  workspace re-adoption, both wall-clock deadlines, a supervisor killed from
  outside, a child that exits without a verdict, the child-side recursion guard,
  every `delegate_await` mode, and the `/delegate` TUI and print paths.
- `tests/support.mjs`: temporary directories that are removed, an environment
  restored after every test, and condition-based waits in place of fixed sleeps.
  `pnpm test` runs the files in parallel again, in about a quarter of the time.
- `tsconfig.tests.json` type-checks the suites, so a test that calls an API with
  a field that no longer exists fails `pnpm run typecheck`.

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
