# Changelog

All notable changes to this package are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.2] - 2026-12-02

### Changed

- **The release pipeline uses pnpm end to end.** Registry checks and publishing
  use pnpm 12.23's native GitHub OIDC trusted publishing, removing the extra
  global npm 11 installation while preserving public access and Sigstore
  provenance. This release changes no runtime code.

## [0.3.1] - 2026-12-02

The tool surface and the waiting model changed. A caller that passed `wait` or
`inlineSettleMs`, or called `delegate_list`, needs one edit; everything else
keeps working.

### Changed

- **`delegate_start` waits for the outcome by default.** `wait` defaults to
  `true`, and the wait is bounded by the run's own `timeoutMinutes` instead of by
  a separate knob. Every recorded delegation ran longer than 60 seconds (median
  1102 s), so a synchronous caller could never see a result and was pushed into
  cross-turn polling. Inline completion is now the ordinary path in `codemode`,
  in a fan-out, and under `/goal`; `wait: false` is the deliberate background
  opt-in.
- **The wait ceiling is the delegation budget.** `MAX_WAIT_MS` follows
  `MAX_TIMEOUT_MINUTES` (4 hours) instead of 50 seconds, for both the inline
  window and `delegate_status.waitMs`. A `codemode` script accepts
  `timeout_ms` up to 2^31-1, so the old 50-second cap was a limit this package
  invented and then enforced against its own callers.
- **Four tools instead of five.** `delegate_list` folded into
  `delegate_status`, which lists when called with no `runIds` and waits when
  given one. `delegate_start` exposes seven top-level parameters instead of
  eighteen: `goal`, `doneWhen`, `verify`, `context`, `wait`, `worktree`, and
  an `options` object for the budget, model, scope, and resume knobs. The
  declared output schema is a compact projection: the four declarations measure
  8,223 characters on the same metric that measured 20,257 for the five they
  replace.
- **`inlineSettleMs` is gone from the tool schema.** One knob decides the mode,
  and the run's own `timeoutMinutes` decides the ceiling: a call can never wait
  longer than the delegation it waits for. `wait: false` returns the handle as
  soon as the run is admitted; any later wait is
  `delegate_status({ runIds, waitMs })`.
- **`/goal` guidance is unconditional and exact.** When `delegate_start`
  returns a live handle it reads the active goal id from the session and prints
  the `goal_wait` call that pauses Goal mode until `delegate-completion`
  arrives, instead of a paragraph of advice.

### Fixed

- **Trusted publishing uses a capable npm CLI.** The release job installs npm
  11 before publishing. Node 22's bundled npm 10 required an interactive login
  instead of exchanging GitHub's OIDC token, so the first tag stopped at
  `ENEEDAUTH` before any package version was published.
- **A settle is claimed only by an active caller.** `delegate_start` and
  `delegate_status` leave every settle that races an abort on the completion
  channel. A `codemode` hard deadline can discard a nested return value even
  when the child settled during the abort, so redelivery is safer than a lost
  outcome; an active caller still claims the settle it reports.
- **The progress callback cannot read a handle that does not exist yet.**
  `registry.start({ onProgress })` passes the run id to the callback, so the
  callback no longer closes over the `const handle` that `await start()` has not
  assigned. The one real call in the 24 November session crashed Pi with exactly
  that temporal-dead-zone read.
- **A near-miss argument starts the run.** A known option name passed at the top
  level instead of inside `options` is lifted before validation, so `timeoutMinutes`
  is not a schema error.
- **The run-root probe measures the path a start actually uses.** A missing
  root is checked through its nearest existing ancestor, a symlink to a writable
  directory is accepted, and the probe uses a unique exclusive file. Existing
  files are never truncated, and a failed create, write, close or unlink fails
  the check instead of letting a read-only root pass.
- **`/delegate` takes its output sink as a dependency.** The print-mode path wrote
  to `process.stdout` directly, so the command suite had to replace that stream to
  read what it wrote; in a test runner that reports over the same stream, every
  result produced while the replacement was installed vanished. Seven tests ran
  without being reported. `DelegateCommandOptions.write` replaces the module-level
  stream, and no suite patches `process.stdout` any more.

### Added

