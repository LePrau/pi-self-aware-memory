/**
 * SAM setup dialog — the PURE decision engine (v1, 2026-12-04, Paul's
 * draft): `/sam setup` walks the key settings one by one, each question
 * answered with a small set of OPTIONS. This module maps the collected
 * answers to the settings values to persist, and computes the
 * auto-calculated low-context suggestion (question b). The glue
 * (extensions/self-aware-memory/index.ts) drives the dialog and the
 * apply step; it is the ONLY place the user-facing WORDING lives —
 * deliberately unpinned by the tests (Paul, 2026-12-04: the wording must
 * stay tweakable without pin updates). What IS pinned: the option VALUES
 * and the settings they set (this file) + the glue's apply behaviour
 * (test/setup.test.ts).
 *
 * No pi imports — the module stays runnable in plain node (the house
 * convention for the pure src/ modules).
 */

import { AUTORETIRE_TARGET_FLOOR_CHARS, RETIRE_THRESHOLD_CHARS_DEFAULT } from "./retire.ts";
import { PRESSURE_HEADROOM_TOKENS } from "./governor.ts";
import { PI_DEFAULT_RESERVE_TOKENS } from "./gates.ts";
import type { SamAuditDepth } from "./ledger.ts";
import type { FoldAfterCloseMode } from "./nudge.ts";
import type { SamDialKey, SamDialValue } from "./settings.ts";

/* ── the answers (the VALUES — the contract the tests pin) ─────────────── */

/** The calm-zone depth values (the `calmAuditDepth` dial's enum). */
export type SamCalmAuditDepth = "light" | "medium" | "full";

/**
 * Question (a) — the audit speed/quality trade:
 *  - `fast`            ⇒ auditDepth `none` + allowUpgrade off (the close
 *    settles on the deterministic pre-checks only — no model audit);
 *  - `self-correcting` ⇒ the default trio (auditDepth `auto`,
 *    calmAuditDepth `medium`, allowUpgrade on — persisting resets any
 *    user-modified settings to these defaults, the clear-on-default rule);
 *  - `manual`          ⇒ ask each of the three settings (the values ride
 *    SetupDecisions.aDepth / aCalm / aAllowUpgrade);
 *  - `no-change`       ⇒ leave the audit settings as they are.
 */
export type SetupChoiceA = "fast" | "self-correcting" | "manual" | "no-change";

/**
 * Question (b) — the low-context fit (asked ONLY when the model's context
 * window is below SETUP_LOW_CONTEXT_WINDOW and known):
 *  - `apply-suggested` ⇒ both auto-calculated values (the glue injects
 *    setupSuggestion's numbers into bHeadroom / bRetireChars);
 *  - `no-change`       ⇒ leave both dials as they are;
 *  - `manual`          ⇒ the user's own values (bHeadroom / bRetireChars).
 * `"skipped"` (SetupDecisions.b) = the window is not low-context (or
 * unknown) — the question was never asked.
 */
export type SetupChoiceB = "apply-suggested" | "no-change" | "manual";

/**
 * Question (c) — the auto context cleanup (the `foldAfterClose` dial):
 *  - `auto`        ⇒ foldAfterClose `auto` (SAM folds itself after each
 *    settled close — the glue shows the interrupted-turn disclaimer);
 *  - `no-change`   ⇒ keep the dial as it is (default `half`);
 *  - `manual`      ⇒ the user's own mode (cMode).
 */
export type SetupChoiceC = "auto" | "no-change" | "manual";

/** The collected decisions — one slot per question; the manual sub-values
 *  ride the same object (undefined = not asked / not given). */
