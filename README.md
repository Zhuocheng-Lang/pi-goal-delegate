# delegate

One self-contained goal, handed to a fresh child agent, under a contract that
says when it is done and what proves it. The parent starts the delegation, gets a
handle in about a second, and is woken by a completion message.

This extension replaces `goal-handoff`. The primitive did not change. The
lifecycle around it did, and the names now say what the thing is.

## Where this sits

| Layer | Owns | Does not own |
|---|---|---|
| `codemode` | Control flow over tools: `Promise.all`, loops, filtering, scripting | Processes, budgets, child agents |
| `pi-async-shell` | OS process supervision for commands: scope, binding, containment, durable logs | Anything about a goal or an agent |
| `delegate` | The contract with a fresh child agent: goal, done criteria, budget, evidence, lifecycle | Orchestration, fan-out policy, generic shell supervision |

A delegation happens to be a process, so this extension supervises one, using the
model `pi-async-shell` established: a detached owner for the output, a scope that
says who must reap, an event for completion instead of a poll, and a cancellation
ladder that proves absence. It borrows the model, not the code.

Fan-out belongs to `codemode`, not here:

```js
const handles = await Promise.all(goals.map((g) => tools.delegate_start(g)));
return handles.map((h) => h.runId);
// end the turn; the completion message wakes you when they settle
```

## Layout

```text
src/
  index.ts        tool and command registration (the file Pi discovers)
  command.ts      /delegate, the human front end for the same registry
  registry.ts     handles, claims, coalesced completion, /reload handoff
  run.ts          admission, live tail, cancellation ladder, sealed outcome
  spawn.ts        run directory layout, child argv, detached supervisor spawn
  supervisor.mjs  detached owner of the child output and exit record
  identity.ts     procfs identity, process-tree fence, verified absence
  events.ts       the child JSON event stream: turns, usage, last text
  worker.ts       child-side goal loop (loaded into the child with -e)
  contract.ts     statuses, budgets, prompt text shared by both sides
  retention.ts    reclaim run records by age and count
skills/
  delegate/       the skill that teaches the workflow to an agent
tests/            node --test suites, plus the fake child and worker host
```

`package.json` declares `pi.extensions` and `pi.skills`, so installing the
package gives Pi both the extension and the skill.

## Tools

### `delegate_start`

Admits the child and returns its handle. The child keeps running after the call
returns.

