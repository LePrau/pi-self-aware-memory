/**
 * D7 — mid-session nudge (v4-plan §7; this header is the design note).
 * FINAL SE 2026-10-02 (Paul's spec + confirmations; wording still PROVISIONAL — Paul's).
 *
 * **Problem (measured, 2026-10-01):** two live close-dial runs — the settled
 * reference run (W = 131,072: FOUR pi-base compactions across the native line
 * W−R, closes only at 109,732 / 89,139 ctx = 83.7% / 67.9% of W, the first
 * compactions inside the measured loss window `b10975|b11058|…` re-probe /
 * DS213j) and `sam-small-units` (operator-stopped at 82%, mid-collection, NO
 * self-close) — show the same behavior: the model works through the whole
 * collection/patch phase and closes at the END (or not at all). Static prompt
 * wording does not change the work ORDERING (read-all → write-all → one
 * natural completion point; the S7/S7.1 wording still has no live supporter).
 *
 * **Survival model (the thing the nudge protects against) — measured/sources,
 * 2026-10-02:**
 * - Channel A (settlement lines): distance-INDEPENDENT — the takeover
 *   (`session_before_compact` handler, index.ts) pulls settlement custom
 *   entries from the whole branch it is compacting; the ref-run u1 line rode
 *   compaction #4 verbatim (bank `main-242.jsonl` entry 205:
 *   `details.sam.u1`, summary tail "SAM settlement(s) … preserved verbatim").
 *   Caveat: that live case also had the close INSIDE the kept tail, so
 *   distance-independence is code-verified, not proven by that live rep.
 *   A DEFERRED audit (no settlement) makes the takeover bail to the native
 *   path — then even a "closed" stub survives only via channel B/C.
 * - Channel B (raw kept tail): pi keeps a ≥ 20k-token tail (settings
 *   `compaction.keepRecentTokens`, default 20,000 — pi v0.87.1 source,
 *   settings-manager.ts / compaction.ts cut-point walk; message-boundary
 *   aligned) in BOTH takeover and native compaction (the takeover returns pi's
 *   `firstKeptEntryId`). Measured in the ref-run compaction #4:
 *   `tokensBefore` 115,754, `firstKeptEntryId` at position 88,117 ⇒
 *   **27.6k kept**. pi v0.87.1 docs + source: default 20k, overridable —
 *   we do NOT override it (Paul, 2026-10-02).
 * - Channel C (retrieval): `details.sam` map + summary pointer + the
 *   `sam-tombstones/tombstone-<firstKeptEntryId>.jsonl` full-branch bank.
 * ⇒ the at-risk part at any fold = the **unclosed tail beyond the kept
 *   window**; "close now" converts work into settlement (A) and shrinks
 *   that tail.
 *
 * **Spec (Paul, 2026-10-02 — both classes share ONE ruler, the gap since the
 * last close; floor = the measured keepRecent default; NO override, NO dial):**
 *
 * `gap = ctx − baseline`. Baseline = session start (0), then re-stamped after
 * every successful `close_unit` and after every settlement-less compaction
 * (a loss event is a fresh stretch — the nudge "since the last close" clock
 * restarts). Nudges may only fire once `gap ≥ NUDGE_GAP_TOKENS`:
 *
 * | class    | condition                                   | fire policy                          |
 * |---       |---                                          |---                                   |
 * | `gap`    | `gap ≥ 20,000` (any zone)                   | ≤1 per stretch                        |
 * | `band`   | zone `watch`/`action` AND `gap ≥ 20,000`    | ≤1 per stretch (NOT an extra gate — "a second urgency nudge is allowed even if the earlier nudge still did not get a close_unit as answer" (Paul, verbatim); a band fire also consumes the gap flag of the stretch (the urgency supersedes it)) |
 * | `reasoning` | `toolCallsSinceReset ≥ 15` **AND** `thinkingSinceReset ≥ 5000` (Paul's ACTIVITY rulers, 2026-10-02; NO zone dependence, NO time) | re-armed after every fire / materialization — the frequency is proportional to the UNMATERIALIZED work (Paul's goal: "long research and reasoning turns result in more frequent checkpoints") |
 *
 * Floor rationale — 20k is Paul's ABSOLUTE LOWER BOUND (confirmed, 2026-10-02),
 * with two converging readings:
 * (1) the nudge rule itself: the retained window is the yardstick of what
 *     survives a fold (channel B) — a nudge below it anchors less than one
 *     retained window and is noise;
 * (2) the AUDITED CLOSE needs KV headroom — Paul's root cause of the 32k
 *     failure (his words, 2026-10-02): "the auditor failed because it tried
 *     to audit when kv was close to 32k context and failed because there was
 *     simply not much kv left". The banked pair (P4 armA @ registered 32,768 —
 *     audit stage FAILED, `report.md`: "no [sam-audit] user message", "verdict=
 *     undefined"; P5 armE @ 49,152 — 18/18 flawless) is that FAILURE MODE with
 *     this root cause. Nudging early (20k of new context) is exactly where KV
 *     headroom is maximal — the floor and the low-KV goal coincide.
 *     RETRACTION (2026-10-02, house rule): an earlier draft of this note read
 *     the P4 pair as a model-capability floor ("a sub-20k unit targets an
 *     audit case the model demonstrably cannot do") — Paul's KV root cause
 *     supersedes that reading; it is corrected here and in all shipped docs.
 *     ⇒ at a 42k window the floor degenerates (by design) to ONE nudge per
 *     stretch, at ~78% — the floor and the fold point coincide.
 *
 * Consequence in a healthy session (the "perfect scenario" property): if the
 * model closes at least every 20k of work, `gap` never reaches the floor ⇒
 * NO nudge ever fires; and at any fold the unclosed tail ≤ 20k ⇒ inside the
 * kept window (channel B) ⇒ nothing at risk. The nudges exist only for the
 * model that loses itself in a loop — exactly D7's purpose.
 *
 * **Mechanism (unchanged from the 2026-10-01 code-prep, still measured pi
 * 0.87.1):** evaluated per assistant `message_end` (a MEASURED decision
 * point — after the message, before the next LLM call); delivery ONE
 * `pi.sendUserMessage(text, { deliverAs: "steer" })` — streaming ⇒
 * steer-queue delivered after the current tool calls, BEFORE the next call
 * (zero extra model call by itself); idle ⇒ one short turn the model can act
 * on (close, or a brief continue). The nudge is a user message: visible to
 * the LLM AND in the session file.
 *
 * **Dials (house pattern):** `SAM_NUDGE` **DEFAULT ON** (Paul, 2026-10-02:
 * "nudge mode should be on by default"); the only opt-out is `SAM_NUDGE=off`;
 * active only under the v4 `close` dial (v3 dials stay byte-stable control
 * arms). ACTIVITY floors (dials, strict-int): `SAM_NUDGE_REASONING_CALLS`
 * (default 15 — measured: run-02's stretches are 22/20 calls; Paul: "tool count
 * seems fine as a start") and `SAM_NUDGE_REASONING_CHARS` (default 5000 —
 * Paul: "I suggest taking 5k, that grants 2 or 3 medium reasoning turns, or a
 * big one"; settled ref-run distribution: 24 blocks ≥ 2.5k, 14 ≥ 5k, max
 * 13,589 chars; the budget is incremental over the stretch). `NUDGE_GAP_TOKENS` is a CONSTANT (= 20,000, pi's
 * measured keepRecent default) — intentionally NOT a dial (Paul, 2026-10-02).
 * (Superseded 2026-10-02: `SAM_NUDGE_COOLDOWN_MS` — time is out of the
 * triggers, see the design correction below.)
 *
 * **DESIGN CORRECTION — NO TIME IN ANY TRIGGER (Paul, 2026-10-02, verbatim
 * core):** "we will never use actual time passed for our triggers if the
 * events they trigger are not time-related. time for nudges is irrelevant,
 * time passed is dependant on tool calls and the inference system used more
 * than the actual progress a model makes. only context size, amount of tool
 * calls, produced token[s], and maybe size of reasoning blocks should be
 * considered, time is not a good measure for llm work." Consequences:
 * - the 5-minute COOLDOWNS are gone from BOTH `gap` and `reasoning` (the
 *   per-stretch flags remain — activity-boundary, not time);
 * - `reasoning` gets its OWN rulers (not total context — Paul): a
 *   TOOL-CALL counter + a THINKING-CHARS budget since the last reset point,
 *   and it fires when BOTH cross their floors:
 *   "a reasoning nudge should happen after a significant amount of tool
 *   calls, especially after large tool calls and reasoning thereafter";
 * - `close_unit`, `write`, `edit` are RESET points, not counted (the close is
 *   the checkpoint; the write materializes the findings to disk — "a writing
 *   tool call should probably reset the reasoning-counter", Paul; extended to
 *   BOTH counters — my extension, vetoable); every other tool call
 *   (including failed ones — work and context were spent) increments the
 *   counter, and each assistant thinking block adds to the thinking budget;
 * - a NUDGE FIRE re-arms the counters (soft checkpoint: the ask was offered;
 *   re-crossing them means more unmaterialized work — my extension, vetoable:
 *   it is what makes long research turns yield MORE than one checkpoint in a
 *   context-sized window, Paul's stated goal);
 * - the surviving `at` field on the ledger entry is a provenance RECORD
 *   (F1), never a gate.
 * Wording (PROVISIONAL — Paul's style request, verbatim): "the nudge should
 * be more subtle, in the style of 'a lot of tool calls have passed, maybe we
 * can already close some findings'."
 *
 * **Hard guards (each pinned):** never while the close-audit is in flight
 * (D9 — the old `pendingCloses` co-guard was REMOVED 2026-10-02: it had been
 * silently swallowing every decision through run-02's ~36-min in-band
 * window, no trace — now only audit-in-flight/audit-fork suppress, and a
 * suppressed decision is LOGGED); never inside an audit-side session
 * (`lineIsAuditFork`), never on the v3 dials; the spawned prepare/audit
 * children are spawned with `SAM_NUDGE=off` forced (`childEnv` — they
 * inherit `process.env` by construction); a missing context ruler
 * (`getContextUsage()` without tokens) suspends `gap`/`band` (F3: the
 * governor never fabricates a ruler) — `reasoning` stays independent.
 *
 * **Known simplification (labelled, 2026-10-02):** on a RESUMED session the
 * baseline is 0 ⇒ `gap = current ctx` (the ledger's last-close position is
 * not re-derived into the runtime). Conservative direction (nudges more
 * likely, never less); a misfire costs one "continue". Battery + dry run
 * exercise fresh sessions; revisit if live reads flag it.
 *
 * **Provenance (F1 discipline):** the text starts with `NUDGE_MARKER`
 * ("[sam-nudge]" — model-visible AND in the session file), each nudge also
 * appends a `sam-nudge` CUSTOM ENTRY (not LLM-bound) carrying the class, the
 * gap, the zone and the ctx — the battery readout separates
 * self-partition from nudge-assisted; the operator gets an `emit()` note.
 *
 * **Text: PROVISIONAL — Paul owns the prompt wording (division of labor);
 * per the house rule the pins carry the exact current text — reword =
 * rewrite the pins (test/nudge.test.ts).**
 *
 * **Paul's goal (2026-10-02, verbatim):** "my goal is that long research and
 * reasoning turns result in more frequent checkpoints, so that even the huge
 * 'find any discrepancies' prompt has a chance of more than one close in one
 * context sized window". Measured support (run-02, bank `66cdd7b`): 70.5 %
 * of the message chars were tool results (reads alone 51.2 %, bash 19.2 %);
 * the close→fold stretch was 20 calls + 56,247 thinking chars with ZERO
 * checkpoints — exactly the shape this design re-arms.
 *
 * **Owed before any battery rep (D1 lesson — unit green ≠ process proof):**
 * a live dry run that a real steer/turn delivery reaches the model and a
 * `close_unit` answers it, covering `gap` and `band`, gated per F1.
 */
