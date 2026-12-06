# RFC 0001. Contract, Containment, and Runtime Hardening from pi-subagents and pi-durable-subagents

| Field | Value |
|---|---|
| Status | Draft |
| Author | Zhuocheng-Lang |
| Target | `0.4.0` |
| Scope | `src/contract.ts`, `src/capabilities.ts`, `src/exact.ts`, `src/mutations.ts`, `src/identity.ts`, `src/spawn.ts`, `src/supervisor.mjs`, `src/worker.ts`, `src/verify.ts`, `src/run.ts`, `src/registry.ts`, `src/worktree.ts`, `src/retention.ts`, `src/events.ts`, `src/command.ts`, `src/doctor.ts`, `src/index.ts`, `skills/delegate/SKILL.md`, `tests/chaos.test.mjs` |

## Architectural Boundary

`pi-goal-delegate` owns one contract between a parent session and one fresh child process. `codemode` owns orchestration, loops, conditionals, and parallel fan-out. This RFC imports targeted mechanisms proven in `pi-subagents` and `pi-durable-subagents`. It refuses workflow engines, agent profile catalogs, persistent background daemons, and in-process child runners.

## Problem

Six defect groups limit reliability, token efficiency, containment, disk hygiene, and host portability in `pi-goal-delegate` `0.3.2`.

1. `sendToRun` (`src/run.ts:938`), `resumeFrom` (`src/run.ts:745`), and `delegate_start` lose state or duplicate runs across retries. `sendToRun` checks only `existsSync(paths.dir)`, appends to `inbox.jsonl` after `outcome.json` exists, and returns `{ ok: true }` for a dead run. `inboxCount` (`src/run.ts:949`) counts historical lines rather than unconsumed messages. `startRun` with `options.resumeFrom = <runId>` inherits only `previous.worktree` and drops `verify`, `resultSchema`, `model`, `thinking`, `tools`, and `isolated`. Dropping CLI flags invalidates the child session prompt cache. Neither `delegate_start` nor `delegate_send` accepts a caller idempotency key, so a retried `codemode` script starts duplicate children.
2. Cold-start delegation pays a large prompt tax and cannot reuse the parent prompt cache. `skills/delegate/SKILL.md` (~8.3 KB, ~2,100 tokens) duplicates status tables and recovery steps that belong in tool outputs. A parent session that already read twenty files has no way to transfer its conversation history or KV prompt cache into a child.
3. Verification commands escape process containment, and shared-tree runs lack mutation evidence and write guards. `runVerification` (`src/verify.ts:77`) runs `spawn(request.command, [], { shell: true })` and sends `SIGKILL` only to the outer shell (`src/verify.ts:99`). Grandchild test servers survive verification timeouts and hold ports or files open. Runs with `worktree: false` record zero host-measured Git mutations in `seal` (`src/run.ts:423`), cannot detect staged index corruption, and permit concurrent writers in one checkout when a caller omits `worktree: true`.
4. Dirty worktree runs escape cleanup and byte accounting. `exportWorktreeIntegration` (`src/worktree.ts:135`) writes `changes.patch` without committing edits, which leaves `git status --porcelain` non-empty. `removeWorktree` (`src/worktree.ts:122`) refuses dirty checkouts, so `PI_DELEGATE_KEEP_WORKTREES=0` skips removal and `releaseWorktree` (`src/retention.ts:360`) blocks pruning forever. `recordBytes` (`src/retention.ts:144`) also omits `<delegateRoot>/worktrees/<runId>` and leaks `delegate/<runId>` branches.
5. Wall-clock deadlines, unverified model activation, and Linux-only process tables cause false timeouts and silent failures. `watch` (`src/run.ts:661`) measures deadlines with `Date.now()`, so laptop sleep kills healthy runs upon wake while silent deadlocks look identical to long builds. `worker.ts` never checks whether `ctx.model` matches `spec.model` and treats HTTP-200 soft-quota text replies as ordinary assistant turns (`src/worker.ts:148`). `identity.ts` (`src/identity.ts:37`) restricts process-table scanning to Linux `/proc`, leaving macOS without tag scanning and Windows at `observability: "none"`. `writeJsonAtomic` (`src/spawn.ts:210`) also lacks Windows sharing-violation retries.
6. Standalone Bun-compiled `pi` binaries fail to launch delegations, and TUI observability lacks host-upgrade guards and live transcripts. `piCommand` (`src/spawn.ts:256`) matches `/\.(c|m)?js$/u` against virtual bundle paths (`/\$bunfs/root/pi.js`, `B:/~BUN/...`), breaking `checkLauncher` (`src/doctor.ts:154`) and child argv construction. `spawnSupervisor` (`src/spawn.ts:369`) invokes `process.execPath` without `BUN_BE_BUN=1`, booting the `pi` CLI instead of a JavaScript runtime. `index.ts` probes zero `ExtensionAPI` surfaces on load, emits no activity events on `pi.events`, never updates `ctx.ui.setWidget` in `refreshStatus` (`src/index.ts:376`), and lacks an offline real-Pi fault-injection suite.

