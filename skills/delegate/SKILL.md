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
- **context**: Include only non-discoverable facts: prior decisions, exact paths, constraints, and files to leave unchanged. Omit conversation transcripts.
- **Overrides**:
  - When the work is read-only or restricted, pass `tools` (for example `"read,grep"`).
  - When the task is mechanical, pass a cheaper `model` (`provider/id`). Without `model`, the parent passes its own session model explicitly.
  - When a refactor exceeds the 90th-percentile budget (150 turns, 60 minutes), raise `maxTurns`. Split a slow goal instead of raising `timeoutMinutes`.
  - When the run must survive closing Pi, pass `scope: "workspace"`. Only a later session in the same directory re-adopts it.
  - When the host cannot answer permission asks or must exclude ambient extensions, skills, MCP servers, and context files, pass `isolated: true`.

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
| `complete` | The child called `delegate_complete`. | Verify the `evidence` (run the command or read the diff) before reporting success. |
| `blocked` | The child needs a decision, credential, or fact. | Start a new delegation with the answer in `context`, or ask the user. |
| `no_progress` | A circuit breaker fired: repeated call, repeated failure, or two identical idle turns. | Narrow the goal or change the approach instead of restarting the same goal. |
| `limit` | The turn budget ran out before a verdict. | Raise `maxTurns` or split the goal. |
| `timeout` | The wall clock ran out and the fence stopped the child. | Split the goal into smaller parts. |
| `aborted` | A caller ran `delegate_cancel`. | Stop tracking the run. |
| `error` | Spawn failure, child crash, provider error, or missing verdict. | Read `<runDir>/child.log` or `<runDir>/outcome.json` to diagnose the failure. |
| `lost` | An adopted workspace record has no exit and no provable liveness. | Inspect `<runDir>` and re-delegate the remaining work. |