import { PI_DEFAULT_KEEP_RECENT_TOKENS } from "./gates.ts";
import { estimateMessageTokens } from "./estimate.ts"; // v0.0.33: the compaction gate's ruler
import { buildProjection, type PlainEntry } from "./projection.ts"; // v0.0.33: same (both modules are dependency-free)
import type { Zone } from "./governor.ts";
import { samEffectiveRaw } from "./settings.ts"; // v0.0.20/21: the settings dial layer (cycle is call-time-only)

export const NUDGE_ENV = "SAM_NUDGE";
export const NUDGE_MARKER = "[sam-nudge]";
export const NUDGE_LEDGER_CUSTOM_TYPE = "sam-nudge";

/** The custom type of DEFERRED (appended) model-facing nudge messages
 *  (2026-11-06, Paul's settled-model requirement — the design note
 *  `2026-11-06-no-sam-output-after-settled-model.md` in the dev repo).
 *  Deliberately distinct from the ledger type `sam-nudge`: ledger ENTRIES
 *  carry `data`, deferred MESSAGES carry `content`/`display`, and the
 *  dev-repo readout scripts filter by type — the two must not be
 *  conflated. The deferred text still starts with the `[sam-nudge]`
 *  marker (transcript provenance, as the live steers do). */
export const NUDGE_DEFERRED_CUSTOM_TYPE = "sam-nudge-deferred";

