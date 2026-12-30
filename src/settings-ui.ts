/**
 * SAM settings UI (v0.0.20, 2026-10-23) — the interactive components behind
 * `/sam depth` (no arg) and `/sam settings`, shown through `ctx.ui.custom`
 * as a full-width, BOTTOM-ANCHORED OVERLAY (v0.0.49+ — the same hosting as
 * `/sam report`: anchor bottom-left, matching pi's own settings placement in
 * the bottom editor slot; the mouse wheel reaches the components via pi's
 * overlay mouse dispatch, handleMouse). Both components draw the
 * report-style split line (a full-width ─ line) at the very top: the
 * bottom-anchored overlay covers pi's own layout split line above the
 * editor slot (the bar the old editor-swap hosting used to show), so each
 * component carries its own.
 *
 * Deliberately NO `@earendil-works/pi-tui` import: the extension runtime
 * resolves that package through pi's virtual-module alias, but the pinned
 * 0.87.1 capture does not ship the package (only 1.3.0 does — measured), so
 * this file is typed against the minimal structural surface the custom
 * factory actually provides: Component = render(width) / handleInput? /
 * handleMouse? / invalidate, and KeybindingsManager = matches(data, keyId) /
 * getKeys(keyId).
 * The 1.3.0 typecheck therefore checks us against the real interfaces
 * structurally; the 0.87.1 typecheck passes because pi-coding-agent's own
 * d.ts references are lib-skipped there.
 */

/** The structural view of pi's KeybindingsManager (both pinned versions). */
export interface SamKeybindings {
	matches(data: string, keybinding: string): boolean;
	getKeys(keybinding: string): readonly string[];
}

/** The key ids used by both components (measured present in both versions —
 * the app.* ids are user-rebindable via <agentDir>/keybindings.json, which is
 * exactly the point: the save gesture follows the user's configured key). */
export const SAM_UI_KEYS = {
	up: "tui.select.up",
	down: "tui.select.down",
	confirm: "tui.select.confirm",
	cancel: "tui.select.cancel",
	save: "app.thinking.save",
	// v0.0.40 (report windowing): pi's select page keys — they EXIST in
	// pi's keybinding registry (tui.select.pageUp/pageDown, default
	// "pageUp"/"pageDown" — measured 2026-11-16 in keybindings.d.ts:36-37),
	// user-rebindable like the rest; no new registration needed.
	pageUp: "tui.select.pageUp",
	pageDown: "tui.select.pageDown",
} as const;

/** Format a key id for the footer hints — replicates pi-internal
 * keybinding-hints keyDisplayText (split on "+", capitalize the parts). */
export function formatKeyHint(keybindings: SamKeybindings, keyId: string): string {
	const keys = keybindings.getKeys(keyId);
	if (keys.length === 0) return keyId;
	return keys
		.map((k) =>
			k
				.split("+")
				.map((p) => (p.length > 0 ? p.charAt(0).toUpperCase() + p.slice(1) : p))
				.join("+"),
		)
		.join(", ");
}

export type SamEnumSelectorResult =
	| { kind: "cancel" }
	| { kind: "select"; value: string }
	| { kind: "persist"; value: string };

/**
 * The generic enum selector — rows with a ✓ on the current effective value,
 * footer hints, confirm = select (in-session), the save key (pi's configured
 * app.thinking.save — default Ctrl+S) = select + persist to settings.json,
 * cancel = close. Used by `/sam depth` (no arg) and by enum dials from
 * `/sam settings`.
 */
export class SamEnumSelector {
	private keybindings: SamKeybindings;
	private values: readonly string[];
	private currentValue: string;
	private title: string;
	private onDone: (result: SamEnumSelectorResult) => void;
	private cursor: number;
	private closed = false;

	constructor(
		keybindings: SamKeybindings,
		values: readonly string[],
		currentValue: string,
		title: string,
		onDone: (result: SamEnumSelectorResult) => void,
	) {
		this.keybindings = keybindings;
		this.values = values;
		this.currentValue = currentValue;
		this.title = title;
		this.onDone = onDone;
		const idx = values.indexOf(currentValue);
		this.cursor = idx >= 0 ? idx : 0;
	}