A concrete failure sequence illustrates how defects 1, 3, and 4 compound in `0.3.2`.

```text
1. delegate_start({ goal: "Fix parser edge case", verify: "pnpm test", worktree: true })
   -> pnpm test times out, outer sh dies, grandchild test server leaks and holds port 3000
   -> child leaves uncommitted edits, calls delegate_blocked("Need target Node version")
2. delegate_send({ runId: "dl_1", text: "Target Node 22" })
   -> appends to dead dl_1/inbox.jsonl and returns { ok: true }
3. delegate_start({ goal: "Target Node 22", options: { resumeFrom: "dl_1" } })
   -> drops verify: "pnpm test", completes with verified: "not-run"
4. Seven days later, pruneRunRecords() scans dl_1
   -> removeWorktree() sees uncommitted edits in worktrees/dl_1, returns false
   -> both dl_1 and worktrees/dl_1 stay on disk forever, counted as ~8 KB instead of ~300 MB
```

## Proposal

This proposal keeps the four-tool surface (`delegate_start`, `delegate_status`, `delegate_send`, `delegate_cancel`) and the single-writer file model in `src/spawn.ts`. Six targeted upgrades resolve the defects above.

### 1. Idempotent Request Keys, Sequenced Inbox Receipts, and Contract-Preserving Resume

Caller-chosen idempotency keys and child-owned inbox receipts prevent duplicate starts and lost steering messages without a background daemon.

1. Add optional `options.request?: string` to `delegate_start` and `request?: string` to `delegate_send`, accepting 1–124 characters matching `/^[A-Za-z0-9][A-Za-z0-9._:-]{0,123}$/u`.
2. Claim `<delegateRoot>/requests/start_<sha256(request)>.json` at `startRun` admission with `openSync(path, "wx", 0o600)`. Store `{ version: 1, key, specDigest, runId, createdAt }`, where `specDigest` hashes canonical start inputs excluding `request` and `wait`. When `EEXIST` occurs, return the existing handle or sealed outcome if `specDigest` matches, or throw `request-conflict` if `specDigest` differs. Prune request records alongside target runs in `retention.ts`.
3. Add `inboxAck: join(dir, "inbox.ack.json")` to `RunPaths` (`src/spawn.ts`). `worker.ts` acts as its sole writer and writes `{ version: 1, seq: number, at: number }` via `writeJsonAtomic` after queuing fresh `inbox.jsonl` lines with `deliverAs: "steer"`.
4. Update `sendToRun(runId, text, options?: { ackMs?: number; request?: string })` (`src/run.ts`) to check terminal state (`existsSync(paths.outcome) || Boolean(stateExit(paths))`) first. Return `{ ok: true, runId, delivery: "missed", seq: null }` without writing when the target has already ended. Deduplicate matching `request` entries in `inbox.jsonl` by message digest, reject mismatched digests with `request-conflict`, and poll `inbox.ack.json` for `ackMs` (`0..3000`, default `500`) to return `"delivered"`, `"queued"`, or `"missed"`.
5. Update `inboxCount(runId)` to return `Math.max(0, totalLines - (ack?.seq ?? 0))` so status lines display pending messages.
6. Update `startRun` (`src/run.ts`) when `options.resumeFrom` names a `dl_*` run with a readable `spec.json`. Inherit `model`, `thinking`, `tools`, `isolated`, `verify`, `resultSchema`, `cwd`, and `worktree` whenever the caller omits them, preserving the child session prompt cache.