/** The gap floor — pi's measured keepRecent default (v0.87.1; the raw kept
 *  tail of every compaction, takeover and native). A CONSTANT by decision
 *  (Paul, 2026-10-02: no override, no dial) — it IS the "retain window" of
 *  the nudge rule (header: the 20k absolute lower bound — retained window +
 *  KV headroom — Paul's KV root cause on the P4/P5 pair supersedes the
 *  earlier capability-floor reading; retraction on record in the header). */
export const NUDGE_GAP_TOKENS = PI_DEFAULT_KEEP_RECENT_TOKENS; // = 20,000

export const DEFAULT_REASONING_CHARS = 5000; // the THINKING floor (Paul, 2026-10-02: "I suggest taking 5k, that grants 2 or 3 medium reasoning turns, or a big one" — settled ref run: 24 blocks ≥ 2.5k chars, 14 ≥ 5k, max 13,589; the budget is INCREMENTAL over the stretch, so 5k ≈ exactly that statement)
export const DEFAULT_REASONING_CALLS = 15; // the TOOL-CALL floor (Paul: "tool count seems fine as a start"); measured: run-02's two stretches are 22 and 20 calls (tool results = 70.5% of message chars)

/** Paul, 2026-10-02: the file-MUTATING tools are materialization points —
 *  the findings are on disk (auditable, re-derivable), so the long tool
 *  results may be discarded after the findings are made; the checkpoint
 *  meter starts over. `bash`/`read` etc. are the RESEARCH side (they
 *  accumulate the context the nudge protects). `close_unit` is the
 *  checkpoint itself (stretch reset). */
export const MATERIALIZING_TOOLS: readonly string[] = ["write", "edit"]; // pi v0.87.1 tool names (dist/core/tools/{write,edit})
export const CHECKPOINT_TOOL = "close_unit";

export type NudgeTrigger = "gap" | "band" | "reasoning";

/**
 * Option 2 (WISHLIST 2026-11-20, Paul's ack ruling): a D7 nudge HELD at fire
 *  time because pi's auto-compaction was imminent (a steer queued then would
 *  land behind the fold ack — the measured 2026-11-20 incident). Released at
 *  the NEXT turn_start — measured pi agent loop (1.5.2/1.6.0): the inner
 *  iteration = prepareNextTurn (compaction → the ack is queued as a steer)
 *  → steering re-poll → emit("turn_start") → DRAIN of queued steers → LLM
 *  call — so a steer queued at turn_start lands STRICTLY after the ack of
 *  the same iteration (FIFO). A stretch reset in the meantime (a close_unit
 *  tool result) retires the hold silently (resetNudgeStretch): the close is
 *  the checkpoint the held nudge asked for, and its result already carries
 *  the v0.0.50 fold offer — the close's settlement line is the provenance.
 *  `heldAt` is a provenance record only (the module's no-time-fields clause
 *  stands: it is never a gate). The stored `text` carries the context
 *  percent as of the hold (one LLM round stale at the earliest — the
 *  nudge's substance, the unclosed work, did not change). */
export interface HeldD7Nudge {
	/** The trigger class held ("gap" | "band" | "reasoning"). */
	trigger: NudgeTrigger;
	/** The exact nudge text (nudgeText — computed at the hold). */
	text: string;
	/** The hold's epoch-ms (ledger provenance only). */
	heldAt: number;
	/** The fire's rulers (ledger fidelity for the release entry). */
	zone: Zone;
	tokens: number | null;
	contextWindow: number | null;
	gapTokens: number | null;
	reasoningChars: number;
}

/**
 * Nudge runtime bookkeeping (in SamState; rebuilt fresh per session — the
 * session file's own `sam-nudge` entries are the durable provenance).
 * NO TIME FIELDS (Paul, 2026-10-02): the triggers act on context position
 * and on unmaterialized WORK (calls + thinking since the last reset) —
 * "time is not a good measure for llm work"; the only timestamps anywhere
 * in this module are the ledger's `at` provenance records, never gates.
 */
export interface NudgeRuntime {
	/** Class of the last fire (ledger/readout aid only — never a gate). */
	lastFireTrigger: NudgeTrigger | null;
	/** The `gap` class already fired in the current stretch. */
	firedGap: boolean;
	/** The `band` class already fired in the current stretch. */
	firedBand: boolean;
	/** ctx-token baseline of the current stretch: session start (0), then
	 *  re-stamped after every close / settlement-less compaction. */
	baselineTokens: number;
	/** A stretch reset (close / settlement-less compaction) awaits the next
	 *  observed ctx: it then becomes the new baseline (fresh stretch). */
	pendingBaselineReset: boolean;
	/** ACTIVITY ruler (the `reasoning` class, Paul 2026-10-02): tool calls
	 *  since the last reset point (close / write-edit materialization / any
	 *  nudge fire) — the "significant amount of tool calls" meter. */
	toolCallsSinceReset: number;
	/** ACTIVITY ruler: THINKING chars since the last reset point — the
	 *  "reasoning thereafter" budget. Accumulates over the stretch. */
	thinkingSinceReset: number;
	/** START PHASE (Paul, 2026-10-05): true only through the FIRST stretch —
	 *  the 2× gap floor is a start-of-session allowance; the first reset (a
	 *  close OR a fold) retires it (see `gapFloorFor`). */
	startStretch: boolean;
	/** Option 2 (2026-11-20): the nudge held for the imminent compaction, or
	 *  null — released at the next turn_start (strictly after pi's fold ack,
	 *  if any), retired silently by a stretch reset (the close is the
	 *  checkpoint it asked for). */
	held: HeldD7Nudge | null;
}

