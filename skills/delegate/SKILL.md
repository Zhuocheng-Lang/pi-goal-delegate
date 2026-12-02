---
name: delegate
description: Hand one goal to a fresh child agent with its own context window and a verification gate, and get the verified outcome back. Use when a task splits into two or more independent workstreams, when an exploration or build loop would take more than about fifteen tool calls in the parent context, or when a mechanical job can run on a cheaper model under a verify command. Waits inline by default; wait false returns a live handle.
---

# Delegation

A delegation hands one goal to a fresh Pi child process with its own context
window, budget, and completion contract. `delegate_start` returns the verified
outcome. You run the fan-out in `codemode` and read the results in the same
script.

## When to delegate

Delegate as soon as one of these is true. Each one is decidable from the request
in seconds, before any work starts:

- **Fan-out >= 2.** The task splits into two or more independent workstreams:
  several documents or modules rewritten, separate subsystems audited, unrelated
  test suites fixed. One workstream is not a reason to delegate.
- **Long loop in a clean context.** Exploration, reverse engineering,
  build-and-fix iteration, or verification that will take more than about fifteen
  tool calls. The child absorbs the search noise; you get the verdict.
- **Cheaper mechanical execution.** A well-specified rename, migration, doc
  rewrite, or test backfill can run on a faster or cheaper `model` with a
  `verify` command deciding whether the work counts.

Do the work inline when the change is a one-to-five-call edit, when it needs
back-and-forth with the user, or when it touches uncommitted state the child
would collide with.

## Write the contract

`goal` is the only required argument. Everything else is a sparse input or lives
in `options`.

- **goal**: name the artifact and the end state. "Make pnpm test pass in
  packages/app", not "look at the tests".
- **doneWhen**: a falsifiable condition: a command exits 0, a test passes, a file
  has specific content.
- **verify**: the one command that proves the goal. It gates
  `delegate_complete` inside the child; a failure returns the output to the live
  child for repair. After the child claims completion the parent re-runs the same
  command with the same dropped environment. A parent-side failure turns the run
  into `unverified`.
- **context**: only facts the child cannot discover: prior decisions, exact
  paths, constraints, files to leave alone. No transcripts.
- **worktree: true** when two children would edit the same tree.

`options` carries the rest:

- `model` for a cheaper or different provider (`provider/id`). Without it the
  parent passes its own session model explicitly.
- `tools` as a read-only allowlist, for example `"read,grep"`.
- `resultSchema` for a validated structured result, so a `codemode` fan-out can
  aggregate JSON instead of prose.
- `maxTurns` when the work exceeds the 150-turn default. Split a slow goal
  instead of raising `timeoutMinutes`.
- `scope: "workspace"` when the run must outlive Pi. Only a later session in the
  same directory re-adopts it.
- `isolated: true` when the host cannot answer permission asks, or when ambient
  extensions, skills, MCP servers, and context files must not reach the child.
- `maxDepth` (0-3) when the child must decompose its goal. A child stays inside
  the parent's depth, spend, and deadline limits.
- `resumeFrom` with a previous run id to continue that child's context instead of
  repeating it. The resumed run gets a fresh budget and, when the first run had
  one, the same worktree.
- `maxCostUsd` for a per-run spend cap. A run that crosses it ends as `limit`.

A known option name written at the top level is lifted into `options`, so either
shape works.

## Two modes

### Inline (default)

`delegate_start` holds the call open until the child settles and returns the
outcome. The wait is capped by the run's own `timeoutMinutes`, so it cannot
outlive the delegation.

```js
// @options: {"timeout_ms": 1800000}
// goal: fan out two verified delegations and return their outcomes
const goals = [
  { goal: "Make pnpm test pass in packages/api", verify: "pnpm --dir packages/api test", worktree: true },
  { goal: "Make pnpm test pass in packages/web", verify: "pnpm --dir packages/web test", worktree: true },
];
const outcomes = await Promise.all(goals.map((g) => tools.delegate_start(g)));
return outcomes.map(({ runId, status, verified, summary, integration }) => ({
  runId, status, verified, summary, patch: integration?.patchPath,
}));
```

Raise `timeout_ms` to cover the whole fan-out. A `codemode` script has no
deadline unless its header sets one, and a host default of 60 seconds cuts any
real delegation short.

If the script deadline or an abort cuts the wait, the child is **not** cancelled.
The call returns a live handle, and the completion is delivered later as a
`delegate-completion` message.

### Background handle (`wait: false`)

Use it when you want to keep working or let the session go idle.

- **Ordinary session**: start the runs, then end the turn. One coalesced
  `delegate-completion` message wakes the session when they settle.
- **Active `/goal`**: do not end the turn bare. Goal mode continues
  automatically while the child is still running. Either keep the default
  `wait: true`, or call `goal_wait({ goal_id, reason })` alone so Goal mode
  pauses until `delegate-completion` arrives. When `delegate_start` returns a
  live handle under Goal mode it prints the exact `goal_wait` call with the
  current goal id.

## Collect outcomes

`delegate_status` inspects and optionally waits:

```js
const all = await tools.delegate_status({});                       // list, claims nothing
const one = await tools.delegate_status({ runIds: runId });        // claims that run
const done = await tools.delegate_status({ runIds, waitMs: 600_000 });
const first = await tools.delegate_status({ runIds, mode: "any", waitMs: 600_000 });
```

## Steer instead of restarting

`delegate_send(runId, text)` hands a running child one message. It reads it at its
next turn start, queued as a steer message before the next model call. Correcting
course costs one call; a restart costs the whole budget and the context.

## At most a few at once

One session keeps `PI_DELEGATE_MAX_LIVE` delegations live, four by default.
`delegate_start` refuses a larger fan-out and names the live runs. Fan out in
waves, or raise the limit deliberately.

## Handle the outcome

| Status | Meaning | Next action |
|---|---|---|
| `complete` | The child passed its completion gate. `verified: true` means the parent's own `verify` run also passed; `"not-run"` means no verify command was given. Structured output is in `result`. | With `verified: true`, report success and use `result` directly. With `"not-run"`, check the evidence yourself. |
| `unverified` | The child claimed completion and the parent's `verify` run failed. | Read `verification.output`. The work is not done, whatever the child said. |
| `blocked` | The child needs a decision, credential, or fact. It is in `needs`. | Start a new run with the answer in `context`, or ask the user. |
| `no_progress` | A circuit breaker fired: repeated call, repeated failure, or two identical idle turns. | Narrow the goal or change the approach; do not restart the same goal. |
| `limit` | The turn budget or the spend cap ran out before a verdict. | Raise `maxTurns`/`maxCostUsd` or split the goal. |
| `timeout` | The wall clock ran out and the fence stopped the child. | Split the goal into smaller parts. |
| `aborted` | Something called `delegate_cancel`. | Read `containment`: `gone` is proof, `leaked` names the survivors, `unproven` means this platform cannot prove absence. Report it as unproven. |
| `error` | Spawn failure, child crash, provider error, or no verdict. | Read `<runDir>/child.log` or `<runDir>/outcome.json`. |
| `lost` | An adopted workspace record has no exit and no provable liveness. | Inspect `<runDir>` and re-delegate the remaining work. |

## When nothing works

`delegate_status` with no runs prints the run root and the record count. If a run
you started is missing, compare that path with where you expected records to be.
A human can run `/delegate doctor` for a full installation check: run root
writability, the child launcher, git, retention plan, limits, and containment
mode.