export interface SetupDecisions {
	a: SetupChoiceA;
	/** (a) manual: the chosen audit depth. */
	aDepth?: SamAuditDepth;
	/** (a) manual: the calm-zone depth — applied only when aDepth === "auto". */
	aCalm?: SamCalmAuditDepth;
	/** (a) manual: audit upgrades on/off. */
	aAllowUpgrade?: boolean;
	b: SetupChoiceB | "skipped";
	/** (b) apply-suggested: the caller injects setupSuggestion's value; manual: the user's value. */
	bHeadroom?: number;
	/** (b) same. */
	bRetireChars?: number;
	c: SetupChoiceC;
	/** (c) manual: the chosen fold-after-close mode. */
	cMode?: FoldAfterCloseMode;
}

/** The settings values the decisions set (a dial absent = untouched). */
export type SetupSettings = Partial<Record<SamDialKey, SamDialValue>>;

/* ── answers → settings (the pinned mapping) ────────────────────────────── */

/**
 * The pure mapping: decisions → the settings values to apply. Fail-safe
 * discipline (F3 house style): an incomplete or out-of-range manual answer
 * sets NOTHING for the dial it belongs to — the engine never fabricates a
 * value. `self-correcting` writes the built-in defaults explicitly — the
 * glue's persist then clears the keys by the uniform clear-on-default
 * rule, which is exactly the "reset to defaults" the option promises.
 */
export function setupSettingsFromDecisions(d: SetupDecisions): SetupSettings {
	const out: SetupSettings = {};
	// (a) the audit trade
	switch (d.a) {
		case "fast":
			out.auditDepth = "none";
			out.allowUpgrade = false;
			break;
		case "self-correcting":
			out.auditDepth = "auto";
			out.calmAuditDepth = "medium";
			out.allowUpgrade = true;
			break;
		case "manual":
			if (
				d.aDepth === undefined ||
				!["auto", "full", "medium", "light", "none"].includes(d.aDepth) ||
				d.aAllowUpgrade === undefined
			)
				break; // incomplete/invalid manual ⇒ no change (fail-safe)
			out.auditDepth = d.aDepth;
			if (d.aDepth === "auto" && d.aCalm !== undefined && ["light", "medium", "full"].includes(d.aCalm))
				out.calmAuditDepth = d.aCalm;
			out.allowUpgrade = d.aAllowUpgrade;
			break;
		case "no-change":
			break;
	}
	// (b) the low-context fit (both dials, when the answer took values)
	if (d.b === "apply-suggested" || d.b === "manual") {
		if (typeof d.bHeadroom === "number" && Number.isFinite(d.bHeadroom) && d.bHeadroom > 0)
			out.pressureHeadroom = Math.floor(d.bHeadroom);
		if (typeof d.bRetireChars === "number" && Number.isFinite(d.bRetireChars) && d.bRetireChars > 0)
			out.retireChars = Math.floor(d.bRetireChars);
	}
	// (c) the auto context cleanup
	switch (d.c) {
		case "auto":
			out.foldAfterClose = "auto";
			break;
		case "manual":
			if (d.cMode !== undefined && ["off", "band", "half", "always", "auto"].includes(d.cMode))
				out.foldAfterClose = d.cMode;
			break;
		case "no-change":
			break;
	}
	return out;
}

/* ── the low-context suggestion (question b's auto-calculated values) ────── */

/**
 * The window below which question (b) is asked AND the small-context
 * warning shows (Paul, 2026-12-04 draft: "warn below 64k that this might
 * be not enough context to properly run sam").
 */
export const SETUP_LOW_CONTEXT_WINDOW = 64_000;

/** The pressure line the suggested headroom aims for ≈ this fraction of
 *  the window (the nudge then engages from ~30% of the window up). */
const SETUP_HEADROOM_TARGET_FRACTION = 0.3;
/** Floor: a headroom this small keeps the pressure line ≥ 2048 tokens
 *  even when window − reserve is tiny (the governor's flap bound is the
 *  hysteresis band, ≥ 1024 — 2× headroom keeps the nudge from flapping). */
const SETUP_HEADROOM_MIN = 2_048;
/** Ceiling: the built-in default (a suggestion never INCREASES the
 *  headroom — it only trims it for small windows). */