export function createNudgeRuntime(): NudgeRuntime {
	return {
		lastFireTrigger: null,
		firedGap: false,
		firedBand: false,
		baselineTokens: 0,
		pendingBaselineReset: false,
		toolCallsSinceReset: 0,
		thinkingSinceReset: 0,
		startStretch: true, // a fresh session starts in the start phase (Paul, 2026-10-05)
		held: null, // Option 2 (2026-11-20): nothing held at session start
	};
}

/* ── dials / env ─────────────────────────────────────────────────────────── */

export function nudgeEnabled(env: Record<string, string | undefined>): boolean {
	// D7 dial semantics — DEFAULT ON (Paul, 2026-10-02): the nudge is part
	// of the v4 `close`-dial behavior, not an opt-in experiment; the ONLY
	// opt-out is explicit `SAM_NUDGE=off`. (The nudge still activates only
	// under the `close` audit-delivery dial — v3 dials stay byte-stable
	// control arms, so this flip changes nothing on them.)
	// v0.0.20: the settings.json dial joins — env (if set) wins temporarily.
	const raw = samEffectiveRaw(NUDGE_ENV, env); // v0.0.21: in-session > env > settings > default
	return raw !== "off";
}

/** Strict int env reader (auditTimeoutMs precedent, closeaudit.ts): a value
 *  that is not a positive finite integer falls back — the dials never crash
 *  the session (F1). */
export function envInt(env: Record<string, string | undefined>, key: string, fallback: number): number {
	// v0.0.20: the settings.json layer joins under env for every envInt user —
	// keys not in the settings section are unaffected (sectionEnv only holds
	// the registry dials), so this changes nothing for the other envInt keys.
	const raw = samEffectiveRaw(key, env); // v0.0.21: in-session > env > settings > default
	if (raw === undefined || raw === "") return fallback;
	const n = Number(raw);
	if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) return fallback;
	return n;
}

/** Force `SAM_NUDGE=off` for spawn-children (they inherit process.env by
 *  construction — the audit child's WHOLE job is one verdict line, never a
 *  nudge conversation). Other dials (audit delivery, timeout) pass through.
 *  Signature = node's `spawn` env shape (`string | undefined` values). */
export function childEnv(base: Record<string, string | undefined>): Record<string, string | undefined> {
	return { ...base, [NUDGE_ENV]: "off", [SAM_CHILD_ENV]: "1" };
}

/** v0.0.56 (2026-12-03, Paul): the spawn-child marker. Every SAM child
 *  (stub/audit prepare + audit + summary children) boots with it via
 *  childEnv; the D10-A crash backstop skips in children — a child sees its
 *  parent's LIVE arm marker, not crash evidence. */
export const SAM_CHILD_ENV = "SAM_CHILD";

/** v0.0.56: true iff this process is a SAM spawn-child (`SAM_CHILD=1`). */
export function isSamChildProcess(env: Record<string, string | undefined>): boolean {
	return env[SAM_CHILD_ENV] === "1";
}

/**
 * v0.0.11 (2026-10-17, Paul): the audit-child deadline-nudge stamp. The
 * parent writes the SPAWN TIME (epoch ms) into the audit child's env;
 * the child-side SAM arms one one-shot timer at 50 % of the shared budget
 * (the budget itself rides the inherited `SAM_AUDIT_TIMEOUT_MS` — one dial,
 * one default, per R4) and steers the verdict reminder in at the halfway
 * mark. ONLY the audit child gets the stamp (the prepare child does not —
 * it must never receive a nudge). Deliberately UNGATED by SAM_NUDGE: D7
 * keeps the pressure/goal nudges off in the child; the deadline reminder is
 * the audit's own deadline — a separate mechanism, no new dial.
 */
export const AUDIT_STARTED_AT_ENV = "SAM_AUDIT_STARTED_AT_MS";

/* ── measurement ─────────────────────────────────────────────────────────── */

/** Summed THINKING chars of a message content block array (the "big
 *  reasoning block" ruler — usage.reasoning is 0 on kvllama, measured). */
export function reasoningCharsOf(content: readonly { type: string; thinking?: string }[] | null | undefined): number {
	let n = 0;
	for (const b of content ?? []) {
		if (b.type === "thinking" && typeof b.thinking === "string") n += b.thinking.length;
	}
	return n;
}

/* ── v0.0.33 compaction gate (pi's "Nothing to compact" guard) ──────────── */

/**
 * v0.0.33 (Paul, 2026-11-11): the estimated tokens of ALL projected content
 * AFTER the newest compaction's checkpoint — exactly pi's `prepareCompaction`
 * population (pi v1.5.2, compaction.ts: `boundaryStart` = the newest
 * compaction's projected index + 1). The budget is `keepRecentTokens` (the
 * DEFAULT is `PI_DEFAULT_KEEP_RECENT_TOKENS` = 20,000, compaction.ts:129)
 * measured over the PREVIOUS fold's retained raw tail PLUS everything new
 * since; the checkpoint's own system/summary sit BEFORE the boundary and do
 * not count. If the population is below the budget, the cut point cannot
 * advance past the first cut point: there is nothing to summarize
 * (`messagesToSummarize` empty, no turn prefix) and `prepareCompaction`
 * returns undefined — the manual fold throws "Nothing to compact (session
 * too small)" (measured 2026-11-10: the v0.0.32 fold offer fired on a
 * session whose checkpoint tail + new content was below 20k; `fold_now`
 * → the error, no state change). Equivalent reading (Paul's): such a fold's
 * post-compaction kept tail (excluding the new summary) would be below the
 * keepRecent budget — a compaction that summarizes nothing, so pi refuses.
 *
 * Approximations (documented): the estimator mirrors pi's `estimateTokens`
 * (estimate.ts — cross-checked in test/pi-semantics); `context_edit`
 * rewrites are not re-applied to the messages here (pi's projection applies
 * the latest edit per target — the edit delta is small against the 20k
 * budget); pi's budget is overridable in ITS settings (`compaction.
 * keepRecentTokens`), which SAM does not read — the default (20,000) is
 * what the gate uses (the operator's pi settings carry no override —
 * measured). Pure (total for the pins).
 */