| Parameter | Default | Meaning |
|---|---|---|
| `goal` | required | The objective, self-contained. |
| `doneWhen` | child decides | Verifiable completion criteria. Prefer "a command exits 0", not "it works". |
| `context` | none | Only facts the child cannot discover: decisions, paths, constraints. Capped at 4000 characters. |
| `maxTurns` | 150 | Model turns. One turn is one assistant response plus its tool calls. |
| `timeoutMinutes` | 60 | Wall-clock cap. The child enforces it too, so a workspace run is still bounded after Pi dies. |
| `model` | parent model | `provider/id`, passed to the child explicitly (see [Model](#model)). |
| `tools` | inherited | Allowlist for the child. The protocol tools, and `codemode` when the parent has it, are always kept. |
| `cwd` | session cwd | Working directory. |
| `scope` | `session` | `session` dies with Pi and survives `/reload`; `workspace` outlives Pi and is re-adopted. |
| `isolated` | `false` | Drop ambient extensions, skills, MCP servers, and context files. |
| `inlineSettleMs` | 1000 | Hold this call open for an immediate settle, so a broken start fails here. Expiry cancels nothing. |

### `delegate_await`

Waits up to `waitMs` (default 30000, max 50000) for one or more delegations. It
blocks this tool call and never cancels the work. `waitMs: 0` is a snapshot.
`mode: "any"` returns on the first settle; `"all"` waits for every run.

A settle reported by an await is claimed before the wait starts, so it is not
also announced as a message. Claims are reference counted, and an aborted wait
hands its settle back to the completion channel.

### `delegate_cancel`

Graceful signal, grace period (default 3000ms), process-tree fence, then a check
that the tree is actually gone. `verifiedGone` is a measurement, not a promise: a
survivor is reported in `leakedPids`.

### Child-side protocol

The child gets exactly two tools that end the loop:

- `delegate_complete(summary, evidence)` - verified done. Evidence is commands, files, checks.
- `delegate_blocked(reason, needs)` - a decision, credential, or fact the child cannot obtain.

Foreign goal tools (`goal_complete`, `goal_blocked`, `goal_wait`, the old
`goal_handoff_*`) are deactivated in the child. A delegated child has one goal
protocol.

## Waiting: three rules

1. **Starting is not waiting.** `delegate_start` waits for admission plus a
   bounded inline window, and then returns. It never waits for the goal.
2. **A tool-call wait is bounded and narrow.** `delegate_await` blocks at most 50
   seconds, because a `codemode` script has a 60-second budget. Its expiry
   cancels nothing.
3. **The long wait is ending the turn.** The completion arrives as a
   `delegate-completion` message, coalesced over 150ms and steered in before the
   next model call. One message for twelve runs is one decision, not twelve.

The rule exists because a goal takes minutes. Across 42 recorded runs, 100% ran
longer than 60 seconds: minimum 222s, median 1102s (18 minutes), maximum 6270s
(104 minutes). A start call that waits for the goal is a start call that times
out, so the old tool forced every `codemode` caller to override `timeout_ms` into
the hours and risk aborting a healthy child.

## Lifecycle

| Status | Who decides | Meaning |
|---|---|---|
| `starting` | parent | Admitted, no event seen yet. |
| `running` | parent, from the child stream | Turns are arriving. |
| `complete` | child | `delegate_complete`. |
| `blocked` | child | `delegate_blocked`. |
| `no_progress` | child | Circuit breaker: repeated identical call, consecutive failures, or two identical no-tool turns. |
| `limit` | child | Turn budget reached. Fenced before the next request, not at the idle boundary. |
| `timeout` | parent and child | Wall clock. Parent enforces with the ladder; child enforces on its own for `workspace` runs. |
| `aborted` | parent | `delegate_cancel`. |
| `error` | parent | Spawn failure, child crash, provider error, or no verdict at all. |
| `lost` | parent | Adopted workspace record with no exit and no provable liveness. Never reported as complete. |

## Budgets, and why the defaults are these numbers

`maxTurns` counts model turns. Real delegations, measured from the child session
files of 42 runs: minimum 25, median 110, p90 217, maximum 296. The default is 150
and the hard maximum is 500. The old default of 20 counted user messages, so it
recorded `turns: 1` for a 265-turn session and bounded nothing.

`timeoutMinutes` defaults to 60. A 30-minute cap would have cut 14 of those 42
runs; 60 minutes keeps 90% of them.

Circuit breakers, all in the child: the third identical tool call is blocked, the
sixth ends the run, eight consecutive tool errors end the run, and two
consecutive turns with the same answer and no tool calls end the run.

## Model

The parent passes its model to the child explicitly with `--model` and its
thinking level with `--thinking`. Inheritance by omission does not work: a child
started without `--model` falls back to `settings.json` `defaultModel`, which is
not the parent session model. `modelSource` in the outcome records which one ran:
`explicit`, `inherited`, or `default`.

## Accounting

Every outcome carries `turns`, `toolCalls`, and `usage` (`input`, `output`,
`cacheRead`, `cacheWrite`, `totalTokens`, `cost`). The numbers are folded from the
child's own JSON event stream, and the child writes the same numbers into
`result.json`, so a killed run still reports what was spent up to the kill. Across
the recorded runs the cost was $0.08 to $2.42 per delegation.

## Supervision

`delegate_start` spawns `supervisor.mjs`, a detached Node process in its own
session. The supervisor owns the child stdout and stderr and writes
`child.jsonl` and `child.log`. Pi holds no pipe to the child, which is what makes
the rest possible:

- **`/reload` transfers ownership.** The live registry is published to a
  process-global slot keyed by `(pid, sessionId, cwd)`; the next activation claims
  it and rebinds its UI callbacks. Nothing restarts, no byte is lost. A slot that
  nobody claims within 30 seconds expires into cancellation, so a handle is never
  left unowned.
- **`session_shutdown` reaps session runs.** The supervisor watches fd 3. EOF means
  the owning Pi died, so the tree is torn down; the single line `release` means
  ownership moved, so it keeps running.
- **`scope: "workspace"` survives Pi.** No fd 3, no owner watch. On the next
  `session_start` in the same directory, a run whose owner identity is dead is
  re-adopted: the event log is folded, the tail resumes, and the settle is
  delivered here. A run whose owner is alive is read-only. A record with no exit
  and no provable liveness becomes `lost`.
- **Logs drain past the cap.** 32 MiB per stream by default. Past the cap the
  supervisor stops appending and keeps reading, because a reader that stops
  reading turns a logging policy into a hung child.
- **The fence is the containment guarantee.** Cancellation unions three views:
  processes tagged `PI_DELEGATE_RUN=<id>`, live descendants of the captured
  `(boot_id, pid, start)` identity, and live members of the owned process group.
  Each pid start time is re-read before signalling, so a reused pid is never
  killed. A process group alone is not containment: `setsid(2)` escapes it.

## Permission asks

The child is started with `PI_SUBAGENT_PARENT_SESSION=<session id>`, the
convention `@gotgenes/pi-permission-system` documents for out-of-process
subagents. A gated tool call in the child is forwarded to the delegating session,
so authority stays with the human instead of failing closed with "no interactive
UI is available". Without a human to answer, the child reports `blocked`. The
marker is never overwritten when one is already present, so a chain of
delegations relays through the middle hop.

`isolated: true` is the other answer for a host that cannot answer asks: the child
runs with built-in tools only, no ambient extension, skill, MCP server, or
AGENTS.md.

## Command

```text
/delegate Fix the login error handling and add a regression test --turns 60
/delegate Update every caller of parseConfig --done "tests pass" --model mistral/ministral-8b-latest
/delegate                       list delegations in this session
/delegate read <id|prefix>      one run in full
/delegate log <id|prefix>       tail the child stderr
/delegate cancel <id|prefix|all>  cancel with the ladder
```

Options may appear anywhere, as `--name value` or `--name=value`: `--model`,
`--turns`, `--minutes`, `--done`, `--context`, `--tools`, `--scope`,
`--isolated`, `--cwd`. The command accepts what the tool schema accepts:
`--turns` is 1-500, `--minutes` is 1-240, and a relative `--cwd` resolves
against the session directory rather than the process working directory. A bare
`--` ends option parsing, so a goal may contain its own `--words`.

Outside the TUI the command waits for the outcome and prints it, because nothing
else keeps a print-mode process alive for a session-scoped child.

## Artifacts

`~/.pi/agent/delegate/<runId>/` (`PI_DELEGATE_HOME` overrides the root):

| File | Written by | Meaning |
|---|---|---|
| `spec.json` | parent | The exact contract the child received. |
| `argv.json` | parent | The exact child command line. |
| `meta.json` | parent | Scope, status, session directory, supervisor identity, owner identity, containment mode. |
| `pid.json` | supervisor | Its own pid, pgid, and start time. |
| `child.jsonl` | supervisor | The child JSON event stream. Turns, usage, and progress are folded from this. |
| `child.log` | supervisor | The child stderr. |
| `exit.json` | supervisor | Exit code, signal, end time. Sealed atomically. |
| `result.json` | child | The verdict: status, summary, evidence, turns, usage, session file. |
| `outcome.json` | parent | The sealed outcome, readable after the parent is gone. |
| `log-cap.json` | supervisor | The cap was reached, and which streams reached it. The process was not touched. |

Each run directory is created `0700` and every record inside it is written
`0600`. The record holds the goal, the context note, and the child's full output
on a possibly shared machine, so it is private to the user who started it.

Nothing reads a directory after its outcome is sealed, and records are reclaimed
automatically. Retention is bounded twice: a record older than
`PI_DELEGATE_RETENTION_DAYS` (default 7) is removed, and once the count passes
`PI_DELEGATE_MAX_RUNS` (default 100) the oldest surplus is removed. A record is
never removed while it can still produce a verdict: a run this process follows, a
record whose supervisor is alive, or one younger than ten minutes. Delete old
runs whenever you like; the next session prunes the rest.

Runs recorded before this rename stay in `~/.pi/agent/goal-handoff/`. Nothing
reads them, and the old extension is retired to
`~/.pi/agent/retired-extensions/goal-handoff/`.

### Environment

| Variable | Meaning |
|---|---|
| `PI_DELEGATE_HOME` | Run-record root. Default `<agentDir>/delegate`. |
| `PI_DELEGATE_MAX_RUNS` | Run records kept after pruning. Default 100. |
| `PI_DELEGATE_RETENTION_DAYS` | Age at which a run record is removed. Default 7; 0 disables the age rule. |
| `PI_DELEGATE_PI_ENTRY` | JavaScript entry for the child, when `process.argv[1]` is not it. |
| `PI_DELEGATE_PI_COMMAND` | Executable that starts the child, for a launcher that hides its own entry. |
| `PI_DELEGATE_ENV_DROP` | Comma-separated variable names removed from the child's environment. The child inherits the environment by default, because that is how it authenticates; name what must not travel when the goal covers content you do not control. |
| `PI_DELEGATE_RUN` / `PI_DELEGATE_DIR` / `PI_DELEGATE_SPEC` | Set by the parent on the supervisor and inherited by the child: the containment tag, the run directory, and the contract path. |
| `PI_SUBAGENT_PARENT_SESSION` | Set for the child unless one is already present. Names the session that answers forwarded permission asks. |

## Tests

From the repository root:

```bash
pnpm install
pnpm run typecheck   # tsc --noEmit over src/ and tests/
pnpm test            # every suite below
pnpm run test:coverage
```

| Suite | Covers |
|---|---|
| `tests/delegate.test.mjs` | lifecycle, event folding, containment, claims, the cancellation grace period, the status footer, reload |
| `tests/command.test.mjs` | `/delegate` parsing, quoting, prefix resolution, every cancel form, the TUI and print paths |
| `tests/worker.test.mjs` | the child's circuit breakers and terminal states, in a real subprocess |
| `tests/events.test.mjs` | the event stream: unknown records, error carriers, the incremental tailer |
| `tests/isolation.test.mjs` | directory-scoped workspace adoption, per-session registries |
| `tests/adoption.test.mjs` | re-adoption against a supervisor that is actually running |
| `tests/failure.test.mjs` | wall-clock deadlines, a supervisor killed from outside, an exit with no verdict |
| `tests/retention.test.mjs` | age and count pruning, live-run protection |
| `tests/supervisor.test.mjs` | sealed exit records, controlled exit, log cap, the owner watch |
| `tests/tool-e2e.test.mjs` | the real loader, tool schemas, every `delegate_await` and `delegate_cancel` mode, `/reload` |
| `tests/guard.test.mjs` | the child-side recursion guard, parameter validation, declared bounds |

`tests/support.mjs` holds what every suite needs: temporary directories removed
when the test ends, the `PI_DELEGATE_*` environment restored after each test, and
`waitFor` in place of fixed sleeps.

No suite needs a model or a network. The lifecycle suites spawn the fake child in
`tests/fixtures/fake-pi.mjs`, which emits a real JSON event stream and seals a
real verdict, and which can also refuse SIGTERM so a grace period is observable; the worker suite drives the real `worker.ts` through
`tests/fixtures/worker-host.mjs`. The e2e suite loads the extension through Pi's
own loader and resolves Pi's host packages from an explicit `PI_HOST_MODULES`
override first, then from the project's own `node_modules`, then from the newest
`~/.pi/agent/managed-runtime/releases` entry, so a clean clone with
`pnpm install` runs it with no configuration.

## Limits

- **Linux gets full containment; other platforms get the process group only.**
  `outcome.containment` says which mode ran. A `setsid(2)` child that also clears
  its environment and loses its parent is out of reach on any platform.
- **A session-scoped run cannot outlive the session.** Use `workspace` for that.
  In print mode a session run is cancelled when the process exits, so a print
  caller should await it.
- **`isolated: true` also drops provider extensions.** A custom provider that
  lives in an extension is unavailable to an isolated child.
- **A delegated child inherits the parent filesystem and network permissions.**
  Tool allowlists bound the surface, not the sandbox.
- **`delegate_await` blocks the tool call.** A tool call cannot be suspended here.
  Waits measured in minutes belong to the completion message.
- **The workspace adoption scan reads the global run root.** A record is adopted
  only when it was started by this session's directory (its recorded session
  directory, or the child `cwd` for a record written before that field existed;
  both are compared through `realpath`), and its owner is gone. Two sessions in
  different directories never adopt each other's runs, and a record from a deleted
  directory is never adopted.
- **The child's no-progress rule is a heuristic.** Two identical answers with no
  tool call end the run; a child that varies its wording while doing nothing can
  still consume its turn budget.