### 2. Transition Hints, Compaction-Aware Fork, and Zero-Tax Exact Payload Splicing

Tool results teach recovery actions at state transitions, while `options.context` transfers either effective branch messages or the parent KV prompt cache.

1. Extend `formatOutcome` (`src/run.ts`) with one-line transition hints per terminal status:
   - `blocked` prints `needs` and the exact `resumeFrom` call.
   - `unverified` prints the exit code, the `verification.output` tail, and a `resumeFrom` repair hint.
   - `no_progress` prints the breaker reason from `contract.ts` and advises narrowing or splitting the goal.
   - `limit` and `timeout` print observed usage against the cap and advise splitting the goal or resuming with fresh budget.
2. Shrink `skills/delegate/SKILL.md` from ~8.3 KB to under 2.5 KB (<= 70 lines). Keep only the three delegation triggers, the `codemode` `Promise.all` template with `timeout_ms`, and core contract fields.
3. Add `options.context?: "fresh" | "fork" | "exact"` (default `"fresh"`, normalizing top-level or nested `fork: true` to `context: "fork"`). Reject `"fork"` and `"exact"` when combined with `resumeFrom`.
4. Materialize `<runDir>/fork-session.jsonl` for `context: "fork"` from the parent session's effective context rather than raw branch history. On a compacted branch, copy the latest compaction summary plus entries from `firstKeptEntryId` onward, strip `delegate_*` and `goal_*` custom entries, and pass `--session <runDir>/fork-session.jsonl`.
5. Add `src/exact.ts` for `context: "exact"` following `pi-durable-subagents` payload splicing:
   - Top-level sessions (`!parentSpecPath`) register a non-blocking `before_provider_request` observer (unless `PI_DELEGATE_EXACT_CAPTURE=0`) that ignores 1-token and 16-token `CacheWarmer` payloads and writes `<delegateRoot>/exact/<sessionId>.json` (`0600`, atomic replace, pruned after `maxAgeDays`).
   - `startRun` pins `<runDir>/exact-capture.json` at admission, rejects explicit `options.model` overrides, and degrades to `"fork"` with reason `"no-capture"` or `"api:<name>"` when capture is absent or outside `anthropic-messages` and `openai-responses`.
   - `worker.ts` splices `[...parentConversation, ...childConversation]` onto the pinned parent payload in `before_provider_request`, trimming earliest child `cache_control` markers to stay within Anthropic's 4-breakpoint limit. `context` aborts with `exact-mismatch` on model/API drift before any cold request leaves the host, and `tool_call` enforces the child tool allowlist while blocking `delegate_*` recursion.
   - `parent.tools` omits `delegate_complete` and `delegate_blocked`, so `worker.ts` in active `exact` mode treats non-error `agent_settled` as the completion candidate. It runs `verify` and `resultSchema` checks on parsed JSON output and queues a `followUp` repair prompt on failure. `RunOutcome.exact` records `{ mode: "exact" | "rebuilt", reason?, captureSha256?, ageMsAtLaunch?, firstCacheRatio? }`.

### 3. Contained Verification Gates, Workspace Mutations, and Shared-Tree Writer Guard

Verification commands run inside fenced process trees, while shared checkouts gain mutation measurements and concurrent-writer protection.