export function sinceLastCompactionTokens(entries: PlainEntry[]): number {
	const projection = buildProjection(entries);
	// With a compaction present, buildProjection puts the newest compaction at
	// index 0 — its own system/summary messages sit before the boundary
	// (exactly pi's `boundaryStart = prevCompactionIndex + 1`); without one,
	// everything counts (pi: `boundaryStart = 0`).
	const boundary = entries.some((e) => e.kind === "compaction") ? 1 : 0;
	let total = 0;
	for (let i = boundary; i < projection.entries.length; i++) {
		for (const message of projection.entries[i].messages) total += estimateMessageTokens(message);
	}
	return total;
}

/* ── stretch bookkeeping (pure mutations of NudgeRuntime) ───────────────── */

/** A stretch reset: a successful close_unit OR a settlement-less compaction.
 *  Both fired-flags clear (a close re-arms both; a loss event restarts the
 *  clock — "no close within the last X context" is measured from the
 *  post-compact view, which is exactly the fresh unclosed context). The
 *  baseline re-stamp happens at the NEXT observed ctx (applyBaselineReset) —
 *  the first observation of the new stretch defines where it starts. */
/** A stretch reset: a successful close_unit OR a settlement-less compaction.
 *  Both fired-flags clear (a close re-arms both; a loss event restarts the
 *  clock — "no close within the last X context" is measured from the
 *  post-compact view, which is exactly the fresh unclosed context). The
 *  baseline re-stamp happens at the NEXT observed ctx (applyBaselineReset) —
 *  the first observation of the new stretch defines where it starts.
 *  START PHASE (Paul, 2026-10-05): ANY stretch reset ends the first stretch —
 *  the 2× gap floor is a start-of-session allowance (the model is still
 *  collecting info when a 1× nudge would be noise); after the first reset
 *  (close OR fold) the floor is back at 1× — "after a fold, the gap should be
 *  back at 1R again" follows automatically, and the post-close in-band
 *  urgency gate keeps its classic 1× form (the D9 safeguard, run-02). */
export function resetNudgeStretch(st: NudgeRuntime): void {
	st.firedGap = false;
	st.firedBand = false;
	st.pendingBaselineReset = true;
	st.startStretch = false; // the first stretch is over (close or fold)
	st.held = null; // Option 2 (2026-11-20): a close in the meantime retired the hold (it asked for exactly this checkpoint — its result carries the fold offer)
	materializeReset(st);
}

/** A MATERIALIZATION (Paul, 2026-10-02): the findings have reached disk via
 *  a `write`/`edit` — "a writing tool call should probably reset the
 *  reasoning-counter" (extended to BOTH activity counters — the extension is
 *  labelled in the design note; vetoable). The long tool results that
 *  preceded it become the evictable tail; the checkpoint meter starts over.
 *  (The stretch flags + baseline are untouched — a write is not a close, and
 *  the context position did not change.) */
export function materializeReset(st: NudgeRuntime): void {
	st.toolCallsSinceReset = 0;
	st.thinkingSinceReset = 0;
}

/** Bump the ACTIVITY rulers (pure, for the pins): one tool call (the
 *  research side) and/or `chars` more thinking. Accumulating over the
 *  stretch is the counter's job; deciding is `decideNudge`'s. */
export function bumpActivity(st: NudgeRuntime, over: { toolCall?: boolean; thinkingChars?: number } = {}): void {
	if (over.toolCall) st.toolCallsSinceReset += 1;
	if (over.thinkingChars) st.thinkingSinceReset += over.thinkingChars;
}

/** Stamp the new stretch baseline when a reset is pending and a ctx ruler
 *  exists. Pure/idempotent: without a pending reset it is a no-op; with a
 *  missing ruler the reset stays pending for the next observation (F3 —
 *  never fabricate a ruler, and never drop the pending reset). */
export function applyBaselineReset(st: NudgeRuntime, contextTokens: number | null): number | null {
	if (!st.pendingBaselineReset) return contextTokens;
	if (contextTokens === null) return null; // keep the reset pending
	st.baselineTokens = contextTokens;
	st.pendingBaselineReset = false;
	return contextTokens;
}

/** Record a fired nudge (wiring bookkeeping; kept pure for the pin). A
 *  `band` fire ALSO sets the gap flag of the stretch: the urgency supersedes
 *  the early nudge — the "close since the last close" ask has been delivered
 *  with the highest-priority wording, and the gap class must not re-fire on
 *  the very next observation (spam guard). */
export function applyNudgeFire(st: NudgeRuntime, trigger: NudgeTrigger): void {
	st.lastFireTrigger = trigger;
	if (trigger === "band") {
		st.firedBand = true;
		st.firedGap = true;
	} else if (trigger === "gap") st.firedGap = true;
	materializeReset(st);
}

/* ── decision ────────────────────────────────────────────────────────────── */

export interface NudgeDecisionInput {
	/** SAM_NUDGE enabled (DEFAULT ON; `off` = opt-out — wiring pre-checks;
	 *  re-checked here for the pure total). */
	enabled: boolean;
	/** the v4 `close` dial is active (wiring pre-checks; re-checked here). */
	closeDial: boolean;
	/** a close-audit is in flight (hard guard). */
	auditInFlight: boolean;
	/** this session is an audit side-session (hard guard). */
	auditFork: boolean;
	zone: Zone;
	/** the runtime CARRIES the activity rulers (Paul, 2026-10-02 — the
	 *  counters live on the stretch, not on the per-message decision). */
	st: NudgeRuntime;
	/** current ctx tokens; null = no ruler available (gap/band suspend — F3). */
	contextTokens: number | null;
	/** the gap floor (NUDGE_GAP_TOKENS by default; injectable for the pin).
	 *  The EFFECTIVE floor is gapFloorFor(st, …, actionEnter) — doubled in the
	 *  start phase while armed (Paul, 2026-10-05). */
	gapFloorTokens: number;
	/** the native compaction line W−R (governor `actionEnter`) when the ladder
	 *  exists — arms the start-phase doubling via `gapFloorFor`; null/undefined
	 *  ⇒ F3 (the base floor stands — never widen an unmeasured window). */
	actionEnter?: number | null;
	/** ACTIVITY floors (dials `SAM_NUDGE_REASONING_CALLS` /
	 *  `SAM_NUDGE_REASONING_CHARS`; injectable for the pin). NO TIME anywhere
	 *  in this type — Paul, 2026-10-02: time is not a measure of LLM work. */
	toolCallFloor: number;
	thinkingFloor: number;
}

