/**
 * faux-provider.mjs - an offline model for the chaos suite, for tests only.
 *
 * Registered with `-e` inside a real `pi` child, so the child is a real Pi
 * process with a real worker extension and no network: the provider answers from
 * a script. The script is chosen by CHAOS_FAUX_MODE, which is how one fixture
 * covers a normal completion, a soft-quota notice, and a dropped stream.
 */
import * as ai from "@earendil-works/pi-ai";

export default function fauxProvider(pi) {
	const mode = process.env.CHAOS_FAUX_MODE ?? "complete";
	const faux = ai.createFauxCore({ models: [{ id: "faux-1", contextWindow: 128000, maxTokens: 4096 }] });
	pi.registerProvider("faux", {
		apiKey: "faux-test-key",
		baseUrl: "http://localhost:0",
		api: faux.api,
		models: [
			{
				type: "chat",
				id: "faux-1",
				name: "Faux One",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 4096,
			},
		],
		streamSimple: faux.streamSimple,
	});

	if (mode === "quota") {
		// HTTP 200 with prose about billing: the reply a provider sends when the
		// account is out of quota, and the one a naive loop treats as a turn.
		faux.setResponses([() => ai.fauxAssistantMessage("You have reached your monthly limit. Please upgrade your plan.")]);
		return;
	}
	if (mode === "empty") {
		// A provider that ends the turn without calling anything and without
		// saying anything: the child must not read this as completion.
		faux.setResponses([() => ai.fauxAssistantMessage("")]);
		return;
	}
	// The normal path: one turn that calls the protocol tool with a verdict.
	faux.setResponses([
		() =>
			ai.fauxAssistantMessage([
				ai.fauxText("Recording the verdict."),
				ai.fauxToolCall("delegate_complete", { summary: "the chaos child finished", evidence: "faux-provider scripted it" }),
			]),
	]);
}
