/**
 * capabilities.ts - probe the Pi surfaces this extension calls, before it calls
 * them.
 *
 * Two silent failures motivated this module. A Pi upgrade renamed a UI export,
 * and the watch view threw on the first frame instead of saying which export
 * was gone. A second upgrade dropped an execution hook, and four tools that
 * could not work were registered anyway: the model called them, and the failure
 * arrived as a protocol error inside a child.
 *
 * The probe is by tier, because the two failures cost different things:
 *
 *   tier 0  execution: the tools, the message channel, the tool allowlist.
 *           Missing one means registration must not happen at all.
 *   tier 2  the rich watch view: native message and tool components, and the
 *           two ctx.ui surfaces the overlay uses. Missing one costs the TUI
 *           watcher only; /delegate degrades to formatted text.
 *
 * Nothing here throws on a missing surface, and nothing here reports a missing
 * surface as an empty list: the report names exactly what it did not find.
 */

/** One Pi surface this package depends on. */
export interface Surface {
	tier: 0 | 2;
	/** Where the surface should exist: the extension API, a module, or a UI context. */
	where: "ExtensionAPI" | "ui" | string;
	name: string;
}

/**
 * Every surface, in the order a failure should be read.
 *
 * `sendMessage` is the completion channel and `setActiveTools` is how a child
 * keeps its protocol tools; `on` and `registerTool` are the whole extension
 * seam. The UI surfaces are what the native watch overlay renders with.
 */
export const SURFACES: readonly Surface[] = [
	{ tier: 0, where: "ExtensionAPI", name: "on" },
	{ tier: 0, where: "ExtensionAPI", name: "registerTool" },
	{ tier: 0, where: "ExtensionAPI", name: "sendMessage" },
	{ tier: 0, where: "ExtensionAPI", name: "setActiveTools" },
	{ tier: 2, where: "@earendil-works/pi-coding-agent", name: "AssistantMessageComponent" },
	{ tier: 2, where: "@earendil-works/pi-coding-agent", name: "ToolExecutionComponent" },
	{ tier: 2, where: "ui", name: "custom" },
	{ tier: 2, where: "ui", name: "setWidget" },
];

export interface CapabilityReport {
	/** Surfaces that were looked for and not found. */
	missing: Surface[];
	/** The tools may be registered: every tier 0 surface is present. */
	execution: boolean;
	/** The native watch view may be used: every tier 2 surface is present. */
	ui: boolean;
	/** What to tell the human, one line per consequence. Empty when nothing is missing. */
	messages: string[];
	/** The declaration each missing surface was expected on. */
	missingNames: string[];
}

export interface ProbeInput {
	/** The loaded modules, by package name. Absent keys are not probed as missing. */
	modules?: Record<string, Record<string, unknown> | undefined>;
	/** The extension API object Pi passed to the factory. */
	api?: object;
	/** The UI context, once a session exists. Absent at load time. */
	ui?: object;
	/** The Pi version, for the message. */
	version?: string;
	/** Which tier 2 surfaces to consider: the watch view is TUI-only anyway. */
	mode?: string;
}

function present(surface: Surface, input: ProbeInput): boolean | undefined {
	if (surface.where === "ExtensionAPI") {
		if (!input.api) return undefined;
		return typeof (input.api as Record<string, unknown>)[surface.name] === "function";
	}
	if (surface.where === "ui") {
		if (!input.ui) return undefined;
		return typeof (input.ui as Record<string, unknown>)[surface.name] === "function";
	}
	const module = input.modules?.[surface.where];
	if (!module) return undefined;
	return (module as Record<string, unknown>)[surface.name] !== undefined;
}

/** One line naming every missing surface and where it was expected. */
export function surfaceList(missing: readonly Surface[]): string {
	return missing.map((surface) => `${surface.where}.${surface.name}`).join(", ");
}

/**
 * Probe the surfaces and turn the result into three answers: may the tools be
 * registered, may the rich view be used, and what should the human be told.
 *
 * A surface that cannot be looked at yet (no UI context at load time) is not
 * reported as missing: the report is about what was observed, and a session_start
 * re-probe is what answers the UI question.
 */
export function checkCapabilities(input: ProbeInput = {}): CapabilityReport {
	const missing = SURFACES.filter((surface) => present(surface, input) === false);
	const executionMissing = missing.filter((surface) => surface.tier === 0);
	const uiMissing = missing.filter((surface) => surface.tier === 2);
	const pi = input.version ? `pi ${input.version}` : "this Pi version";
	const messages: string[] = [];
	if (executionMissing.length > 0) {
		messages.push(
			`delegate disabled: ${pi} no longer provides ${surfaceList(executionMissing)}. Nothing was registered, so no delegate tool exists in this session; update the package or Pi.`,
		);
	}
	if (uiMissing.length > 0) {
		messages.push(
			`delegate: the native watch view is disabled because ${pi} no longer provides ${surfaceList(uiMissing)}; /delegate falls back to formatted text.`,
		);
	}
	return {
		missing,
		execution: executionMissing.length === 0,
		ui: uiMissing.length === 0,
		messages,
		missingNames: missing.map((surface) => `${surface.where}.${surface.name}`),
	};
}

/** The single message a caller prints when registration is refused. */
export function disabledMessage(report: CapabilityReport): string | undefined {
	return report.execution ? undefined : report.messages[0];
}
