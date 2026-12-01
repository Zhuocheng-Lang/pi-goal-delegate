---
name: delegate
description: Hand a self-contained goal to a fresh child agent under a verification contract, then let its completion wake the session. Use for work worth many turns in a clean context, for parallel fan-out through codemode, for a goal that outlives one Pi session, and whenever a task needs evidence rather than a claim.
---

# Delegation

A delegation hands one goal to a fresh child Pi process with no conversation history, a budget, and a completion contract. The parent gets a handle in about a second. The child completion wakes the session as a `delegate-completion` message.

## Decide before you delegate

Delegate when all three hold:

- The goal is self-contained: you can state it without this conversation.
- The work needs many turns in a clean context (the measured median is 110 turns and 18 minutes).
- A command, test, or diff can verify the result.

When a task takes one tool call, needs user input at each step, or requires this conversation, work inline.

## Write the contract

Each parameter has a schema in `delegate_start`. Shape the three contract fields and overrides as follows:

- **goal**: Name the target artifact in one imperative objective: `"Make pnpm test pass in packages/app"` instead of `"look at the tests"`.
- **doneWhen**: State a falsifiable condition: a command exits 0, a test passes, or a file has specific content.
- **verify**: When a single command proves the goal, pass it here. The parent runs it after the child claims completion, and a non-zero exit turns the run into `unverified`. `doneWhen` is prose for the child; `verify` is the check the parent actually runs.
- **context**: Include only non-discoverable facts: prior decisions, exact paths, constraints, and files to leave unchanged. Omit conversation transcripts.
- **Overrides**:
  - When the work is read-only or restricted, pass `tools` (for example `"read,grep"`).
  - When the task is mechanical, pass a cheaper `model` (`provider/id`). Without `model`, the parent passes its own session model explicitly.
  - When a refactor exceeds the 90th-percentile budget (150 turns, 60 minutes), raise `maxTurns`. Split a slow goal instead of raising `timeoutMinutes`.
  - When the run must survive closing Pi, pass `scope: "workspace"`. Only a later session in the same directory re-adopts it.
  - When the host cannot answer permission asks or must exclude ambient extensions, skills, MCP servers, and context files, pass `isolated: true`.
  - When two children would edit the same tree, pass `worktree: true`. Each gets its own checkout and branch, recorded in `outcome.worktree`.
  - When the goal continues earlier work, pass `resumeFrom` with the previous run id instead of repeating its context.
  - When spend must be bounded, pass `maxCostUsd`. A run that crosses it ends as `limit`.

## Steer instead of restarting

`delegate_send(runId, text)` hands a running child one message. It is read at the
child's next turn start, so it redirects work already in progress. Correcting
course costs one call; cancelling and starting again costs the whole budget and
the context.

## At most a few at once

One session keeps `PI_DELEGATE_MAX_LIVE` delegations live, four by default. A
larger fan-out is refused with the live runs named. Fan out in waves, or raise the
limit deliberately.

## Fan out in codemode, wait outside it

```js
const goals = [
  { goal: "Make pnpm test pass in packages/api", doneWhen: "pnpm --dir packages/api test exits 0" },
  { goal: "Make pnpm test pass in packages/web", doneWhen: "pnpm --dir packages/web test exits 0" },
];
const handles = await Promise.all(goals.map((goal) => tools.delegate_start(goal)));
return handles.map((handle) => handle.runId);
// End the turn. One coalesced delegate-completion message wakes you when they settle.
```

Keep each codemode script to at most one `delegate_await` call within the 60-second script budget. When a goal takes minutes, end the turn after `delegate_start` instead of looping on `delegate_await`.

## Handle the outcome

| Status | Meaning | Next action |
|---|---|---|
| `complete` | The child called `delegate_complete`. `verified: true` means the parent's own check passed; `"not-run"` means there was no check to run. | With `verified: true`, report success. With `"not-run"`, verify the `evidence` (run the command or read the diff) yourself first. |
| `unverified` | The child claimed completion and the parent's `verify` command failed. | Read `verification.output`; the work is not done, whatever the child said. |
| `blocked` | The child needs a decision, credential, or fact. It is in `needs`, not `evidence`. | Start a new delegation with the answer in `context`, or ask the user. |
| `no_progress` | A circuit breaker fired: repeated call, repeated failure, or two identical idle turns. | Narrow the goal or change the approach instead of restarting the same goal. |
| `limit` | The turn budget or the spend cap ran out before a verdict. | Raise `maxTurns`/`maxCostUsd` or split the goal. |
| `timeout` | The wall clock ran out and the fence stopped the child. | Split the goal into smaller parts. |
| `aborted` | A caller ran `delegate_cancel`. | Stop tracking the run. Read `containment`: `gone` is proof, `leaked` names the survivors, `unproven` means the platform cannot prove absence — report it as unproven. |
| `error` | Spawn failure, child crash, provider error, or missing verdict. | Read `<runDir>/child.log` or `<runDir>/outcome.json` to diagnose the failure. |
| `lost` | An adopted workspace record has no exit and no provable liveness. | Inspect `<runDir>` and re-delegate the remaining work. |
