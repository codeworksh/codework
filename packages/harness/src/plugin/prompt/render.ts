// Bodies are never escaped: a plugin may nest its own tags inside an entry.

import { Transcript } from "@codeworksh/aikit";
import * as Section from "@codeworksh/plugin/plugin/section";
import * as McpSection from "../../mcp/section.ts";
import * as ToolSearch from "../../tool/search.ts";
import type { AnyToolDef } from "../../tool/tool.ts";
import { fallback, type Snapshot, type Written } from "./registry.ts";

/** Identity of the model a prompt is sent to, rendered as the `<model>` section. */
export interface PromptModel {
	readonly id: string;
	readonly name: string;
	readonly provider: string;
}

interface Input {
	readonly prompt: Snapshot;
	readonly tools: ReadonlyArray<AnyToolDef>;
	readonly directory: string;
	/** The `mcpservers` section's body, rendered by the `mcp` domain. */
	readonly mcpservers: string | undefined;
	/** Model receiving the request; rendered before `<cwd>` so model switches patch only this section. */
	readonly model?: PromptModel;
}

const tag = (name: string, body: string): string => `<${name}>\n${body}\n</${name}>`;

const renderModel = ({ id, name, provider }: PromptModel): string => {
	const details = name === id ? `provider: ${provider}` : `id: ${id}, provider: ${provider}`;
	return `You are powered by the model ${name} (${details}).`;
};

/** Two spellings of one list entry dedupe against each other. */
const normalize = (value: string): string => value.trim().replace(/\s+/g, " ");

const body = ({ format, entries }: Written): string | undefined => {
	if (format === "text") {
		const kept = entries.filter((entry) => entry.trim().length > 0);
		return kept.length === 0 ? undefined : kept.join("\n\n");
	}
	const seen = new Set<string>();
	for (const entry of entries) {
		const normalized = normalize(entry);
		if (normalized.length > 0) seen.add(normalized);
	}
	return seen.size === 0 ? undefined : Array.from(seen, (line) => `- ${line}`).join("\n");
};

/** `(none)` rather than no section: a model told it has no tools behaves better than one left guessing. */
const toolIndex = (tools: ReadonlyArray<AnyToolDef>): string => {
	const listed = tools.filter((tool) => tool.promptSnippet !== undefined && tool.promptSnippet.length > 0);
	if (listed.length === 0) return "(none)";
	return listed.map((tool) => `- ${tool.name}: ${tool.promptSnippet}`).join("\n");
};

/**
 * The prompt as the transcript carries it: the untagged foundation, then named sections, each
 * holding its own tags (unless defined with `tag: false`). A section's text is compared whole
 * between requests, so one that did not change is never sent again.
 */
export interface Rendered {
	readonly foundation: string;
	readonly sections: Readonly<Record<string, string>>;
}

/**
 * Plan the section patch that brings `shown` to `desired`.
 *
 * - When `baseline` is true (first request after a compaction or reset), emits every desired
 *   section in canonical order.
 * - Otherwise compares values only and emits the minimal patch regardless of section order
 *   (`undefined` when all values match): existing sections stay in place, and new or returning
 *   sections append until the next baseline restores canonical order.
 */
export const planSections = (
	shown: Readonly<Record<string, string>>,
	desired: Readonly<Record<string, string>>,
	baseline = false,
): Record<string, string | null> | undefined => {
	if (baseline) return Object.keys(desired).length === 0 ? undefined : { ...desired };
	return Transcript.diffSections(shown, desired);
};

export const render = (input: Input): Rendered => {
	const written = new Map(input.prompt.sections);

	const guidelines = input.tools.flatMap((tool) => tool.promptGuidelines ?? []);
	written.set(Section.Rules.name, {
		format: Section.Rules.format,
		tag: true,
		entries: [...guidelines, ...(written.get(Section.Rules.name)?.entries ?? [])],
	});

	const renderedSections = new Map<string, string>([["tools", tag("tools", toolIndex(input.tools))]]);
	const push = (name: string) => {
		const section = written.get(name);
		const rendered = section === undefined ? undefined : body(section);
		if (rendered !== undefined) renderedSections.set(name, section!.tag ? tag(name, rendered) : rendered);
		written.delete(name);
	};

	for (const section of Section.builtins) push(section.name);
	if (input.model !== undefined) renderedSections.set("model", tag("model", renderModel(input.model)));
	renderedSections.set("cwd", tag("cwd", input.directory));
	// The servers are listed only while the tool that reaches them is declared.
	if (input.mcpservers !== undefined && input.tools.some((tool) => tool.name === ToolSearch.name))
		renderedSections.set(McpSection.name, tag(McpSection.name, input.mcpservers));
	for (const name of Array.from(written.keys())) push(name);

	// A blank foundation would leave the Responses transport without instructions, and it would
	// promote the first system message in its stead.
	const foundation = input.prompt.foundation?.trim() ? input.prompt.foundation : fallback;
	return { foundation, sections: Object.fromEntries(renderedSections) };
};
