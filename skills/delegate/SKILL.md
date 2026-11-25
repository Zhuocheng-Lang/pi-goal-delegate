---
name: delegate
description: Hand a self-contained goal to a fresh child agent under a verification contract, then let its completion wake the session. Use for work worth many turns in a clean context, for parallel fan-out through codemode, for a goal that should outlive one Pi session, and whenever a task needs evidence rather than a claim.
---

# Delegation

A delegation hands one goal to a fresh child Pi process: no conversation history,
a budget, and a contract that says when it is done and what proves it. The parent
gets a handle in about a second; the child's completion wakes the session as a
message.

## Decide before you delegate

Delegate when all three hold:

- The goal is self-contained: you can state it without this conversation.
- The work is worth many turns in a clean context. The measured median is 110
  turns and 18 minutes per delegation.
- Someone else can verify the result: a command, a test, a diff.

Do it inline when the answer is one tool call, when the user must answer at every
step, or when the work depends on details only this conversation has.

## Write the contract

- **goal**: one objective, imperative, self-contained. Name the artifact, not the
  activity: "Make `pnpm test` pass in packages/app", not "look at the tests".
- **doneWhen**: a condition a stranger can check: a command exits 0, a file
  exists with specific content, a test passes. "It works" is not a criterion.
- **context**: only the facts the child cannot discover itself: decisions already
  made, paths, constraints, what not to touch. 4000 characters maximum. Never
  paste the conversation into it.
- **tools**: narrow the allowlist when the work is read-only (`read,grep`) or
  must not run commands. `delegate_complete` and `delegate_blocked` are always
  kept.
- **model**: name a cheaper model for mechanical work. Pass it explicitly; a
  child does not reliably inherit the parent session model.
- **maxTurns** / **timeoutMinutes**: 150 / 60 cover the measured 90th percentile.
  Raise `maxTurns` for a large refactor; a longer wall clock rarely helps a
  child that is stuck.
- **isolated**: true when the host cannot answer permission asks, or when the
  child must not inherit ambient extensions, skills, MCP servers, or AGENTS.md.

## Choose the scope

- `session` (default) reaps the child when this Pi quits and survives `/reload`.
  Right for almost every delegation.
- `workspace` lets the child outlive Pi and be re-adopted by the next session in
  the same directory. Use it for a long run the user may close the terminal on.
  Adoption is directory-scoped: a session started elsewhere never adopts it.

## Fan out in codemode, wait outside it

```js
const goals = [
  { goal: "Make pnpm test pass in packages/api", doneWhen: "pnpm --dir packages/api test exits 0" },
  { goal: "Make pnpm test pass in packages/web", doneWhen: "pnpm --dir packages/web test exits 0" },
];
const handles = await Promise.all(goals.map((goal) => tools.delegate_start(goal)));
return handles.map((handle) => handle.runId);
// End the turn. One delegate-completion message wakes you when they settle.
```

Fan-out policy belongs to codemode. This extension owns the contract with one
child and nothing about orchestration.

## Wait correctly

1. **Starting is not waiting.** `delegate_start` returns after admission plus a
   bounded inline window. It never waits for the goal.
2. **A tool-call wait is bounded and narrow.** `delegate_await` blocks at most 50
   seconds because a codemode script has a 60-second budget. Its expiry cancels
   nothing; the child keeps working.
3. **The long wait is ending the turn.** Completion arrives as a
   `delegate-completion` message before the next model call, coalesced across
   runs. One message for twelve runs is one decision, not twelve.
4. **One long await per script at most**, and leave room in the script budget.
   Do not loop on `delegate_await` to simulate a longer wait.

## Read the outcome

| Status | What it means | What to do next |
|---|---|---|
| `complete` | The child called `delegate_complete`. | Verify the evidence before you report success. |
| `blocked` | The child needs a decision, credential, or fact. | Answer with a new delegation that carries it, or ask the user. |
| `no_progress` | A circuit breaker fired: repeated call, repeated failure, or two identical idle turns. | Do not restart the same goal. Narrow it or change the approach. |
| `limit` | The turn budget ran out before a verdict. | Raise `maxTurns` or split the goal. |
| `timeout` | The wall clock ran out. The parent enforced it with the fence. | Split the goal; a longer clock rarely fixes a stuck child. |
| `aborted` | Someone called `delegate_cancel`. | Nothing to read. |
| `error` | Spawn failure, child crash, provider error, or no verdict. | Read `delegate.log` output or the run record. |
| `lost` | An adopted workspace record with no exit and no provable liveness. | Never treat it as complete. Check the run record, then re-delegate. |

Outcomes carry `turns`, `toolCalls`, and `usage` (`input`, `output`,
`cacheRead`, `cacheWrite`, `totalTokens`, `cost`), folded from the child's own
event stream.

## Verify what came back

A summary is a claim; `evidence` is where the child says what it ran. When the
result matters, read the diff or run the check yourself. A delegation that
reports `complete` without evidence is a delegation to review, not to trust.

## Cost, records, and cleanup

Every run writes `~/.pi/agent/delegate/<runId>/`: the spec, the argv, the child
event stream, the child stderr, the verdict, and the sealed outcome. Retention is
bounded by count and age (100 records and 7 days by default;
`PI_DELEGATE_MAX_RUNS` and `PI_DELEGATE_RETENTION_DAYS` override it). A record
whose child can still report a verdict is never removed.

## The command

```text
/delegate Fix the login error handling and add a regression test --turns 60
/delegate Update every caller of parseConfig --done "pnpm test exits 0"
/delegate                          list delegations in this session
/delegate read <id|prefix>         one run in full
/delegate log <id|prefix>          tail the child stderr
/delegate cancel <id|prefix|all>   cancel with the ladder
```

Options: `--model`, `--turns` (1-500), `--minutes` (1-240), `--done`,
`--context`, `--tools`, `--scope`, `--isolated`, `--cwd`. A relative
`--cwd` resolves against the session directory.

## Do not

- Do not delegate a goal that needs this conversation's history.
- Do not hold a tool call open for a delegation: a goal takes minutes.
- Do not treat an expired `delegate_await` as a failed delegation.
- Do not start a second delegation for a goal that is already running.
- Do not report a child's `complete` as your own verified result.