1. Upgrade `runVerification` (`src/verify.ts`) to spawn every child-side and parent-side `verify` command with `detached: true` and `PI_DELEGATE_RUN=<runId>:verify:<side>:<attempt>`. Capture the gate root `ProcessIdentity` and run `fence()` from `src/identity.ts` inside `finally` on exit, timeout, or abort. Record `containmentVerdict` and `leakedPids` on `VerificationRecord`, and downgrade `verified` to `false` if gate descendants leak.
2. Add `src/mutations.ts` using `git -c core.fsmonitor=false` so status probes never start repository `fsmonitor` daemons. Capture `WorkspaceSnapshot` (`head`, `indexTree` from `git write-tree`, and porcelain path hashes) at `startRun` and compute `mutations` on `RunOutcome` at `seal`:
   ```ts
   interface MutationReport {
     headBefore?: string;
     headAfter?: string;
     headMoved: boolean;
     indexChanged: boolean;
     changedFiles: string[];
     untrackedFiles: string[];
     truncated: boolean;
   }
   ```
3. Add three optional gate controls in `options`:
   - `preserveIndex?: boolean` downgrades `complete` to `unverified` when `mutations.indexChanged` is `true` on `worktree: false`.
   - `expectChanges?: boolean` downgrades `complete` to `unverified` when `!headMoved && changedFiles.length === 0 && untrackedFiles.length === 0`.
   - `verifyJson?: boolean` parses `verify` `stdout` as JSON when `verify` exits `0`, validates against `resultSchema` when present, stores the value in `outcome.result`, and marks malformed or non-conforming output `unverified`.
4. Add a shared-tree writer guard in `RunRegistry.start` (`src/registry.ts`). Treat a run as a writer when `!worktree` and `tools` is unset or permits tools outside `read,grep,find,ls`. Refuse admission when another live session run already writes to the same Git root or `cwd`, unless the caller passes `options.allowSharedWrite: true`. The refusal names the holder `runId` and recommends `worktree: true` or `tools: "read,grep,find,ls"`.

### 4. Clean-Aware Worktree Admission, Sealed Cleanup, and Full Byte Accounting

Worktree lifecycle management separates uncaptured edits (never deleted) from sealed patch artifacts (eligible for policy cleanup).

1. Extend `options` with `baseRef?: string` (default `"HEAD"`), validated via `git rev-parse --verify <baseRef>^{commit}` before checkout creation. Record `sourceDirtyPaths: string[]` on `WorktreeRef` at `createWorktree` using `git -c core.fsmonitor=false status --porcelain`, and warn in `WorktreeIntegration` when `changes.patch` overlaps `sourceDirtyPaths`.
2. Extend `WorktreeIntegration` (`src/worktree.ts`) with seal metadata:
   ```ts
   interface WorktreeIntegration {
     // existing fields...
     captured: boolean;
     patchBytes?: number;
     patchSha256?: string;
     unmergedCommits: number;
     keptBranchTip?: string;
     overlappingDirtyPaths?: string[];
   }
   ```
   Set `captured = true` only when `clean === true` or `changes.patch` writes cleanly and verifies on disk.
3. Replace the clean-only check in `removeWorktree` with a two-tier rule:
   - Unsealed runs (`!outcome`) or runs with `integration.error` or `!integration.captured` require empty `git status` and keep both checkout and branch.
   - Sealed runs with `integration.captured && !integration.error` run `git worktree remove --force` under `PI_DELEGATE_KEEP_WORKTREES=0` at `seal()` and during `retention.ts` pruning. Delete `refs/heads/delegate/<runId>` when `unmergedCommits === 0`, or retain the branch and record `keptBranchTip = head` when `unmergedCommits > 0`.
4. Include bounded `recordBytes(worktree.path)` scans in `Candidate.bytes`, `liveBytes`, and `RetentionScan` (`src/retention.ts`, `src/doctor.ts`) so `PI_DELEGATE_MAX_BYTES` and `/delegate doctor` report real disk usage.

### 5. Monotonic Active-Time Accounting, Cross-Platform Containment, and Model Guards

Monotonic active clocks, cross-platform process tables, and child-side model/quota guards eliminate sleep timeouts, `unproven` containment blind spots, and silent fallback runs.