- **`/delegate doctor`.** One check per line for the parts that fail silently:
  the extension path and package manifest, run-root existence and writability,
  the child launcher, git, live runs, the retention plan, the configured limits,
  the session mode, and the containment mode. The same run-root check runs at
  `session_start` and warns instead of failing days later.
- **A reported retention plan.** `scanRetention()` answers what the next prune
  would remove and why, without deleting anything.
- **`delegate_status` reports the run root** and the record count when the
  session has no runs, so an agent can tell "nothing has run" from "the record
  root moved".
- **`/delegate --wait` and `/delegate --background`** select the mode the command
  otherwise derives from the session: TUI returns a handle, print mode waits.
- `tests/surface.test.mjs`: the four-tool surface, the schema size budget, option
  hoisting, the inline default, the `goal_wait` text, and the `onProgress`
  contract.

[0.3.2]: https://github.com/Zhuocheng-Lang/pi-goal-delegate/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/Zhuocheng-Lang/pi-goal-delegate/compare/v0.2.0...v0.3.1

## [0.2.0] - 2026-12-01

### Added

- **Structured results.** `delegate_start({ resultSchema })` and a third
  `delegate_complete(summary, evidence, result)` argument give a codemode
  orchestrator a validated JSON value instead of prose it has to parse. The value
  is capped at 64,000 characters, and a rejection names the failing instance path
  and the reason, so the repair is one call rather than a guess.
- **An admission audit for that schema.** A `resultSchema` that no value could
  satisfy - an unresolved local `$ref`, a reference into a document this package
  cannot reach, a shape TypeBox cannot evaluate - is refused at `delegate_start`,
  where the caller can still fix the contract, instead of failing every completion
  claim the child has no way to repair.
- **Nested delegation.** `maxDepth` (0-3) and `/delegate --depth` let a child
  decompose its own goal. Depth, spend and deadline attenuate down the tree: one
  `attenuationRefusal` in `contract.ts` answers for every entry point, and a
  child's goal prompt reports the minutes the run actually has rather than the
  minutes its parent asked for.
- **Worktree integration.** A worktree run's outcome carries `integration`: HEAD,
  dirty status with git's positional columns intact, diff statistics, an
  applicable `changes.patch` covering committed, tracked-uncommitted and untracked
  work, and the result of `git apply --check` against the original repository.
  `applyCommand` is the explicit integration path; nothing is committed or merged
  automatically.
- **`control.jsonl`.** Compact turn, usage, cost, text and breaker records beside
  the capped raw log, so a 32 MiB payload cap can no longer blind the parent's
  budgets or its no-progress enforcement. The stream decodes statefully: a chunk
  that splits a multi-byte character no longer corrupts the last text or a call
  signature, and a final line without a newline is still folded.
- `/delegate` adds `--depth` and `--schema`.

### Changed

- **`verify` gates the completion claim instead of auditing it afterwards.** It
  runs inside the live child at `delegate_complete`: a failure returns the command
  output to the child for repair, and only a passing claim terminates the run. A
  cancelled or expired run does not start the check at all. The parent then
  independently re-runs the same command under the same `PI_DELEGATE_ENV_DROP`
  policy, and `childVerification` keeps the two records apart.
- **Steering is delivered as `steer` at `turn_start`** instead of being held
  until `agent_settled`, where a child that was already done could miss it.
- **A resume continues the checkout.** Resuming a worktree-backed run reuses that
  worktree instead of moving back to the shared tree, and records `resumedFrom`.
  Retention removes a clean checkout through `git worktree remove` and preserves a
  dirty or shared one, including the checkout of a run that never sealed.
- **An ordinary completion carries the whole outcome** within a 24,000-character
  budget, so the parent does not spend a second call on what it already has. The
  compact form keeps `summary`, `evidence` and `needs` as the distinct fields
  they are.

### Fixed

- The parent observes the shared circuit breakers from the child's stream, and
  admission slots are reserved synchronously, so a concurrent `Promise.all` cannot
  start more children than the live limit allows.

## [0.1.0] - 2026-12-01

First published release under the package name `pi-goal-delegate`. It replaces
`goal-handoff`: the primitive did not change, the lifecycle around it did.

Everything below is part of this release. There is no earlier published version,
so there is no `[Unreleased]` section to merge forward.