export type NudgeDecision =
	| {
			fire: false;
			why:
				| "dial-off"
				| "not-close-dial"
				| "audit-in-flight"
				| "audit-fork"
				| "no-context-ruler"
				| "below-gap"
				| "gap-already-fired"
				| "band-already-fired";
			trigger?: never;
	  }
	| { fire: true; trigger: NudgeTrigger; why: string };

/** START-PHASE gap floor (Paul, 2026-10-05, verbatim): "after session
 *  start, the nudge gap should be 2R instead of 1R, as long as it is still
 *  2R away from a fold line … after a fold, the gap should be back at 1R
 *  again. since the fold might happen in the middle, there might be
 *  substantial work after 1R after the fold."
 *
 *  Mapping (measured): his 1R = the current floor NUDGE_GAP_TOKENS = pi's
 *  keepRecent default (20,000; gates.ts); 2R = 2× that. NOT the governor's
 *  reserve (16,384) — the two R-like constants must not be conflated.
 *
 *  Rules: the doubling stands while `st.startStretch` — true only through the
 *  FIRST stretch (any reset — a close OR a fold — retires it; the 2R is the
 *  start-of-session allowance — and the post-close in-band urgency gate keeps
 *  its classic 1× form, the D9 safeguard) — AND while the 2R nudge line still
 *  leaves ≥ 2R of headroom to the fold line actionEnter (= W−R), i.e.
 *  actionEnter ≥ 4× the base floor; otherwise (small windows, or no ruler at
 *  all — F3: never widen an unmeasured window) the base floor.
 *  Pure (total for the pins). */
export function gapFloorFor(st: NudgeRuntime, baseFloorTokens: number, actionEnter: number | null | undefined): number {
	if (!st.startStretch) return baseFloorTokens;
	if (typeof actionEnter !== "number" || !Number.isFinite(actionEnter) || actionEnter <= 0) return baseFloorTokens;
	return actionEnter >= 4 * baseFloorTokens ? 2 * baseFloorTokens : baseFloorTokens;
}

export function decideNudge(i: NudgeDecisionInput): NudgeDecision {
	if (!i.enabled) return { fire: false, why: "dial-off" };
	if (!i.closeDial) return { fire: false, why: "not-close-dial" };
	if (i.auditInFlight) return { fire: false, why: "audit-in-flight" };
	if (i.auditFork) return { fire: false, why: "audit-fork" };
	const inBand = i.zone === "watch" || i.zone === "action";
	if (i.contextTokens !== null) {
		const floor = gapFloorFor(i.st, i.gapFloorTokens, i.actionEnter);
		const gap = Math.max(0, i.contextTokens - i.st.baselineTokens);
		if (gap >= floor) {
			if (inBand) {
				// urgency: one per stretch (the per-stretch flag IS the anti-spam
				// — NO time is involved; Paul, 2026-10-02).
				if (!i.st.firedBand)
					return { fire: true, trigger: "band", why: `band-pressure (zone=${i.zone}, gap=${gap}, floor=${floor})` };
				return { fire: false, why: "band-already-fired" };
			}
			if (!i.st.firedGap) return { fire: true, trigger: "gap", why: `gap-reached (gap=${gap}, floor=${floor})` };
			return { fire: false, why: "gap-already-fired" };
		}
		// v0.0.50 (Paul 2026-11-20): the fold offer moved OUT of the nudge
		// into the close_unit tool RESULT (foldOfferForClose — the offer may
		// only exist AFTER a close, when everything up to it is summarized in
		// the settlement lines: a fold before a close orphans the unclosed
		// tail, which can sit far outside pi's retention window — measured
		// hazard 2026-11-20, gap 99.5k tokens). In band with gap < floor:
		// the unclosed tail fits inside the kept window — channels A+B cover
		// it — silence is the correct call (the decision falls through to the
		// activity class below).
	}
	// `reasoning` class — Paul's ACTIVITY rulers (2026-10-02): its own
	// counters, not total context, not time, not zone. A significant amount
	// of tool calls AND reasoning thereafter (both floors crossed since the
	// last close / write / nudge offer) — "a lot of tool calls have passed,
	// maybe we can already close some findings".
	if (i.st.toolCallsSinceReset >= i.toolCallFloor && i.st.thinkingSinceReset >= i.thinkingFloor) {
		return {
			fire: true,
			trigger: "reasoning",
			why: `activity (calls=${i.st.toolCallsSinceReset}≥${i.toolCallFloor}, thinking=${i.st.thinkingSinceReset}≥${i.thinkingFloor})`,
		};
	}
	// no class fired: the gap was below the floor (ruler present), or there
	// was no ruler at all (F3 — the governor never fabricates a ruler), and
	// the activity rulers have not crossed their floors yet.
	if (i.contextTokens !== null) return { fire: false, why: "below-gap" };
	return { fire: false, why: "no-context-ruler" };
}

/* ── text + ledger (PROVISIONAL — Paul's wording is the final one;
 *    reword = rewrite the test/nudge.test.ts pins, house rule) ──────────── */

/** The nudge the model reads. LIGHT by design: one state fact + one
 *  preserved decision (close the closable now, or continue) + the short
 *  reason. BOTH the `gap` and `band` variants carry the current context
 *  share when known (usage-backed; "an unknown share" branch) — Paul,
 *  2026-10-02: the current context is in the nudge, EXCEPT that the urgency
 *  call additionally carries the warning that a fold is imminent.
 *  `band` is that urgency variant (the fold-point rule: last close farther
 *  than the retained window, near the fold line → "climbing toward pi's
 *  compaction line" is the imminence warning). `gap` is the early-
 *  checkpoint variant (close while the audit fork is still small and fast).
 *  Both are aligned to the S7.1 unit categories (a substantial finding/
 *  question is closable too — mark assumptions and leads as open). */