1. Replace `Date.now()` wall-clock budget checks in `contract.ts`, `worker.ts`, and `run.ts` with `ActiveClock` backed by `performance.now()`. Advance active time on JSONL events, log growth, or positive child-tree `cpuMs` delta during open tool calls. Clamp silent suspend gaps so host sleep never triggers false `timeout` kills. Record `RunProgress.stalled = { sinceMs, toolName }` after `PI_DELEGATE_STALL_MS` (default 10 minutes) without events, log growth, or `cpuMs` progress.
2. Add optional `PI_DELEGATE_MIN_FREE_MB` admission checking in `registry.ts` (default `0`, disabled), reading Linux `/proc/meminfo` `MemAvailable`, macOS `vm_stat`, or Windows `FreeVirtualMemory` before spawning a child.
3. Extend `worker.ts` with `ensureSelectedModel` before turn 1, polling up to 5 seconds with one offline `ctx.modelRegistry.refresh` retry for async extension providers. Abort immediately as `error` (`model-unavailable`) when `ctx.model` disagrees with `spec.model`. Match tool-free assistant replies in `message_end` against `PI_DELEGATE_EXHAUSTED_PATTERNS` so HTTP-200 soft-quota notices abort cleanly as `error` (`quota-exhausted`) without polluting session context.
4. Upgrade `src/identity.ts` on macOS via `/bin/ps -axEww -o pid=,ppid=,lstart=,time=,stat=,command=` (`LC_ALL=C`) for `(pid, lstart)` identity, `cpuMs`, tag scans, and descendant walks, and on Windows via CIM `Win32_Process` `(ProcessId, ParentProcessId, CreationDate)` snapshots with creation-guarded termination.
5. Wrap `writeJsonAtomic` (`src/spawn.ts`, `src/supervisor.mjs`, `src/worker.ts`) with `retryWinSharingSync` (`Atomics.wait` backoff up to 2,000 ms on `win32` `EPERM` / `EACCES` / `EBUSY`, zero delay on POSIX) and unlink leftover `.tmp` files on failure.

### 6. Standalone Launcher, Host Capability Probe, Native TUI Watch, and Chaos Suite

Standalone compiled binaries, Pi upgrade guards, native TUI transcript rendering, and real-process fault injection complete runtime parity.

1. Add `isVirtualBundleEntry` in `src/spawn.ts` matching `/^\/\$bunfs\//u` and `/^[a-zA-Z]:[/\\]~BUN[/\\]/u` so `piCommand()` returns `{ command: process.execPath, prefix: [] }`. Spawn `supervisor.mjs` with `BUN_BE_BUN: "1"` on standalone Bun hosts (when `PI_DELEGATE_NODE_COMMAND` is unset), delete `BUN_BE_BUN` inside `supervisor.mjs` before spawning `spec.child`, and update `checkLauncher` in `src/doctor.ts`.
2. Add `src/capabilities.ts` to probe Tier 0 execution surfaces (`on`, `registerTool`, `sendMessage`, `setActiveTools`) and Tier 2 TUI surfaces (`AssistantMessageComponent`, `ToolExecutionComponent`, `ctx.ui.custom`, `ctx.ui.setWidget`) on load. Missing Tier 2 surfaces degrade only the rich TUI watcher. Missing Tier 0 surfaces disable registration cleanly with one exact message.
3. Emit `pi.events.emit("delegate:activity", { sessionId, busy, live, costUsd })` from `src/index.ts` on run state changes and `session_shutdown` so status-bar and title extensions track background `wait: false` delegations and cumulative session spend.
4. Install the `delegate` editor dock widget once at `session_start` and call `tui.requestRender()` when rendered rows change, preserving widget stacking order above powerline bars. Upgrade `/delegate` and `/delegate inspect [id|prefix]` (`src/command.ts`) with a full-screen `ctx.ui.custom` overlay rendering `child.jsonl` via `AssistantMessageComponent` and `ToolExecutionComponent`. Degrade to formatted `control.jsonl` and `child.log` tails when Tier 2 surfaces are absent, and provide inline `s` steer and `x` cancel keys.
5. Add `tests/chaos.test.mjs` driving real `pi`, `supervisor.mjs`, and `worker.ts` processes offline against `@earendil-works/pi-ai` `fauxProvider` in a temporary `PI_DELEGATE_HOME`. Inject parent kills with workspace re-adoption, dropped streams, soft-quota replies, grandchild-spawning `verify` timeouts, `request` retry races, and dirty-worktree prunes. Keep the evidence directory automatically whenever an invariant fails.