### Fixed

- **A cancel off Linux no longer reports a tree it never killed as gone.** The
  process group came from `/proc/<pid>/stat` and the identity from `boot_id`,
  so on macOS and Windows both were absent, the group list was empty, the fence
  signalled nothing, and `verifyGone` answered `{ gone: true }` about a child
  that was still running. Containment is now three-valued — `gone`, `leaked`,
  `unproven` — and the run's verdict says which one was measured. The group
  handle comes from `spawn(detached: true)`: the supervisor leads its own process
  group, so its pid *is* the pgid and needs no procfs. Windows uses
  `taskkill /T`. A cancel that cannot observe anything now says `unproven`.
- **Workspace adoption no longer declares a live run lost.** The same missing
  identity made every non-Linux adoption take the "no provable liveness" branch.
  An unobservable record is now left alone instead of being marked `lost`: the
  platform did not prove the run dead, so the record is not called dead.
- **A blocked run's `needs` is no longer printed as `evidence`.** The child's
  request was stored in the evidence field, so the parent printed
  "Evidence: a token" for a run that had proved nothing. `needs` is its own field
  on the verdict and the outcome, and `formatOutcome` labels it.
- **`isFailure` covers `no_progress`, `limit` and `unverified`.** Only
  error/aborted/timeout/lost counted, so `delegate_start` returned
  `isError: false` for a stalled or exhausted run. An orchestrator branching on
  `isError` read a turn limit as a delivered delegation. One definition in
  `contract.ts`, used by the tools, the command, and `delegate_await`.
- The child's circuit breakers are no longer reset at every turn boundary. One
  identical failing call per turn is the usual shape of a stuck goal loop, and it
  was exempt from both the consecutive-error rule and the repeated-call rule.
- A repeated call is compared on canonicalised input, so the same call with its
  keys in a different order is the same call.
- A settle is delivered to the session that started the run. While another
  session is active it waits there and is reported when that session comes back.
- A run is registered with its registry at admission, so it appears in the footer
  and can be cancelled while the bounded inline wait is still open.
- The inline wait clears its timer when the run settles first, and the watcher no
  longer runs overlapping polls on a large log.
- `delegate_cancel` honours `graceMs`. The ladder always ran its default three
  seconds, so a caller asking for an immediate fence waited anyway.
- The status footer counts concurrent runs. It returned the first run for any
  number of live runs, which made the `N running` branch unreachable.
- Workspace adoption is directory-scoped. A session started in another project no
  longer claims delegations that belong to it.
- The in-process registry is keyed by session. A session switch no longer carries
  another session's handles, claims, or completion messages.
- The supervisor exits with a status code instead of signalling `SIGKILL` to
  itself.
- The child's no-progress rule ends the run after two identical idle turns, as
  documented, instead of three.
- `/delegate` matches the tools: prefix resolution for `cancel`, an `--isolated`
  flag, `--cwd` resolved against the session directory, and the same
  `maxTurns`/`timeoutMinutes` limits as the tool schema.
- The end-to-end suite resolves Pi's host packages from the project's own
  dependencies before falling back to a managed runtime, so a clean clone runs
  with no configuration.

### Added

- **Verified completion.** `delegate_start({ verify })` names a command the parent
  runs after the child reports complete. The outcome carries
  `verified: true | false | "not-run"` and the command's output, and a failed
  check downgrades the status to `unverified`. Until this existed, "evidence" was
  a string the child wrote about itself and nothing executed it.
- **An admission gate.** `PI_DELEGATE_MAX_LIVE` (default 4, maximum 32) caps
  concurrent delegations per session, enforced in `registry.start()` and reported
  with the live runs named. `runningCount` existed and was never consulted, so a
  `Promise.all` could start fifty children at once.
- **A spend cap.** `maxCostUsd` / `PI_DELEGATE_MAX_COST_USD` bounds cumulative
  cost from provider usage. Off by default; a run that crosses it ends as `limit`.
- **Steering.** `delegate_send(runId, text)` and `/delegate send` append to
  `inbox.jsonl` in the run directory; the worker reads it at `turn_start` and
  prepends it to the next goal turn. It works across `/reload` and across
  processes, because there is no pipe in either direction.
