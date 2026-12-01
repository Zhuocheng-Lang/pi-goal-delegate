# delegate

One self-contained goal, handed to a fresh child agent, under a contract that
says when it is done and what proves it. The parent starts the delegation, gets a
handle in about a second, and is woken by a completion message.

This extension replaces `goal-handoff`. The primitive did not change. The
lifecycle around it did, and the names now say what the thing is.

## Install

```bash
pi install npm:pi-goal-delegate      # keep it: the extension and the skill
pi -e npm:pi-goal-delegate           # try it for one session, install nothing
```

`package.json` declares `pi.extensions` and `pi.skills`, so both arrive with the
package. To work on it directly, add the checkout instead:

```bash
pi -e /path/to/pi-goal-delegate/src/index.ts
```

Nothing else is required. The extension has no runtime dependency of its own: it
starts another `pi` process with the same binary that is running it.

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
  registry.ts     handles, claims, admission gate, coalesced completion, /reload handoff
  run.ts          admission, live tail, cancellation ladder, sealed outcome
  spawn.ts        run directory layout, child argv, detached supervisor spawn, typed reads
  supervisor.mjs  detached owner of the child output and of state.json
  identity.ts     procfs identity, process-tree fence, containment verdict
  events.ts       the child JSON event stream: turns, usage, last text
  worker.ts       child-side goal loop (loaded into the child with -e)
  contract.ts     statuses, budgets, breakers, prompt text shared by both sides
  verify.ts       the parent's own check on a completion claim
  worktree.ts     a checkout of its own for a child that asks for one
  retention.ts    reclaim run records by age, count and bytes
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
| `verify` | none | A command that gates `delegate_complete` in the child and is independently re-run by the parent (see [Verification](#verification)). |
| `resultSchema` | none | JSON Schema for the structured `result` returned through `delegate_complete`, suitable for codemode aggregation. A schema no value could satisfy (an unresolved `$ref`, a shape the validator cannot evaluate) is refused at start, because TypeBox fails closed and the child could never complete. |
| `maxTurns` | 150 | Model turns. One turn is one assistant response plus its tool calls. |
| `timeoutMinutes` | 60 | Wall-clock cap. The child enforces it too, so a workspace run is still bounded after Pi dies. |
| `maxCostUsd` | `PI_DELEGATE_MAX_COST_USD` | Cumulative spend cap for this run, from provider usage cost. It bounds one run, not the delegation tree; a child may not exceed its own parent's cap. 0 disables it. |
| `maxDepth` | 0 | Maximum absolute delegation-tree depth, 0-3. Zero disables nested delegation; children cannot raise depth, cost, or deadline limits. |
| `model` | parent model | `provider/id`, passed to the child explicitly (see [Model](#model)). |
| `tools` | inherited | Allowlist for the child. The protocol tools, and `codemode` when the parent has it, are always kept. |
| `cwd` | session cwd | Working directory. |
| `scope` | `session` | `session` dies with Pi and survives `/reload`; `workspace` outlives Pi and is re-adopted. |
| `isolated` | `false` | Drop ambient extensions, skills, MCP servers, and context files. |
| `worktree` | `false` | Give the child its own `git worktree` and branch. Requires git. |
| `resumeFrom` | none | Continue a previous child: a run id, or a session file path. |
| `inlineSettleMs` | 1000 | Hold this call open for an immediate settle, so a broken start fails here. Expiry cancels nothing. |

### `delegate_list`

Every run this session knows about, live or settled: status, turns, cost, how the
completion was verified, and where a resume would point. Listing claims nothing,
so unlike `delegate_await` it never consumes the completion message.
`includeSettled: false` shows only what is running.

### `delegate_send`

`delegate_send(runId, text)` hands a running child one message. The parent
appends it to `inbox.jsonl` in the run directory and the worker reads it at its
next `turn_start`. The worker immediately queues it with Pi's `deliverAs: "steer"`,
so Pi delivers it after the current turn's tool calls and before the next model
call. It works across `/reload` and across processes, and it never interrupts a
request already in flight. The child treats it as direction for existing work,
not as a new goal; it is not deferred until `agent_settled`.

### `delegate_await`

Waits up to `waitMs` (default 30000, max 50000) for one or more delegations. It
blocks this tool call and never cancels the work. `waitMs: 0` is a snapshot.
`mode: "any"` returns on the first settle; `"all"` waits for every run.

A settle reported by an await is claimed before the wait starts, so it is not
also announced as a message. Claims are reference counted, and an aborted wait
hands its settle back to the completion channel.

### `delegate_cancel`

Graceful signal, grace period (default 3000ms), process-tree fence, then a check
that the tree is actually gone. `containment` is a measurement, not a promise, and
it has three values:

| `containment` | Meaning |
|---|---|
| `gone` | The platform was observed and no process survived. |
| `leaked` | Some process survived; the pids are in `leakedPids`. |
| `unproven` | This platform exposes no process table, so absence could not be proven. Report it as unproven, never as gone. |

The three-state verdict exists because the old `verifiedGone: boolean` was `true`
when nothing was observable: an absence of observation read as proof of absence.

### Child-side protocol

The child gets exactly two tools that end the loop:

- `delegate_complete(summary, evidence, result?)` - completion-gated done. Evidence is commands, files, checks; `result` is validated when `resultSchema` is present.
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
| `complete` | child | `delegate_complete`, and the `verify` command, if any, exited 0. |
| `unverified` | parent | The child said complete, and the parent ran `verify` and it failed. |
| `blocked` | child | `delegate_blocked`. The outcome carries `needs`, not `evidence`. |
| `no_progress` | child or parent | Circuit breaker: repeated identical call, consecutive failures, or two identical no-tool turns. |
| `limit` | child or parent | Turn budget or spend cap reached. The child fences itself before the next request, not at the idle boundary; the parent's copy of the same rule is a runaway net with a two-turn grace. |
| `timeout` | parent and child | Wall clock. Parent enforces with the ladder; child enforces on its own for `workspace` runs. |
| `aborted` | parent | `delegate_cancel`. |
| `error` | parent | Spawn failure, child crash, provider error, or no verdict at all. |
| `lost` | parent | Adopted workspace record with no exit and no provable liveness. Never reported as complete. |

Only `complete` and `blocked` are delegations that delivered what they were
given. Everything else is a failure, and `isFailure` in `contract.ts` is the one
definition the tools, the command, and `isError` on a tool result all share: a
`no_progress` or `limit` run used to be reported with `isError: false`, so an
orchestrator branching on `isError` read a stalled child as a finished one.

## Verification

`doneWhen` is prose for the child. `verify` is an executable completion gate for
both sides:

```js
await tools.delegate_start({
  goal: "Make the parser stream instead of buffering",
  verify: "pnpm test --filter parser"
});
```

`delegate_complete` first runs the command in the child's directory. A failure
is returned to the child as a tool error containing the command output, and the
run continues so the child can repair the cause and retry. Only a passing claim
terminates the child. The parent then independently runs the same command before
accepting the outcome, using the same `PI_DELEGATE_ENV_DROP` policy so verification
cannot regain credentials withheld from the child.

The parent's recheck records `verified`:

| `verified` | Meaning |
|---|---|
| `true` | The command exited 0. |
| `false` | It exited non-zero, could not start, or timed out (`PI_DELEGATE_VERIFY_TIMEOUT_MS`, default 120000). The status becomes `unverified`. |
| `"not-run"` | The run carried no verify command, so the evidence is the child's own account and nothing more. |

The child's summary and evidence survive a contradiction: the parent records that
its own check failed, not that the child never spoke. `childVerification` preserves
the successful child-side gate separately from the parent's `verification` record.

## Budgets, and why the defaults are these numbers

`maxTurns` counts model turns. Real delegations, measured from the child session
files of 42 runs: minimum 25, median 110, p90 217, maximum 296. The default is 150
and the hard maximum is 500. The old default of 20 counted user messages, so it
recorded `turns: 1` for a 265-turn session and bounded nothing.

`timeoutMinutes` defaults to 60. A 30-minute cap would have cut 14 of those 42
runs; 60 minutes keeps 90% of them.

Circuit breakers run in both the child and the parent's compact event observer:
the third identical tool call is blocked in the child, the sixth ends the run,
eight consecutive tool errors end the run, and two consecutive turns with the
same answer and no tool calls end the run. They live in
`contract.ts` as pure functions over one state record, because the parent reads
the same rules from the child's event stream and two copies of a threshold is two
answers to "was this run stuck".

### Admission: how many children at once

One session may keep `PI_DELEGATE_MAX_LIVE` delegations live, four by default,
thirty-two at most. A `Promise.all` over fifty goals used to start fifty children,
each with its own process, model stream, and budget; the fifty-first is now
refused with the live runs named:

```text
Too many live delegations: 4 of 4 already running.
  - dl_mx38p4q3_e48a8e01 (2m03s, 41/150 turns)
Wait for one to settle, cancel one with delegate_cancel, or raise
PI_DELEGATE_MAX_LIVE (currently 4, maximum 32).
```

The gate counts live runs plus starts synchronously reserved during admission,
not lifetime runs: concurrent starts cannot pass before their handles register,
and cancelling frees a slot immediately. A malformed value falls back to the default rather than to
"unlimited".

### Cost

`maxCostUsd` caps cumulative spend, read from provider usage cost as the run
streams. The parent checks the same limit the child does, and a run that crosses it
ends as `limit` with the amount in the summary. It is off by default
(`PI_DELEGATE_MAX_COST_USD=0`): a cap that kills a healthy run by default is worse
than no cap.

The cap is per run. A nested child may not choose a cap larger than its own
parent's, but nothing sums a tree: four grandchildren with a $2 cap each can spend
$8 between them, and the parent's own cap is unaffected. Treat `maxDepth` and
`maxTurns` as the tree-wide bound and `maxCostUsd` as the per-run ceiling.

## Parallel children and worktrees

Two children editing one working tree fight over every file: a build in one
rewrites what the other is reading, and `git status` in either reports the
other's work. `worktree: true` gives the child its own checkout:

```js
await tools.delegate_start({ goal: "...", worktree: true });
```

The parent runs `git worktree add --no-track -b delegate/<runId>
<agentDir>/delegate/worktrees/<runId> HEAD` in the session directory and starts
the child there. The outcome records `worktree: { path, branch, repo, base }` and
`integration`: HEAD, dirty status, diff statistics, `changes.patch`, and the
result of `git apply --check` against the original repository. The patch includes
committed, tracked-uncommitted, and untracked work. Nothing is automatically
committed or merged; `integration.applyCommand` is the explicit integration path.

The checkout is **kept by default**: it holds the only copy of the child's work.
`PI_DELEGATE_KEEP_WORKTREES=0` opts into cleanup, and even then only a clean tree
is removed. A worktree inside the record root is removed with its record by
retention, but only when clean and no other run record references it. A dirty
worktree and its pointer record are both preserved. A directory that is not a git
repository, or a repository with no commit, fails the start with git's own message
rather than silently falling back to the shared tree.

## Resuming a run

`outcome.sessionFile` is the child's own Pi session. `delegate_start({ resumeFrom:
runId })` resolves it and passes `--session <path>` to the new child, so a second
delegation continues the first one's context instead of starting cold. When the
previous run used a worktree, the resumed run automatically keeps that checkout
as its cwd instead of moving back to the shared tree. `resumedFrom` records the
lineage. A session file path or a session id is accepted as-is; an unknown value
is passed through rather than guessed at. A resume is a new run with a new budget,
not a reopening of the sealed run record.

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
`child.jsonl`, `child.log`, and the compact accounting stream `control.jsonl`. Pi holds no pipe to the child, which is what makes
the rest possible:

- **`/reload` transfers ownership.** The live registry is published to a
  process-global slot keyed by `(pid, sessionId, cwd)`; the next activation claims
  it and rebinds its UI callbacks. Nothing restarts, no byte is lost. A slot that
  nobody claims within 30 seconds expires into cancellation, so a handle is never
  left unowned.
- **`session_shutdown` reaps session runs.** The supervisor watches fd 3. EOF means
  the owning Pi died, so the tree is torn down. Bytes on fd 3 are not a protocol;
  `/reload` transfers the in-process registry without changing supervisor ownership.
- **`scope: "workspace"` survives Pi.** No fd 3, no owner watch. On the next
  `session_start` in the same directory, a run whose owner identity is dead is
  re-adopted: the event log is folded, the tail resumes, and the settle is
  delivered here. A run whose owner is alive is read-only. A record with no exit
  and no provable liveness becomes `lost`.
- **Logs drain past the cap.** 32 MiB per stream by default. Past the cap the
  supervisor stops appending the raw payload and keeps reading, because a reader
  that stops reading turns a logging policy into a hung child. It still writes
  compact turn, usage, cost, and breaker records to `control.jsonl`, so a capped
  payload log cannot blind the parent's budgets or no-progress enforcement.
- **The fence is the containment guarantee, where a process table exists.**
  Cancellation unions three views: processes tagged `PI_DELEGATE_RUN=<id>`, live
  descendants of the captured `(boot_id, pid, start)` identity, and live members
  of the owned process group. Each pid start time is re-read before signalling, so
  a reused pid is never killed. A process group alone is not containment:
  `setsid(2)` escapes it. Off Linux the group is what is left, and it is enough to
  kill: `spawn(detached: true)` makes the supervisor a session leader, so its pid
  *is* the process group id and `kill(-pgid)` reaches the whole tree without asking
  the kernel anything.
- **The group handle is not a guess.** `pgidFor()` returns the detached
  supervisor's own pid on POSIX. It used to be read from `/proc/<pid>/stat`, which
  meant every non-Linux platform had an empty group list, so `killGroup` had
  nothing to signal and the cancel still reported success.

## Permission asks

The child is started with `PI_SUBAGENT_PARENT_SESSION=<session id>`, the
convention `@gotgenes/pi-permission-system` documents for out-of-process
subagents. A gated tool call in the child is forwarded to the delegating session,
so authority stays with the human instead of failing closed with "no interactive
UI is available". Without a human to answer, the child reports `blocked`. The
marker is never overwritten when one is already present, so a chain of
delegations relays through the middle hop.

This is a declared dependency on another package's environment convention, not on
its code. It is why a delegated child is not a security boundary of its own:

- **Nothing here reads or writes that extension.** This package sets one
  environment variable and `@gotgenes/pi-permission-system` reads it. If that
  package is not installed, the variable is inert and nothing changes.
- **The convention can move.** If that package changes the variable name, gated
  calls in the child fall back to whatever that extension does by default
  (usually "deny, no interactive UI"), and the child reports `blocked`. It does
  not become silently permissive.
- **A different permission extension sees nothing.** Another implementation of
  permission gating will not honour this marker, so an approval ask from a child
  fails closed there. `isolated: true` is the other answer for a host that cannot
  answer asks at all: built-in tools only, no ambient extension, skill, MCP
  server, or AGENTS.md.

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
`--turns`, `--minutes`, `--cost`, `--done`, `--context`, `--verify`,
`--tools`, `--scope`, `--isolated`, `--worktree`, `--resume`, `--cwd`, `--depth`,
`--schema`. `--verify` is the same completion gate the tool takes: it runs inside
the child at `delegate_complete`, and the parent re-runs it with the child's
dropped-environment policy before the claim is accepted.
`/delegate send <id> <text>` is the steering path, the same as `delegate_send`.
The command accepts what the tool schema accepts:
`--turns` is 1-500, `--minutes` is 1-240, and a relative `--cwd` resolves
against the session directory rather than the process working directory. A bare
`--` ends option parsing, so a goal may contain its own `--words`.

Outside the TUI the command waits for the outcome and prints it, because nothing
else keeps a print-mode process alive for a session-scoped child.

## Artifacts

`~/.pi/agent/delegate/<runId>/` (`PI_DELEGATE_HOME` overrides the root):

| File | Written by | Meaning |
|---|---|---|
| `spec.json` | parent | The exact contract the child received, including the child command line. Written once, at admission. |
| `meta.json` | parent | Scope, status, session directory, supervisor identity, owner identity, containment mode. |
| `state.json` | supervisor | Pid, process group, cap, exit, sealed-at. The one record of the child process, sealed atomically. |
| `child.jsonl` | supervisor | The raw child JSON event stream, capped at 32 MiB. |
| `control.jsonl` | supervisor | Compact turn, usage, cost, text, and breaker events. Written even after the raw cap; this is the parent's accounting source. |
| `child.log` | supervisor | The child stderr. |
| `result.json` | child | The verdict: status, summary, evidence or needs, turns, usage, session file. |
| `outcome.json` | parent | The sealed outcome, including structured result and integration metadata, readable after the parent is gone. |
| `changes.patch` | parent | For worktree runs with changes: committed, tracked, and untracked work exported without an automatic commit. |
| `inbox.jsonl` | parent | Steering messages, one JSON line each. The child reads the file at `turn_start`. |
| `owner.lock` | parent | The adoption claim, created with `O_EXCL`. One owner at a time. |

Each file has exactly one writer. `state.json` replaced `pid.json`, `exit.json` and
`log-cap.json`, which described the same process in three files that a reader had
to merge: two writers of one fact is how they disagree. Records written by a
previous version are still read.

Each run directory is created `0700` and every record inside it is written
`0600`. The record holds the goal, the context note, and the child's full output
on a possibly shared machine, so it is private to the user who started it.

Nothing reads a directory after its outcome is sealed, and records are reclaimed
automatically. Retention is bounded three times: a record older than
`PI_DELEGATE_RETENTION_DAYS` (default 7) is removed, once the count passes
`PI_DELEGATE_MAX_RUNS` (default 100) the oldest surplus is removed, and once the
total passes `PI_DELEGATE_MAX_BYTES` (default 512 MiB) the oldest records are
removed until it fits. The byte cap is the one that bounds the worst case:
32 MiB of stdout and 32 MiB of stderr per run times a hundred kept runs is 6.4 GB
that no count or age limit ever reached.

A record is never removed while it can still produce a verdict: a run this
process follows, a record whose supervisor is alive, or one younger than ten
minutes. Deleting a record removes a worktree inside the record root only through
`git worktree remove`, only when it is clean, and only when no other run references
it. A dirty checkout and its record stay in place. Delete old runs whenever you
like; the next session prunes the rest.

Runs recorded before this rename stay in `~/.pi/agent/goal-handoff/`. Nothing
reads them, and the old extension is retired to
`~/.pi/agent/retired-extensions/goal-handoff/`.

### Environment

| Variable | Meaning |
|---|---|
| `PI_DELEGATE_HOME` | Run-record root. Default `<agentDir>/delegate`. |
| `PI_DELEGATE_MAX_RUNS` | Run records kept after pruning. Default 100. |
| `PI_DELEGATE_RETENTION_DAYS` | Age at which a run record is removed. Default 7; 0 disables the age rule. |
| `PI_DELEGATE_MAX_BYTES` | Total bytes across every run record. Default 536870912 (512 MiB); 0 disables the size rule. |
| `PI_DELEGATE_MAX_LIVE` | Concurrent delegations in one session. Default 4, maximum 32. |
| `PI_DELEGATE_MAX_COST_USD` | Default cumulative spend cap per run, in US dollars. Default 0 (off). |
| `PI_DELEGATE_VERIFY_TIMEOUT_MS` | Timeout for the `verify` command. Default 120000. |
| `PI_DELEGATE_KEEP_WORKTREES` | Set to `0` to remove a clean worktree when its run settles. Default: keep. |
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
| `tests/containment.test.mjs` | the containment verdict model, signal-0 probing, a real cancel that must prove the tree gone, `isFailure`. Portable: this is the suite the macOS CI job runs. |
| `tests/gates.test.mjs` | the live-admission gate, the spend cap, verified completion, the adoption claim, steering, worktrees, and typed record reads |
| `tests/result-schema.test.mjs` | the `resultSchema` admission audit and the instance path a rejected value is told |

`tests/support.mjs` holds what every suite needs: temporary directories removed
when the test ends, the `PI_DELEGATE_*` environment restored after each test, and
`waitFor` in place of fixed sleeps. 188 tests, no model and no network.

CI runs the whole suite on Linux against Node 22, 24 and 26, and runs
`tests/containment.test.mjs` plus `tests/gates.test.mjs` on `macos-latest`: those
are the suites that exercise cancellation and adoption where `/proc` does not
exist, which is exactly the platform where absence used to be reported as proof.

No suite needs a model or a network. The lifecycle suites spawn the fake child in
`tests/fixtures/fake-pi.mjs`, which emits a real JSON event stream and seals a
real verdict, and which can also refuse SIGTERM so a grace period is observable; the worker suite drives the real `worker.ts` through
`tests/fixtures/worker-host.mjs`. The e2e suite loads the extension through Pi's
own loader and resolves Pi's host packages from an explicit `PI_HOST_MODULES`
override first, then from the project's own `node_modules`, then from the newest
`~/.pi/agent/managed-runtime/releases` entry, so a clean clone with
`pnpm install` runs it with no configuration.

## Limits

- **Containment is platform-dependent, and the verdict says which one ran.**
  Linux gets full observation: procfs identity, the tag scan, the descendant walk,
  and the owned process group. macOS and other POSIX platforms get the process
  group, which the detached supervisor leads, probed with signal 0: cancellation
  works, and the verdict is `gone` or `leaked` on real evidence. Windows gets
  `taskkill /T` and no observation, so its verdict is `unproven` — the tree is
  asked to die and the parent says so instead of claiming proof. A `setsid(2)`
  child that also clears its environment and loses its parent is out of reach on
  any platform.
- **A delegation is not a sandbox.** The child runs with the parent's authority,
  in the parent's filesystem, with the parent's environment (minus
  `PI_DELEGATE_ENV_DROP`). `tools` and `isolated` bound the surface, not the
  permission.`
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
- **The no-progress rule is a heuristic.** Two identical answers with no tool call
  end the run in either observer; a child that varies its wording while doing
  nothing can still consume its turn budget.