	render(width: number): string[] {
		// v0.0.49+: the report-style split line at the very top (separates the
		// model output above from the selector) — the bottom-anchored overlay
		// hosting covers pi's own layout split line, so the component draws
		// its own (the int-dial editor path still gets pi's native one).
		const lines: string[] = ["─".repeat(Math.max(width, 1)), `  ${this.title}`, ""];
		for (let i = 0; i < this.values.length; i++) {
			const v = this.values[i];
			lines.push(`    ${i === this.cursor ? ">" : " "}${v === this.currentValue ? "✓ " : "  "}${v}`);
		}
		lines.push("");
		lines.push(
			`  ${formatKeyHint(this.keybindings, SAM_UI_KEYS.confirm)} to select · ` +
				`${formatKeyHint(this.keybindings, SAM_UI_KEYS.save)} to select + save to settings · ` +
				`${formatKeyHint(this.keybindings, SAM_UI_KEYS.cancel)} to cancel`,
		);
		return lines;
	}

	handleInput(data: string): void {
		if (this.closed) return;
		const kb = this.keybindings;
		if (kb.matches(data, SAM_UI_KEYS.up)) {
			this.cursor = (this.cursor + this.values.length - 1) % this.values.length;
		} else if (kb.matches(data, SAM_UI_KEYS.down)) {
			this.cursor = (this.cursor + 1) % this.values.length;
		} else if (kb.matches(data, SAM_UI_KEYS.cancel)) {
			this.closed = true;
			this.onDone({ kind: "cancel" });
		} else if (kb.matches(data, SAM_UI_KEYS.save)) {
			this.closed = true;
			this.onDone({ kind: "persist", value: this.values[this.cursor] });
		} else if (kb.matches(data, SAM_UI_KEYS.confirm)) {
			this.closed = true;
			this.onDone({ kind: "select", value: this.values[this.cursor] });
		}
	}

	/** The mouse wheel (v0.0.49+ — the component is now hosted as a
	 * bottom-anchored overlay, so pi's alt-screen mouse dispatch reaches us
	 * — the same hosting as `/sam report`). The wheel moves the cursor,
	 * clamped at the ends (the arrow keys keep their wrap); `{handled: true}`
	 * consumes the event, non-wheel passes through. */
	handleMouse(event: { type: string; wheelDelta?: number }): { handled: true } | undefined {
		if (this.closed || event.type !== "wheel") return undefined;
		const delta = event.wheelDelta ?? 0; // pi types wheelDelta as optional
		if (!Number.isFinite(delta) || delta === 0) return undefined;
		this.cursor = Math.max(0, Math.min(this.values.length - 1, this.cursor + delta));
		return { handled: true };
	}

	invalidate(): void {
		/* stateless render — nothing cached */
	}
}

export interface SamSettingsMenuRow {
	key: string;
	label: string;
	valueText: string;
	sourceText: string;
	/** The one-line plain-language note (v0.0.22) — shown for the highlighted row. */
	description: string;
	/** The group header this row renders under (presentation only). */
	group?: string;
	/** Renders first, above all group headers, with no header of its own. */
	top?: boolean;
	/** "group" rows are submenu entries: confirm/save opens the submenu
	 *  named by `group` (no value/source rendering). */
	kind?: "dial" | "group";
	/** Leading spaces for the row (default 4) — one level deeper (6) for
	 *  submenu entries and submenu dials, so the depth reads visually. */
	indent?: number;
}

export type SamSettingsMenuResult =
	| { kind: "cancel" }
	| { kind: "edit"; key: string }
	| { kind: "persist"; key: string }
	| { kind: "open"; group: string };

/**
 * The `/sam settings` menu — one row per dial: label, effective value
 * (ms dials shown in seconds), and the source layer, plus a one-line
 * plain-language note for the highlighted row (v0.0.22). Navigate with
 * up/down; confirm = open the value editor for the selected dial
 * (in-session); the save key (pi's configured app.thinking.save) = apply
 * in-session AND persist to settings.json (pi's /settings behaviour —
 * clears the key when the value is the default); cancel = close.
 */
export class SamSettingsMenu {
	private keybindings: SamKeybindings;
	private rows: readonly SamSettingsMenuRow[];
	private onDone: (result: SamSettingsMenuResult) => void;
	/** v0.0.49+: the live terminal height (windowing the dial list on small
	 * terminals — the same getRows wiring as the report); absent in the
	 * tests and on any surface without a terminal ⇒ no windowing */
	private getRows?: () => number;
	private title: string;
	private cancelLabel: string;
	private cursor: number;
	private closed = false;