- **Resume.** `delegate_start({ resumeFrom })` resolves a previous run's session
  file and passes `pi --session`, so a second delegation continues the first one's
  context instead of starting cold.
- **Worktrees.** `delegate_start({ worktree: true })` runs `git worktree add` and
  starts the child in its own checkout on branch `delegate/<runId>`. Parallel
  children can no longer overwrite each other's files. The checkout is kept by
  default (`PI_DELEGATE_KEEP_WORKTREES=0` opts into cleanup of a clean tree) and
  is recorded in the outcome.
- **`delegate_list`**, the model-facing view of the registry: status, turns, cost,
  verification and resume handle per run. It claims nothing, unlike `delegate_await`.
- **An atomic adoption claim.** `owner.lock` is created with `O_EXCL`. Reading the
  owner from `meta.json` and writing a new one was not a claim: two sessions
  starting together both read "no live owner" and both took the run. A claim whose
  holder is provably dead is taken over.
- **A total byte cap on retention.** `PI_DELEGATE_MAX_BYTES` (default 512 MiB).
  Age and count never bounded size: 32 MiB of stdout and 32 MiB of stderr per run
  times a hundred kept runs was 6.4 GB of unconfigured headroom.
- Tests for every one of the above: `tests/containment.test.mjs` (portable,
  including a real cancel that must prove the tree gone) and
  `tests/gates.test.mjs` (admission, cost, verification, the claim, steering,
  worktrees, record reads). 155 tests in total, from 131.
- A macOS CI job that runs the containment and gate suites where `/proc` does not
  exist, which is the platform the old cancel lied on.
- A `delegate` skill for choosing goals, writing `doneWhen` and `verify`,
  fanning out through codemode, steering a run, and reading outcomes.
- Static type checking (`tsconfig.json`, `pnpm run typecheck`) and a test suite
  covering the command, the worker circuit breakers, retention, session
  isolation, and the supervisor's exit.

### Changed

- **One record per process fact.** The supervisor used to write `pid.json`,
  `exit.json` and `log-cap.json`, three files describing the same process that a
  reader had to merge. It now writes one `state.json`, sealed atomically. The child
  command line moved from `argv.json` into `spec.json`. Records written by a
  previous version are still read through a documented fallback.
- **`readJson` returns a typed result.** It returned `undefined` for every failure,
  so "the child has not written its verdict yet" and "the verdict is corrupt" were
  the same answer. Failures are `missing`, `unreadable`, `malformed`, or `version`.
- **An unknown record `version` is rejected.** `version: 1` was written into every
  record and never read back, so a future format would have been interpreted as
  this one. Every reader now refuses a version it does not implement, and the
  worker refuses a spec it does not implement before it starts counting turns.
- **Write failures are reported, not swallowed.** `writeJsonAtomic` returned
  `void` and discarded the error. It now returns a result and reports the first
  failure per process on stderr, a spec that cannot be written fails the start, and
  a status field that cannot be updated does not fail the settle that produced it.
- **Budget and circuit-breaker logic is shared.** The turn, deadline and cost rules
  and the three breakers live in `contract.ts` as pure functions over one state
  record. The parent's copy of the budget is explicitly a runaway net with a
  two-turn grace, never a second, tighter budget.
- `delegate_await` waits on the settle itself instead of polling every 100ms.
- `/delegate log` reads the last 64 KiB of the child log rather than the whole file.
- README: an install section (`pi install npm:pi-goal-delegate`,
  `pi -e npm:pi-goal-delegate`), and `PI_SUBAGENT_PARENT_SESSION` documented as a
  declared dependency on `@gotgenes/pi-permission-system`'s convention rather
  than an undocumented coupling.

### Security

- A run id is validated before it is joined to the record root. A value from the
  model or a command line can no longer name a path outside `PI_DELEGATE_HOME`.
- Run directories are created `0700` and their records written `0600`. The record
  holds the goal, the context note, and the child's full output.
- `PI_DELEGATE_ENV_DROP` names variables that must not reach the child. The
  environment is still inherited by default, because a provider key in it is how
  the child authenticates.

[0.2.0]: https://github.com/Zhuocheng-Lang/pi-goal-delegate/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/Zhuocheng-Lang/pi-goal-delegate/releases/tag/v0.1.0