/** v0.0.4 FOLD hint (2026-10-14, Paul; v0.0.50 relocation, Paul 2026-11-20):
 *  the fold offer sentence — carried in the close_unit tool RESULT after a
 *  contract-fulfilling close (`foldOfferForClose` decides WHEN). The
 *  standalone `fold` trigger (v0.0.31) and the `band`/`gap` appenders
 *  (v0.0.4) are REMOVED: the offer may only exist after a close, when
 *  everything up to it is in the settlement lines — a fold before a close
 *  orphans the unclosed tail, which can sit far outside pi's retention
 *  window (measured hazard 2026-11-20: the band nudge's hint fired with a
 *  99.5k-token unclosed gap). The 2026-11-21 reword (Paul) keeps the
 *  SUGGESTION form — the clean point is named, the fold is offered — and
 *  makes the incentive explicit (folding frees context: old tool outputs
 *  and reasoning go, the most recent context stays verbatim + the full unit
 *  summary) and states the turn contract itself (fold_now immediately ends
 *  the turn and cancels any SUBSEQUENT tool calls — measured 2026-11-21,
 *  order in the block decides: fold_now first + `sleep 5` ⇒ the sleep
 *  aborted, the fold proceeded alone; `sleep 5` first ⇒ the sleep completed
 *  and kept its output, then the fold). fold.ts carries the tool the hint
 *  points to. */
export const FOLD_NUDGE_HINT = (unit: number): string =>
	`Everything up to unit ${unit} is summarized in the settlement lines — ` +
	"a clean fold point: call fold_now if you want to free up context by discarding old tool call outputs and reasoning; fold_now immediately ends your turn and cancels any subsequent tool calls; you will retain the most recent context verbatim and the full unit summary; the next turn will be initiated by a sam-fold-ack.";

export function nudgeText(
	trigger: NudgeTrigger,
	facts: { contextPercent?: number | null; auditDepth?: "light" | "medium" | "full" | "none" } = {},
): string {
	const p = facts.contextPercent;
	const pct = typeof p === "number" && Number.isFinite(p) ? `${Math.round(p)}%` : "an unknown share";
	// v0.0.14 (Paul): the close nudges name the audit level that WILL be called
	// if the model does not override it — the same single derivation the close
	// uses (zone + dials + the /sam depth command, no tool arg), computed by the
	// caller. The sentence is the pin's wording; absent fact ⇒ the sentence is
	// absent (the pre-v0.0.14 shapes stay valid).
	// v0.0.50 (Paul 2026-11-20): the fold hint is GONE from the nudge texts —
	// the fold offer rides the close_unit tool result (foldOfferForClose):
	// offering a fold while unclosed work waits invites folding over the
	// unclosed tail (the measured 2026-11-20 hazard).
	// 2026-11-27 (pre-checks-only close): "none" gets its own sentence (no
	// model audit will be called) — the generic "a X audit will be called"
	// would be wrong for it.
	const depthNote =
		facts.auditDepth === "none"
			? " No model audit will be called (auditDepth=none — the close settles pre-checked)."
			: facts.auditDepth !== undefined
				? ` If you do not explicitly require any other depth, a ${facts.auditDepth} audit will be called.`
				: "";
	if (trigger === "band") {
		return (
			NUDGE_MARKER +
			` Context is at ${pct} of the window, climbing toward pi's compaction line. ` +
			"If you have a checkable deliverable, or a substantial finding or question worth keeping, " +
			"close it now with close_unit, even if it is not finished completely " +
			"(mark assumptions and leads as open, with their basis) — " +
			"otherwise continue only until your next checkable point, and close there. " +
			"Unmarked context may be lost at compaction." +
			depthNote
		);
	}
	if (trigger === "gap") {
		return (
			NUDGE_MARKER +
			` Context is at ${pct} of the window since your last close. ` +
			"A close this early is a cheap checkpoint — a close with a larger unit later may not be. " +
			"If a checkable deliverable, finding, claim, or open question is ready, " +
			"close it now with close_unit (mark assumptions and leads as open, with their basis); " +
			"if not, continue — and close at the next checkable point." +
			depthNote
		);
	}
	return ( /** many tool calls and reasoning */
		NUDGE_MARKER +
		" A lot of tool calls and a fair amount of reasoning have passed since the last checkpoint — " +
		"if you already have some findings worth keeping, consider a close. A close would let the raw tool reads drop out of " +
		"compaction; otherwise continue and close at a later point." +
		depthNote
	);
}

/* ── the close-result fold offer (v0.0.50, Paul 2026-11-20) ────────────── */

/** The five modes of the `foldAfterClose` dial (settings.ts registry;
 *  env `SAM_FOLD_AFTER_CLOSE`). */
export type FoldAfterCloseMode = "off" | "band" | "half" | "always" | "auto";

/** The facts the offer reads — all MEASURED at the close-result site
 *  (wiring computes them; F3: never fabricate a ruler). */
export interface FoldOfferFacts {
	/** the `foldAfterClose` dial value. */
	mode: FoldAfterCloseMode;
	/** the fold dial (`SAM_FOLD`) is on — the offer names the `fold_now`
	 *  tool, which must exist (wiring pre-checks; re-checked here for the
	 *  pure total). */
	foldDial: boolean;
	/** the nudge dial (`SAM_NUDGE`) is on — the offer is a nudge (the
	 *  `auto` mode does not require it — it is an action, not a nudge).
	 *  Wiring pre-checks; re-checked here. */
	nudgeDial: boolean;
	/** the close's audit FULFILLED the contract — VERIFIED / PLAUSIBLE /
	 *  CORRECTIONS / NOT-YET-VERIFIED (Paul's refinement 2026-11-21: only
	 *  UNVERIFIED-audit-failed carries no offer — a valid light verdict is a
	 *  contract fulfillment; a successful retry carries it in its own
	 *  result). */
	contractMet: boolean;
	/** the settled unit id the offer names (the clean point). */
	unitId: number;
	/** current ctx tokens at close time; null = no ruler (F3: the `band`/
	 *  `half` modes suspend — never fabricate a ruler). */
	ctxTokens: number | null;
	/** the model's context window (the `half` ruler); null = no ruler. */
	contextWindow: number | null;
	/** the governor zone at close time; null = no ladder (F3). */
	zone: Zone | null;
	/** pi would accept a manual fold NOW — the projected content after the
	 *  newest compaction's checkpoint reaches pi's keepRecent budget
	 *  (v0.0.33 gate — below it pi throws "Nothing to compact (session
	 *  too small)" — measured 2026-11-10). Wiring computes it
	 *  (`sinceLastCompactionTokens` over the branch). */
	compactable: boolean;
}