## Alternatives

| Alternative | Cost | Reason for rejection |
|---|---|---|
| Add a blocking child tool `delegate_ask` (like `contact_supervisor` or `ask`) | Deadlocks under default `wait: true` while the parent blocks in `codemode`, or requires a hibernation daemon under `wait: false`. | `delegate_blocked` plus contract-preserving `resumeFrom` works identically in both modes with zero idle processes. |
| Collapse the four `delegate_*` tools into one `delegate({ args })` tool | Replaces typed `codemode` calls (`tools.delegate_start`, `tools.delegate_send`) with an untyped dispatch bag to save < 2 KB. | Shrinking `SKILL.md` and adding transition hints captures cold-start token savings while keeping typed `codemode` APIs. |
| Introduce a persistent background orchestrator daemon (like `pi-durable-subagents`) | Adds daemon lifecycle, version-skew handshakes, outbox ledgers, and cross-session state locks. | Detached per-run `supervisor.mjs` plus `O_EXCL` request claims give process survival and retry idempotency with zero daemon state. |
| Write `inbox` consumption events from `worker.ts` into `control.jsonl` | Breaks single-writer ownership (`supervisor.mjs` owns `control.jsonl`) and risks interleaved writes. | A child-owned atomic `inbox.ack.json` preserves strict single-writer ownership with zero supervisor changes. |
| Unify parent and child tool declarations so `fork` hits the parent KV cache | Forces every parent session (even sessions that never delegate) to declare `delegate_complete` and `delegate_blocked` in its prompt prefix. | `context: "exact"` splices the captured parent payload in `before_provider_request` and achieves KV cache hits at zero parent prefix cost. |
| Queue concurrent shared-tree writers silently behind a per-repo lock | Defeats `Promise.all` parallelism under `wait: true` and starts the second child on top of the first child's uncommitted edits. | Fast admission refusal in `RunRegistry.start` catches missing `worktree: true` in < 10 ms at zero token spend. |
| Skip parent-side `verify` when `childVerification` passed and workspace trees match | Trusts child-written `result.json` and misses tests that passed only because a child background process was still alive. | Parent-side `verify` after child exit and group teardown remains a core trust boundary. |
| Compile a per-launch `.NET` Job Object host executable on Windows with `csc.exe` | Adds runtime C# compilation latency, temp executable management, and antivirus friction to a lightweight package. | CIM `(pid, CreationDate)` snapshots plus creation-guarded tree termination provide verified Windows containment without runtime compilation. |

## Cost

1. `startRun` and `seal` execute `git -c core.fsmonitor=false status --porcelain` and `git write-tree` (~15–40 ms on typical repositories) to compute `mutations`. Non-Git directories skip both calls.
2. Top-level sessions with `exact` capture enabled serialize the latest provider payload asynchronously after each turn to `<delegateRoot>/exact/<sessionId>.json`. Setting `PI_DELEGATE_EXACT_CAPTURE=0` disables capture writes completely.
3. Contained `verify` runs add a `fence()` check after command exit (< 5 ms when no grandchildren survive, bounded to 2,000 ms when reaping leaked descendants).
4. `scanRetention` walks `<delegateRoot>/worktrees/<runId>` with a bounded entry budget so large `node_modules` trees cannot stall `session_start` or `/delegate doctor`.

## Implementation Order

Each slice lands as an independent pull request gated by `pnpm run verify`:

