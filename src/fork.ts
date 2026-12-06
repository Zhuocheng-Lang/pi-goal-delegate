/**
 * fork.ts - hand a child the parent's conversation without handing it the noise.
 *
 * A fresh child pays a cold start: it re-reads, re-explores, and re-derives what
 * the parent already knows. `context: "fork"` gives it the parent's effective
 * context instead - the compacted view a parent would see if it kept going, not
 * the raw branch history.
 *
 * Two rules make that view what it claims to be:
 *
 * 1. On a compacted branch the effective context is the latest summary plus the
 *    entries the summary kept (`firstKeptEntryId` onward). Copying everything
 *    before the summary would hand the child the tokens compaction removed.
 * 2. A delegation's own bookkeeping - the completion contract, goal state, the
 *    completion message - is stripped. It describes the parent's turn loop, not
 *    the work, and a child that reads it starts managing its parent's state.
 *
 * The output is a Pi session file: the header line, then one entry per line. Pi
 * loads it with `--session <path>`, so nothing new is invented here.
 */

/** A Pi session header, as the session manager writes it. */
export interface ForkHeader {
	type?: string;
	id: string;
	timestamp?: string;
	cwd?: string;
	version?: number;
	[key: string]: unknown;
}

/** Any session entry, read loosely: this module copies them, it does not interpret them. */
export interface ForkEntry {
	type?: string;
	id?: string;
	customType?: string;
	summary?: string;
	firstKeptEntryId?: string;
	[key: string]: unknown;
}

/**
 * Custom entry prefixes that belong to a delegation's bookkeeping, not to the
 * work.
 *
 * Both spellings are listed because both are in use: this package and pi-goal
 * write `delegate-completion` and `goal-state`, while an older recording wrote
 * `delegate_*`. A prefix list that only knew one of them would leak the other
 * into a child's context.
 */
export const STRIPPED_CUSTOM_PREFIXES: readonly string[] = ["delegate_", "delegate-", "goal_", "goal-"];

/** Whether an entry is a delegation's own bookkeeping. */
export function isDelegateBookkeeping(entry: ForkEntry): boolean {
	if (entry.type !== "custom" && entry.type !== "custom_message") return false;
	const customType = entry.customType;
	if (typeof customType !== "string") return false;
	return STRIPPED_CUSTOM_PREFIXES.some((prefix) => customType.startsWith(prefix));
}

/**
 * The entries that make up the parent's effective context.
 *
 * Nothing compacted keeps every entry. A compacted branch keeps the latest
 * summary and the entries from the id it says it kept - which is exactly the
 * view the parent's own next request would use.
 */
export function effectiveEntries(entries: readonly ForkEntry[]): ForkEntry[] {
	const kept: ForkEntry[] = [];
	let compactionIndex = -1;
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		if (entries[index]?.type === "compaction") {
			compactionIndex = index;
			break;
		}
	}
	if (compactionIndex < 0) {
		kept.push(...entries);
	} else {
		const summary = entries[compactionIndex] as ForkEntry;
		kept.push(summary);
		const firstKept = typeof summary.firstKeptEntryId === "string" ? summary.firstKeptEntryId : undefined;
		if (firstKept) {
			const from = entries.findIndex((entry) => entry.id === firstKept);
			// A summary whose kept entry is gone keeps only the summary: a partial
			// tail with no anchor is worse than the summary alone. The summary entry
			// itself is copied once, at the head, not again where it sits in the tail.
			if (from >= 0) kept.push(...entries.slice(from).filter((entry) => entry !== summary));
		}
	}
	return kept.filter((entry) => !isDelegateBookkeeping(entry));
}

/**
 * A session file body for the child: header, then the effective entries.
 *
 * Entry ids are kept as they are. The child's own session appends after them,
 * and a rewritten id would break the parent links the loader follows.
 */
export function renderForkSession(header: ForkHeader | undefined, entries: readonly ForkEntry[], cwd: string): string {
	const effective = effectiveEntries(entries);
	const sessionHeader: ForkHeader = {
		type: "session",
		...(header?.version !== undefined ? { version: header.version } : {}),
		id: `fork-${header?.id ?? "parent"}-${Date.now().toString(36)}`,
		timestamp: new Date().toISOString(),
		cwd,
		...(header?.id ? { parentSession: header.id } : {}),
	};
	const lines = [JSON.stringify(sessionHeader), ...effective.map((entry) => JSON.stringify(entry))];
	return `${lines.join("\n")}\n`;
}