	constructor(
		keybindings: SamKeybindings,
		rows: readonly SamSettingsMenuRow[],
		onDone: (result: SamSettingsMenuResult) => void,
		/** v0.0.49+: the live terminal height (optional — see the field) */
		getRows?: () => number,
		/** The level title (pi's /login selector pattern — the current
		 *  level is named, e.g. "SAM settings — audit"). */
		title?: string,
		/** The initial cursor (the remembered entry when returning from a
		 *  submenu — the previous chosen entry). */
		initialCursor?: number,
		/** The cancel action's footer word: "back" in a submenu, "close"
		 *  in the main menu (pi's selector footer shape). */
		cancelLabel?: string,
	) {
		this.keybindings = keybindings;
		this.rows = rows;
		this.onDone = onDone;
		this.getRows = getRows;
		this.title = title ?? "SAM settings — self-aware-memory section of pi's settings.json";
		this.cursor = Math.min(Math.max(initialCursor ?? 0, 0), Math.max(rows.length - 1, 0));
		this.cancelLabel = cancelLabel ?? "close";
	}

	/** The cursor at close time — the handler remembers it per view, so
	 *  returning from a submenu lands on the previous chosen entry. */
	getCursor(): number {
		return this.cursor;
	}

	render(width: number): string[] {
		// v0.0.49+: the report-style split line at the very top (separates the
		// model output above from the dial list) — the bottom-anchored overlay
		// hosting covers pi's own layout split line, so the component draws
		// its own (the int-dial editor path still gets pi's native one).
		const lines: string[] = [
			"─".repeat(Math.max(width, 1)),
			`  ${this.title}`,
			"",
		];
		// v0.0.49+: window the dial list to the terminal when it does not
		// fit — the frame is the 8 fixed lines around the rows (split line +
		// header + blank + blank + description + blank + hint + border), and the
		// window centres on the cursor (the report's list-level calculation),
		// so the highlighted row is always visible.
		const vis = this.getRows !== undefined ? Math.max(this.getRows() - 8, 1) : this.rows.length;
		const start =
			this.rows.length <= vis
				? 0
				: Math.min(Math.max(this.cursor - Math.floor(vis / 2), 0), this.rows.length - vis);
		// Group headers: a header line when the row's group differs from the
		// previous row's (top rows render headerless). The window counts
		// rows (headers render additionally — at most one per group).
		const end = Math.min(this.rows.length, start + vis);
		for (let i = start; i < end; i++) {
			const r = this.rows[i];
			const prev = i > 0 ? this.rows[i - 1] : undefined;
			if (!r.top && r.kind !== "group" && r.group !== undefined && r.group !== prev?.group) {
				lines.push(`  ${r.group}`);
			}
			// pi's selector marker: `→ ` on the selected row, two spaces on
			// the rest (the /login ExtensionSelectorComponent shape).
			const pad = " ".repeat(r.indent ?? 4);
			if (r.kind === "group") {
				lines.push(`${pad}${i === this.cursor ? "→ " : "  "}${r.label} ›`);
			} else {
				lines.push(`${pad}${i === this.cursor ? "→ " : "  "}${r.label}: ${r.valueText}  [${r.sourceText}]`);
			}
		}
		lines.push("");
		lines.push(`  — ${this.rows[this.cursor].description}`);
		lines.push("");
		// pi's selector footer shape: key first, then the action.
		lines.push(
			`  ↑↓ navigate  ${formatKeyHint(this.keybindings, SAM_UI_KEYS.confirm)} edit  ` +
				`${formatKeyHint(this.keybindings, SAM_UI_KEYS.save)} save to settings  ` +
				`${formatKeyHint(this.keybindings, SAM_UI_KEYS.cancel)} ${this.cancelLabel}`,
		);
		lines.push("");
		lines.push("─".repeat(Math.max(width, 1)));
		return lines;
	}

	handleInput(data: string): void {
		if (this.closed) return;
		const kb = this.keybindings;
		if (kb.matches(data, SAM_UI_KEYS.up)) {
			this.cursor = (this.cursor + this.rows.length - 1) % this.rows.length;
		} else if (kb.matches(data, SAM_UI_KEYS.down)) {
			this.cursor = (this.cursor + 1) % this.rows.length;
		} else if (kb.matches(data, SAM_UI_KEYS.cancel)) {
			this.closed = true;
			this.onDone({ kind: "cancel" });
		} else if (kb.matches(data, SAM_UI_KEYS.save) || kb.matches(data, SAM_UI_KEYS.confirm)) {
			const r = this.rows[this.cursor];
			this.closed = true;
			if (r.kind === "group") {
				this.onDone({ kind: "open", group: r.group ?? "" });
			} else if (kb.matches(data, SAM_UI_KEYS.save)) {
				this.onDone({ kind: "persist", key: r.key });
			} else {
				this.onDone({ kind: "edit", key: r.key });
			}
		}
	}