/** The fold offer for a just-settled close — the sentence the model reads
 *  in the close_unit tool RESULT (v0.0.50: moved out of the steering/
 *  deferred nudge messages — the offer may only exist AFTER a close, when
 *  everything up to it is summarized in the settlement lines). Returns
 *  the bare offer text (FOLD_NUDGE_HINT — the close-result builder joins
 *  it as a second line) or undefined (silence is the correct call).
 *
 *  Modes (Paul's spec, 2026-11-20):
 *  - `off`: never (the `fold_now` tool stays available — no offer).
 *  - `band`: the close landed in the pressure band (zone watch/action).
 *  - `half`: the close landed beyond 50% of the context window (DEFAULT).
 *  - `always`: the close landed in a compactable state (any).
 *  - `auto`: no offer — SAM folds itself (`autoFoldDue`; the wiring
 *    triggers the fold after the result is computed).
 */
export function foldOfferForClose(f: FoldOfferFacts): string | undefined {
	if (f.mode === "off" || f.mode === "auto") return undefined;
	// the offer is a nudge that names a tool: both dials must arm it
	// (`auto` is exempt — it is handled above as an action, not a nudge).
	if (!f.foldDial || !f.nudgeDial) return undefined;
	// Paul's refinement (2026-11-20, tightened 2026-11-21): the offer rides a
	// CONTRACT-FULFILLING close only — verified / plausible / corrections /
	// not-yet-verified. Only an UNVERIFIED (audit-failed) close offers
	// nothing; a successful retry offers from its own result.
	if (!f.contractMet) return undefined;
	// the v0.0.33 promise gate (Paul, measured 2026-11-10 on a 16k-token
	// branch): the offer names a fold pi would ACCEPT — so it rides no
	// close on a branch pi would reject ("Nothing to compact"). It applies
	// to every mode, not just `always` (a branch can be past 50% of the
	// window yet hold < 20k compactable tokens — a big compaction summary
	// plus a small fresh tail).
	if (!f.compactable) return undefined;
	switch (f.mode) {
		case "band":
			// F3: the zone must be MEASURED (no ladder ⇒ no ruler ⇒ silence).
			if (f.zone !== "watch" && f.zone !== "action") return undefined;
			return FOLD_NUDGE_HINT(f.unitId);
		case "half":
			// F3: both rulers must exist (never fabricate a window).
			if (f.ctxTokens === null || f.contextWindow === null || f.contextWindow <= 0) return undefined;
			// Paul: "beyond 50% of the total context window" — strictly more.
			if (f.ctxTokens > f.contextWindow / 2) return FOLD_NUDGE_HINT(f.unitId);
			return undefined;
		case "always":
			// v0.0.33 gate: the offer names a fold pi would accept.
			if (!f.compactable) return undefined;
			return FOLD_NUDGE_HINT(f.unitId);
	}
}

/** Should SAM fold ITSELF after this close (`auto` mode) — the same
 *  contract-fulfilling + compactable gate as the offer, minus the nudge
 *  dial (it is an action, not a nudge). The wiring additionally enforces
 *  the child-fork refusal (a child never folds) and the single-flight flag
 *  (the fold_now guards). */
export function autoFoldDue(f: FoldOfferFacts): boolean {
	return f.mode === "auto" && f.foldDial && f.contractMet && f.compactable;
}

/** The `sam-nudge` custom entry (session provenance; NOT sent to the LLM).
 * D9 (2026-10-02): a SUPPRESSED decision (a nudge that would have fired
 * while a hard guard held — audit-in-flight / audit-fork) is logged here
 * with `suppressed: true` + the guard reason + the would-be trigger —
 * F1: a suppressed decision must leave a trace (the run-02 incident's
 * ~36-min blind in-band window left none; that is the gap this closes).
 * "Below threshold" / "already fired" / "cooldown" stays unlogged (it is
 * a decision not to act, not a suppression). */
export interface SamNudgeLedgerEntry {
	trigger: NudgeTrigger;
	at: number;
	zone: Zone;
	tokens: number | null;
	contextWindow: number | null;
	/** ctx − baseline at the fire (the stretch's unclosed gap). */
	gapTokens: number | null;
	reasoningChars: number;
	/** 2026-11-06: how the model-facing message was (or will be) delivered —
	 *  "steer" (live, mid-turn) or "deferred" (appended; lands with the
	 *  next user turn — the model had settled, so no SAM-initiated round). */
	deliverAs: "steer" | "deferred";
	/** D9: true when the decision was suppressed by a hard guard (not sent). */
	suppressed?: boolean;
	/** D9: the guard that suppressed it ("audit-in-flight" | "audit-fork"; v0.0.25: + "stub-fork"; v0.0.31: + "close-in-flight" — the just-ended message contains the close_unit call). */
	suppressReason?: "audit-in-flight" | "audit-fork" | "stub-fork" | "close-in-flight";
	/** D9: the suppressed decision's reason string (decideNudge `why`). */
	suppressDetail?: string;
	/** Option 2 (2026-11-20): true when the decision was HELD at fire time
	 *  for the imminent compaction (the delivery is pending — released at the
	 *  next turn_start; the hold itself is traced here, the release leaves a
	 *  normal entry). */
	held?: boolean;
	/** Option 2: why the decision was held (only "compaction-imminent"). */
	heldReason?: "compaction-imminent";
}

export function nudgeLedgerEntry(f: {
	trigger: NudgeTrigger;
	now: number;
	zone: Zone;
	tokens: number | null;
	contextWindow: number | null | undefined;
	gapTokens: number | null | undefined;
	reasoningChars: number;
	deliverAs?: "steer" | "deferred"; // 2026-11-06: default "steer" (the live channel)
	held?: boolean;
	heldReason?: "compaction-imminent";
	suppressed?: boolean;
	suppressReason?: "audit-in-flight" | "audit-fork" | "stub-fork" | "close-in-flight"; // v0.0.25: the stub child; v0.0.31: the close-in-flight guard
	suppressDetail?: string;
}): SamNudgeLedgerEntry {
	return {
		trigger: f.trigger,
		at: f.now,
		zone: f.zone,
		tokens: f.tokens,
		contextWindow: f.contextWindow ?? null,
		gapTokens: f.gapTokens ?? null,
		reasoningChars: f.reasoningChars,
		deliverAs: f.deliverAs ?? "steer",
		...(f.held ? { held: true, heldReason: f.heldReason } : {}),
		...(f.suppressed ? { suppressed: true, suppressReason: f.suppressReason, suppressDetail: f.suppressDetail } : {}),
	};
}