1. Pull request 1 (Portability, Capabilities, and Contained Gates) delivers `isVirtualBundleEntry`, `BUN_BE_BUN=1` supervisor launch, `src/capabilities.ts`, `retryWinSharingSync`, macOS/Windows `identity.ts` process tables, and fenced `runVerification`.
2. Pull request 2 (Worktree Seal and Retention) delivers `baseRef`, `sourceDirtyPaths`, `captured`, `unmergedCommits`, `keptBranchTip`, two-tier `removeWorktree`, and bounded worktree byte accounting.
3. Pull request 3 (Idempotent Requests, Steering Receipts, and Resume Inheritance) delivers `options.request` `O_EXCL` claims, `inbox.ack.json`, sequenced `sendToRun`, pending `inboxCount`, and `spec.json` inheritance on `resumeFrom`.
4. Pull request 4 (Mutations, Shared-Tree Writer Guard, and Active-Time/Model Guards) delivers `src/mutations.ts`, `preserveIndex`, `expectChanges`, `verifyJson`, shared-tree writer refusal, `ActiveClock` + `cpuMs` stall telemetry, `PI_DELEGATE_MIN_FREE_MB`, `ensureSelectedModel`, and `PI_DELEGATE_EXHAUSTED_PATTERNS`.
5. Pull request 5 (Self-Teaching Hints, Compaction Fork, and Exact Payload Splicing) delivers `formatOutcome` transition hints, `SKILL.md` reduction, `options.context: "fresh" | "fork" | "exact"`, and `src/exact.ts`.
6. Pull request 6 (Native TUI Watch, Activity Bus, and Offline Chaos Suite) delivers single-install dock updates, `delegate:activity` events, the `AssistantMessageComponent` / `ToolExecutionComponent` watch overlay, and `tests/chaos.test.mjs`.

## Open Questions

1. Should `retention.ts` cap `worktree` directory byte-scanning at 10,000 `lstat` calls per checkout (marking larger trees as `>= cap` for byte pruning) so `node_modules/` or `target/` cannot slow `session_start`?
2. Should `preserveIndex` default to `true` whenever `worktree: false` and the parent Git index was clean at admission, or stay opt-in under `options.preserveIndex`?
3. When `retention.ts` prunes an expired run whose `unmergedCommits > 0`, should it always keep `refs/heads/delegate/<runId>` and log `keptBranchTip`, or delete unmerged branches after `maxAgeDays`?
4. Should `context: "exact"` accept a structured sentinel block (for example `{"delegate_blocked": {"reason": "...", "needs": "..."}}`) so an exact child can transition to `blocked` without a `delegate_blocked` tool schema?

## Evidence

- `src/run.ts` (lines 423–530, 661–768, 926–956) shows `seal`, `verifyClaim`, `Date.now()` deadline watching, partial `resumeFrom` inheritance, dead-run `sendToRun`, and cumulative `inboxCount`.
- `src/verify.ts` (lines 77–115) and `src/identity.ts` (lines 37–68, 403–447) show unfenced `shell: true` verification spawns and Linux-only process-table observability.
- `src/worktree.ts` (lines 95–195) and `src/retention.ts` (lines 144–160, 360–395) show clean-only `removeWorktree` refusal against uncommitted `changes.patch` exports and omitted worktree byte accounting.
- `src/spawn.ts` (lines 210–285, 369–387), `src/supervisor.mjs`, `src/worker.ts` (lines 148–155, 397–495), `src/doctor.ts` (lines 142–165), and `src/index.ts` (lines 376–420) show single-attempt `renameSync`, virtual bundle argv handling, unverified child model activation, and absent capability/activity hooks.
- `pi-durable-subagents` `1.8.0` (`4f7bcc0`) reference implementations live in `src/agent/exact/` (`session.ts`, `capture.ts`, `splice.ts`, `child.ts`), `src/orchestrator/executor/effects/gate.ts`, `src/orchestrator/executor/time.ts`, `src/orchestrator/executor/memory.ts`, `src/platform/proctable.ts`, `src/kernel/fsx.ts`, `src/requests.ts`, `src/agent/child.ts`, `src/agent/capabilities.ts`, `src/ui/index.ts`, and `src/cli/chaos/index.ts`.
- `pi-subagents` reference implementations live in `docs/tool-reference.md`, `docs/workflows.md`, `docs/standalone-background.md`, `test/unit/fork-tool-declarations.test.ts`, and `test/unit/mutation-evidence.test.ts`.
