---
name: delegate
description: Hand one goal to a fresh child agent with its own context window and a verification gate, and get the verified outcome back. Use when a task splits into two or more independent workstreams, when a loop would take more than about fifteen tool calls here, or when a mechanical job fits a cheaper model under a verify command. Waits inline by default; wait false returns a handle.
---

# Delegation

One call hands a goal to a child process with its own context, budget, and
completion contract. Fan out in `codemode`; every outcome prints its next step.

## Delegate when one is true

- **Fan-out >= 2.** Task splits into independent workstreams.
- **Long loop.** Exploration, reverse engineering, or build-and-fix that would
  take more than about fifteen tool calls here.
- **Cheaper mechanical work.** A specified rename, migration, or test backfill
  under a `verify` command, on a cheaper `model`.

Work inline for a 1-5-call edit, work needing the user, or uncommitted
state a child would collide with.

## The contract

- `goal`: the artifact and the end state, not a topic.
- `verify`: the command that proves it. It gates `delegate_complete` inside the
  child and is re-run by the parent; a parent-side failure makes the run
  `unverified`.
- `context`: only what the child cannot discover.
- `worktree: true` when two children would edit one checkout.
- `options`: `model` (`provider/id:level` works), `thinking`, `tools`, `resultSchema`,
  `maxTurns`, `maxCostUsd`, `timeoutMinutes`, `isolated`, `scope: "workspace"`,
  `maxDepth`, `resumeFrom`, `context: "fork" | "exact"`, `request`.

`wait: false` returns a live handle in about a second.

## Fan out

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

Raise `timeout_ms` above the fan-out: an interrupted wait leaves it running.

## Steering and status

`delegate_status` waits without cancelling; `delegate_send` steers it;
`delegate_cancel` stops it and reports containment.
