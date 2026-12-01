---
name: delegate
description: Hand a self-contained goal to a fresh child agent under a verification contract, then let its completion wake the session. Use when the work needs many turns in a clean context, when you fan out parallel goals through codemode, when a goal outlives one Pi session, or when a task needs evidence rather than a claim.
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

Each parameter has a schema in `delegate_start`. Shape the contract fields and overrides as follows:

- **goal**: Name the target artifact in one imperative objective: `"Make pnpm test pass in packages/app"` instead of `"look at the tests"`.
- **doneWhen**: State a falsifiable condition: a command exits 0, a test passes, or a file has specific content.
- **verify**: Pass the single command that proves the goal. It gates `delegate_complete`. A failure returns the output to the live child for repair. After a passing claim, the parent independently re-runs the command with the same dropped-environment policy. A parent failure turns the run into `unverified`.
- **resultSchema**: Pass a JSON Schema so codemode gets deterministic structured output. `delegate_start` refuses an unusable schema (an unresolved `$ref`) up front instead of letting it fail every completion. The child must then supply `delegate_complete({ summary, evidence, result })`. `delegate_complete` rejects an invalid result shape and keeps the run alive.
- **context**: Include only non-discoverable facts: prior decisions, exact paths, constraints, and files to leave unchanged. Omit conversation transcripts.
- **Overrides**:
  - When the work is read-only or restricted, pass `tools` (for example `"read,grep"`).
  - When the task is mechanical, pass a cheaper `model` (`provider/id`). Without `model`, the parent passes its own session model explicitly.
  - When a refactor exceeds the 90th-percentile budget (150 turns, 60 minutes), raise `maxTurns`. Split a slow goal instead of raising `timeoutMinutes`.
  - When the run must survive closing Pi, pass `scope: "workspace"`. Only a later session in the same directory re-adopts it.
  - When the host cannot answer permission asks or must exclude ambient extensions, skills, MCP servers, and context files, pass `isolated: true`.
  - When two children would edit the same tree, pass `worktree: true`. Each gets its own checkout and branch. Read `outcome.integration` for status, diff stat, `changes.patch`, and `applyCheck`. Nothing is auto-committed or merged.
  - When the child must decompose its goal, pass `maxDepth` (0-3). Default 0 disables nested delegation. A child stays within the parent's depth, spend, and deadline limits.
  - When the goal continues earlier work, pass `resumeFrom` with the previous run id instead of repeating its context. A worktree-backed run resumes in the same checkout. `resumedFrom` records the lineage. The new run gets a fresh budget.
  - When a run needs a spend cap, pass `maxCostUsd`. A run that crosses the cap ends as `limit`. The cap applies to one run only. A child's cap stays at or below its parent's cap. The platform sums no caps across the tree.

## Steer instead of restarting

`delegate_send(runId, text)` hands a running child one message. The child reads it at its next turn start. Pi queues it with `deliverAs: "steer"`, so it lands before the next model call instead of waiting for settle. Correcting course costs one call. Restarting costs the whole budget and the context.

## At most a few at once

One session keeps `PI_DELEGATE_MAX_LIVE` delegations live, four by default. `delegate_start` refuses a larger fan-out and names the live runs. Fan out in waves, or raise the limit deliberately.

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
| `complete` | The child passed its completion gate. `verified: true` means the parent's independent `verify` run also passed. `"not-run"` means the parent supplied no `verify` command. Structured output is in `result`. | With `verified: true`, report success and consume `result` directly. With `"not-run"`, verify the `evidence` or `result` yourself first. |
| `unverified` | The child claimed completion and the parent's `verify` command failed. | Read `verification.output`. The work is not done, whatever the child said. |
| `blocked` | The child needs a decision, credential, or fact. It is in `needs`, not `evidence`. | Start a new delegation with the answer in `context`, or ask the user. |
| `no_progress` | A circuit breaker fired: repeated call, repeated failure, or two identical idle turns. | Narrow the goal or change the approach instead of restarting the same goal. |
| `limit` | The turn budget or the spend cap ran out before a verdict. | Raise `maxTurns`/`maxCostUsd` or split the goal. |
| `timeout` | The wall clock ran out and the fence stopped the child. | Split the goal into smaller parts. |
| `aborted` | A caller ran `delegate_cancel`. | Stop tracking the run. Read `containment`: `gone` is proof, `leaked` names the survivors, `unproven` means the platform cannot prove absence — report it as unproven. |
| `error` | Spawn failure, child crash, provider error, or missing verdict. | Read `<runDir>/child.log` or `<runDir>/outcome.json` to diagnose the failure. |
| `lost` | An adopted workspace record has no exit and no provable liveness. | Inspect `<runDir>` and re-delegate the remaining work. |