const SETUP_HEADROOM_MAX = PRESSURE_HEADROOM_TOKENS;

/** The suggested retire-offer threshold ≈ this fraction of the window
 *  (in tokens), converted with the house chars-per-token ruler. */
const SETUP_RETIRE_WINDOW_FRACTION = 0.1;
/** The code's chars-per-token ruler — the same chars/4 convention the
 *  keep-window gate and the auto-retire target use (one ruler, F3). */
const CHARS_PER_TOKEN = 4;
/** Floor: the auto-retire floor (the target must never sit below what
 *  auto-retire can actually work with). */
const SETUP_RETIRE_MIN = AUTORETIRE_TARGET_FLOOR_CHARS;
/** Ceiling: the built-in default (same "only trim" rule as the headroom). */
const SETUP_RETIRE_MAX = RETIRE_THRESHOLD_CHARS_DEFAULT;

export interface SetupFacts {
	/** The model's context window (tokens) — null = unknown (fail-safe:
	 *  question (b) is skipped — the engine never fabricates a ruler). */
	window: number | null;
	/** pi's DEPLOYED compaction reserve (tokens) — the built-in default
	 *  when undeployed (the glue passes `deployedCompactionTokens()
	 *  .reserveTokens ?? PI_DEFAULT_RESERVE_TOKENS`). */
	reserve: number;
}

export interface SetupSuggestion {
	/** The window is known and below SETUP_LOW_CONTEXT_WINDOW. */
	lowContext: boolean;
	/** Suggested `pressureHeadroom` (tokens) — null when not low-context. */
	pressureHeadroom: number | null;
	/** Suggested `retireChars` (chars) — null when not low-context. */
	retireChars: number | null;
}

function clampInt(v: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, Math.round(v)));
}

/**
 * Pure + total: the question-(b) suggestion for a given window + deployed
 * reserve.
 *
 *  - pressureHeadroom: the pressure line (post-fold estimate at/above
 *    which the pressure nudge engages) is `window − reserve − headroom`;
 *    aiming it at ~30% of the window gives
 *    `headroom = window − reserve − round(0.3·window)`, clamped to
 *    [2048, 20000]. For large windows the clamp keeps the 20000 default
 *    (the suggestion never increases the headroom); for small windows it
 *    trims it — the measured defect the default carries: at 32k window
 *    with the built-in 16384 reserve the default 20000 headroom puts the
 *    pressure line BELOW ZERO, so the pressure nudge fires after EVERY
 *    fold.
 *  - retireChars: ~10% of the window (tokens) × 4 chars/token, clamped to
 *    [16000, 40000] (floor = the auto-retire floor, ceiling = the
 *    built-in default — "lower retirement-window-offer for people with
 *    smaller context", WISHLIST MED).
 */
export function setupSuggestion(facts: SetupFacts): SetupSuggestion {
	const w = facts.window;
	if (w === null || !Number.isFinite(w) || w <= 0)
		return { lowContext: false, pressureHeadroom: null, retireChars: null };
	if (w >= SETUP_LOW_CONTEXT_WINDOW) return { lowContext: false, pressureHeadroom: null, retireChars: null };
	const reserve =
		typeof facts.reserve === "number" && Number.isFinite(facts.reserve) && facts.reserve > 0
			? Math.floor(facts.reserve)
			: PI_DEFAULT_RESERVE_TOKENS;
	const target = Math.round(SETUP_HEADROOM_TARGET_FRACTION * w);
	const pressureHeadroom = clampInt(w - reserve - target, SETUP_HEADROOM_MIN, SETUP_HEADROOM_MAX);
	const retireChars = clampInt(SETUP_RETIRE_WINDOW_FRACTION * w * CHARS_PER_TOKEN, SETUP_RETIRE_MIN, SETUP_RETIRE_MAX);
	return { lowContext: true, pressureHeadroom, retireChars: retireChars };
}