	/** The mouse wheel (v0.0.49+ — the menu is now hosted as a bottom-anchored
	 * overlay, so pi's alt-screen mouse dispatch reaches us — the same
	 * hosting as `/sam report`). The wheel moves the cursor, clamped at the
	 * ends (the arrow keys keep their wrap); `{handled: true}` consumes the
	 * event, non-wheel passes through. */
	handleMouse(event: { type: string; wheelDelta?: number }): { handled: true } | undefined {
		if (this.closed || event.type !== "wheel") return undefined;
		const delta = event.wheelDelta ?? 0; // pi types wheelDelta as optional
		if (!Number.isFinite(delta) || delta === 0) return undefined;
		this.cursor = Math.max(0, Math.min(this.rows.length - 1, this.cursor + delta));
		return { handled: true };
	}

	invalidate(): void {
		/* stateless render — nothing cached */
	}
}

/* ── /sam setup question (v0.0.60, 2026-12-04 — Paul's draft) ──────────── */

/** One option of a setup question — `value` is the engine contract value
 *  (the pinned answer; test/setup.test.ts maps it to the settings it
 *  sets), `label` is the user-facing text (deliberately unpinned — the
 *  wording stays tweakable without pin updates). */
export interface SamSetupOption {
	value: string;
	label: string;
}

export type SamSetupQuestionResult =
	| { kind: "cancel" }
	| { kind: "select"; value: string };

/**
 * The `/sam setup` question component — one question, a list of OPTIONS
 * (value + free-form label), the ✓ marks the SUGGESTED option (the
 * pre-selected default for this question), confirm = select, cancel =
 * skip the question (the glue treats it as "no change" and continues).
 * Deliberately NO save key: the setup dialog applies everything at the
 * end (the agreement step) — never per option — so there is nothing to
 * persist mid-dialog. Same structural surface + key ids as the other
 * components (no `@earendil-works/pi-tui` import, same 0.87.1/1.3.0
 * typing note as the module header).
 */
export class SamSetupQuestion {
	private keybindings: SamKeybindings;
	private options: readonly SamSetupOption[];
	private suggested: string;
	private title: string;
	private note: string;
	private onDone: (result: SamSetupQuestionResult) => void;
	private cursor: number;
	private closed = false;

	constructor(
		keybindings: SamKeybindings,
		options: readonly SamSetupOption[],
		suggested: string,
		title: string,
		/** The question's plain-language note (shown under the title — the
		 *  warning / disclaimer lives here, not in a row). */
		note: string,
		onDone: (result: SamSetupQuestionResult) => void,
	) {
		this.keybindings = keybindings;
		this.options = options;
		this.suggested = suggested;
		this.title = title;
		this.note = note;
		this.onDone = onDone;
		const idx = options.findIndex((o) => o.value === suggested);
		this.cursor = idx >= 0 ? idx : 0;
	}

	render(width: number): string[] {
		const lines: string[] = [
			"─".repeat(Math.max(width, 1)),
			`  ${this.title}`,
			``,
			`  ${this.note}`,
			``,
		];
		for (let i = 0; i < this.options.length; i++) {
			const o = this.options[i];
			lines.push(`    ${i === this.cursor ? ">" : " "}${o.value === this.suggested ? "✓ " : "  "}${o.label}`);
		}
		lines.push("");
		lines.push(
			`  ${formatKeyHint(this.keybindings, SAM_UI_KEYS.confirm)} to select · ` +
				`${formatKeyHint(this.keybindings, SAM_UI_KEYS.cancel)} to skip (no change)`,
		);
		return lines;
	}

	handleInput(data: string): void {
		if (this.closed) return;
		const kb = this.keybindings;
		if (kb.matches(data, SAM_UI_KEYS.up)) {
			this.cursor = (this.cursor + this.options.length - 1) % this.options.length;
		} else if (kb.matches(data, SAM_UI_KEYS.down)) {
			this.cursor = (this.cursor + 1) % this.options.length;
		} else if (kb.matches(data, SAM_UI_KEYS.cancel)) {
			this.closed = true;
			this.onDone({ kind: "cancel" });
		} else if (kb.matches(data, SAM_UI_KEYS.confirm)) {
			this.closed = true;
			this.onDone({ kind: "select", value: this.options[this.cursor].value });
		}
	}

	/** Mouse wheel — same handling as the other components (the overlay
	 *  hosting reaches it via pi's alt-screen mouse dispatch). */
	handleMouse(event: { type: string; wheelDelta?: number }): { handled: true } | undefined {
		if (this.closed || event.type !== "wheel") return undefined;
		const delta = event.wheelDelta ?? 0;
		if (!Number.isFinite(delta) || delta === 0) return undefined;
		this.cursor = Math.max(0, Math.min(this.options.length - 1, this.cursor + delta));
		return { handled: true };
	}

	invalidate(): void {
		/* stateless render — nothing cached */
	}
}
