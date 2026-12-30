/* ── TUI argument completion (0.0.2 wave, Paul 2026-10-05) ─────────────────
   His observation: the /sam description line is "too long" (doesn't fit the
   TUI's display line), and he wants UI-settings autocomplete — "show valid
   options while typing … either by registering the proper options or with
   /sam:<command>".
   MEASURED (pi mirror v0.87.1): the first path is native — RegisteredCommand
   carries `getArgumentCompletions?(prefix) => AutocompleteItem[] | null`
   (core/extensions/types.ts:1330) and pi's own /model and /thinking use that
   very hook (modes/interactive/interactive-mode.ts:689/715) — so NO colon
   syntax is needed; we register the options the pi-way.
   AutocompleteItem = { value, label, description? }
   (packages/tui/src/autocomplete.ts:229) → plain object literals; no static
   import required (we run inside the pi host).
   Pure total function (for the pins); the TUI's VISUAL rendering is pi's —
   Paul verifies the command side on the Qube TUI (the VM cannot display it). */

/** pi-tui's AutocompleteItem — mirrored as a plain type (no host import).
 *  `value` is the text inserted on selection (the /model precedent). */
export interface SamCompletionItem {
	value: string;
	label: string;
	description?: string;
}

/** The subcommands — single source for the completion list. */
export const SAM_COMPLETION_SUBCOMMANDS: SamCompletionItem[] = [
	{ value: "goal", label: "goal", description: "show the stored goal (current)" },
	{ value: "report", label: "report", description: "ledger + status readout" },
	{ value: "setup", label: "setup", description: "the guided setup dialog (audit trade · low-context fit · auto cleanup)" }, // v0.0.60 (2026-12-04)
	{ value: "depth", label: "depth", description: "audit depth: auto|full|medium|light (overrides the env dial in this session)" },
	{ value: "fold", label: "fold", description: "fold unit <n> (audit the span)" },
	{ value: "resolve", label: "resolve", description: "resolve unit <n>" },
	{ value: "reaudit", label: "reaudit", description: "re-audit unit <n> (same stub)" },
	{ value: "undo", label: "undo", description: "undo the last close" },
	{ value: "retrieve", label: "retrieve", description: 'sam_retrieve <id> ["exact-text"]' },
	{ value: "settings", label: "settings", description: "SAM settings menu (17 dials; pi's /settings is hardcoded)" },
];

/** v0.0.20: the dial keys — mirrors SAM_DIALS in settings.ts (hardcoded to
 * keep this module host-import-free; test/settings.test.ts asserts the two
 * stay in sync). 2026-11-27: allowUpgrade (SAM_AUDIT_ALLOW_UPGRADE, onoff,
 * default on). */
export const SAM_SETTINGS_COMPLETIONS: SamCompletionItem[] = (
	"auditDepth allowUpgrade calmAuditDepth bandAuditDepth auditStream forkMode summaryMode auditTimeoutMs auditTimeoutMediumMs auditTimeoutFullMs retireChars pressureHeadroom orphanKeep nudge nudgeReasoningChars nudgeReasoningCalls statusLine prechecks foldAfterClose" // v0.0.50: the fold-after-close dial (off|band|half|always|auto); 2026-11-27: allowUpgrade; v0.0.64: bandAuditDepth; json-stream--audit: auditStream
)
	.split(" ")
	.map((k) => ({ value: `settings ${k}`, label: k, description: "dial" }));

/** `depth <d>` — the in-session audit-depth switch (2026-10-06, Paul;
 *  MEDIUM AUDIT TIER 2026-10-17: 'medium' is the new auto default below the
 *  band — the routine close). */
export const SAM_DEPTH_COMPLETIONS: SamCompletionItem[] = ("auto full medium light").split(" ").map((d) => ({
	value: `depth ${d}`,
	label: String(d),
	description: "audit depth",
}));

/** The registration description — short enough for the TUI line (was ~190
 *  chars; now < 120). The subcommand detail moved to the completions. */
export const SAM_COMMAND_DESCRIPTION =
	"pi-self-aware-memory — goal · report · setup · depth <m> · fold|resolve|reaudit <n> · undo · retrieve <id> · settings"; // v0.0.60: setup on the line (the readout moved to the completions — stays under the 120-char TUI pin)

const UNIT_COMMANDS: ReadonlySet<string> = new Set(["fold", "resolve", "reaudit"]); // audit went with the user-facing command removal (2026-10-16, Paul: the user does not trigger audits)

/**
 * Completion candidates for the typed `prefix` (the text after "/sam ").
 * Semantics (pure, total — for the pins):
 *  - "" (just typed "/sam ") ⇒ the subcommand list;
 *  - one word ⇒ the subcommands matching its start (pi's fuzzy engine does
 *    the display-side filtering, the /model precedent; a start that matches
 *    nothing ⇒ null — no false candidates);
 *  - fold | resolve | reaudit (± a typed tail) ⇒ the LIVE ledger unit
 *    ids (value "<command> <n>"); unknown ids ⇒ null;
 *  - any other multi-word prefix ⇒ null (free text, as before).
 */
export function samCompletionsFor(prefix: string, unitIds: readonly number[] = []): SamCompletionItem[] | null {
	const p = prefix.trim();
	const head = p === "" ? "" : p.split(/\s+/)[0];
	const tail = p.slice(head.length).trim() !== "";
	if (UNIT_COMMANDS.has(head)) {
		if (unitIds.length === 0) return null;
		return unitIds.map((n) => ({ value: `${head} ${n}`, label: String(n), description: `unit ${n}` }));
	}
	if (head === "depth") return SAM_DEPTH_COMPLETIONS;
	if (head === "settings") {
		if (!tail) return SAM_SETTINGS_COMPLETIONS;
		const dialTok = p.slice("settings".length).trim();
		const filtered = SAM_SETTINGS_COMPLETIONS.filter((s) => s.label.startsWith(dialTok));
		return filtered.length > 0 ? filtered : null;
	}
	if (!tail) {
		if (head === "") return [...SAM_COMPLETION_SUBCOMMANDS];
		const filtered = SAM_COMPLETION_SUBCOMMANDS.filter((s) => s.value.startsWith(head));
		return filtered.length > 0 ? filtered : null;
	}
	return null;
}
