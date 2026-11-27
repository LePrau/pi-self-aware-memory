/**
 * Protocol text — the static, model-facing strings of pi-self-aware-memory.
 *
 * Everything here is the contract between the extension and the auditor model:
 * change a string only when you also change the tests that pin it and the
 * design note (2026-09-25 p2 design). The marker family is
 * `[sam-`-prefixed so that injected lines are recognizably self-noise and are
 * never counted as work (plan constraint F4).
 */

/** Marker prefix shared by every message the extension injects. */
export const SAM_MARKER_PREFIX = "[sam-";

/** Prefix of the audit instruction (identifies audit user messages). */
export const AUDIT_INSTRUCTION_PREFIX = "[sam-audit]";

/**
 * v0.0.11 (2026-10-17, Paul): the audit-child deadline nudge. The parent
 * stamps SAM_AUDIT_STARTED_AT_MS into the audit child's env; the child-side
 * SAM arms one one-shot timer at 50 % of the shared budget (4 min at the
 * default 8 min) and steers this message in. Measured pi 0.87.1: a queued
 * steer continues the print run with a further turn, so findLastAuditTurn
 * treats the nudge message as TRANSPARENT and the reply of record is the
 * last non-empty assistant turn AFTER the nudge — the re-emit clause below
 * is load-bearing (it keeps that turn a clean verdict block even when the
 * nudge lands late, after the original verdict).
 */
export const AUDIT_DEADLINE_PREFIX = "[sam-audit-deadline]";

/** The one-shot deadline reminder delivered to the audit child at 50 % of
 * its budget. Wording = pins (house rule). */
export function auditDeadlineNudgeText(budgetMs: number): string {
	const minutes = Math.max(1, Math.round(budgetMs / 60_000));
	return (
		`${AUDIT_DEADLINE_PREFIX} Your audit time budget is nearly spent (about half of the ` +
		`~${minutes} min total has passed). Deliver the verdict asked on line 1 now, from what you ` +
		`have checked so far — mark unchecked facts 'unverified:' or 'plausible:' on their section ` +
		`lines. If you have already delivered your final verdict, re-emit it exactly and stop.`
	);
}

/** Prefix of the auto-mode stub request (P3; identifies auto stub turns). */
export const AUTO_STUB_PREFIX = "[sam-stub]";

/** Prefix of the undo-ack user message. */
export const UNDO_ACK_PREFIX = "[sam-internal]";

/**
 * The in-series audit instruction, appended as a user message after a close.
 * `unitId` is the ledger unit number. The ground-truth mandate is deliberate:
 * in P1 the auditor followed a dishonest stub when the task text also pushed
 * the false claim (1/10 planted-claim miss) — the mandate fixes that by
 * ranking entries (observed tool outputs, file contents) above task and stub.
 */
/**
 * The audit turn's instruction — SELF-CONTAINED (P4 R2, after the measured
 * live gap 2026-09-30: "in the conversation above" was unresolvable once
 * native compaction had compacted the span, and the auditor was left a
 * mandate with no reachable referent). The instruction now carries:
 * - the stub VERBATIM (the claim being audited — no lookup needed); the
 *   close-time floor when recorded (system-extracted facts: files touched,
 *   errors, retries, non-triviality — objective, code-computed, not claimed);
 * - the ground-truth mandate (unchanged P1 fix: entries override the stub);
 * - an honest pointer to the session file when the entries are out of view
 *   (F1: the session file preserves every original byte — the raw span is
 *   still there and may be read), so the audit remains decidable in the
 *   compacted case instead of degrading to a guess.
 * Shape compatibility: still `[sam-audit] Unit N …` (the rebuild finder,
 * isSamInjected and the walk guards match prefix + unit id).
 */
export interface SamAuditPayload {
	stub?: string;
	evidence?: { files?: string[]; errors?: number; retries?: number; nonTrivial?: boolean };
	/** 2026-11-18 (stub pre-checks): the deterministic pre-check block (flat
	 *  entries — clock, Git repos checked, found / no-cheap-result lines),
	 *  rendered between the RECORDED AT CLOSE line and the ground-truth
	 *  mandate. Absent = the pre-check did not run (dial off, no
	 *  ctx.executeTool on this build, the circuit breaker, or nothing to
	 *  check). The auditor treats its lines as recorded facts of the close
	 *  path — deterministic output, not a model claim. */
	prechecks?: string;
}

/**
 * 2026-11-25 (Paul — WISHLIST "improve clarity for role of model in an audit
 * session"): the AUDITOR ROLE preamble, shared by every audit instruction
 * (full, branch, medium, light). Measured failure mode (dev repo
 * 2026-10-19-narrative-first-audit-failures.md): the child on the fork
 * sometimes loses its auditor identity — the thinking shows "I'm the main
 * session, not an audit fork" (unit 33), or the child takes over the
 * working session's job (writes a report to the user, waits for the user —
 * unit 101), opening its reply with narrative instead of the verdict line
 * (unparseable → the D9 audit-failed hatch). The preamble states the role
 * up front: who you are, what the history above is, and the single task.
 * Inserted after the `[sam-audit] Unit N was just closed.` opener (the
 * rebuild finder keys off that prefix + unit id — it stays first).
 * Wording = pins (house rule).
 */
export const AUDIT_ROLE_PREAMBLE =
	`You are the AUDIT CHILD — a separate side-branch session forked from the working ` +
	`session, created for this one audit and used for nothing else. You are NOT the working ` +
	`session: the conversation above is your evidence about the unit, not your task. ` +
	`Do no other work — no reports to the user, no replies to earlier messages, no ` +
	`continuation of the session's task. Your single job: audit the unit as instructed below, ` +
	`and reply with the verdict in the exact format given, then stop.`;

export function auditInstruction(unitId: number, payload?: SamAuditPayload): string {
	const stub = payload?.stub?.trim();
	const prechecks = payload?.prechecks;
	const ev = payload?.evidence;
	const facts = ev
		? [
				`files: ${(ev.files ?? []).length === 0 ? "(none observed)" : (ev.files ?? []).join(", ")}`,
				`errors: ${ev.errors ?? 0}`,
				`retries: ${ev.retries ?? 0}`,
				`non-trivial work: ${ev.nonTrivial ? "yes" : "no"}`,
			].join(" · ")
		: null;
	return (
		`${AUDIT_INSTRUCTION_PREFIX} Unit ${unitId} was just closed. ` +
		`${AUDIT_ROLE_PREAMBLE} ` +
		`Audit the stub below against what actually happened in the unit. ` +
		(stub ? `\nSTUB (verbatim):\n${stub}\n` : "") +
		(facts ? `RECORDED AT CLOSE (system-extracted from the span): ${facts}. ` : "") +
		(prechecks ? `\nCHEAP PRE-CHECK (deterministic — no model reasoning involved):\n${prechecks}\n` : "") +
		`Where the stub and the unit's entries disagree, the entries are ground truth: ` +
		`observed tool outputs and file contents override both the stub and the task's claims. ` +
		`A claim the stub marks as intermediate and open — an assumption, a lead, or a suspected ` +
		`conflict, with its observed basis and what would verify it — is not itself a correction; ` +
		`audit it for the marking (clearly open, named basis, verify pointer), not for whether the ` +
		`assumption holds. ` +
		// 2026-10-06 (Paul, audit-ergonomics): economy + the evidence hierarchy — the audit
		// is cheap by design: it does not earn its cost by re-running what the unit already
		// ran, and a specific fact may legitimately stay unverified (not forced either-or).
		`Economy: a tool output recorded in the unit's entries is the evidence of record — ` +
		`trust it for what it says, do not re-derive it. Long-running or expensive commands are ` +
		`discouraged: if a command must run, give it a low-latency timeout (well under a minute), ` +
		`and never re-run a test suite, a build, or other costly work when a targeted read or ` +
		`recorded output answers the question. ` +
		`An escape exists for what you choose not to verify: a specific fact you could not verify ` +
		`and are not correcting stays as claimed, marked unverified — say so explicitly where it ` +
		`appears, instead of asserting it VERIFIED or forcing a correction. ` +
		// MEDIUM AUDIT TIER (2026-10-17, Paul): PLAUSIBLE is a universal verdict — the level of
		// audit does not change the nature of a verification. A claim that survives the check
		// without contradiction but that no cheap check can verify does not get forced
		// VERIFIED — it stands PLAUSIBLE (line 1 PLAUSIBLE, the section line marked).
		`A claim that survives your check without contradiction, but that no cheap check can verify ` +
		`(a long-run result, an interpretive or causal claim), stands PLAUSIBLE — reply PLAUSIBLE ` +
		`on line 1 and mark that section line 'plausible: <fact>', instead of forcing it VERIFIED. ` +
		`If the unit's entries are no longer in view (for example, because native compaction compacted them), ` +
		`this instruction is self-contained: judge the stub against the recorded facts above; the raw span is ` +
		`preserved verbatim in this session's file (find the sam close record for Unit ${unitId}), and you may read it. ` +
		// 2026-10-17 (Paul): NYV allowed for the full audit too — a completed audit that
		// verified nothing settles honestly at the weakest rung (the D9 hatch is reserved
		// for audit-PROCESS failures: timeout, missing/truncated/unparseable reply).
		`If you could not check anything at all, reply NOT-YET-VERIFIED: <short reason>. ` +
		`Reply exactly VERIFIED, PLAUSIBLE, or CORRECTIONS: <short list>, and nothing else.`
	);
}

/** The undo-ack user message (`/sam undo` rides a minimal turn, see design note §5). */
export function undoAck(unitId: number): string {
	return `${UNDO_ACK_PREFIX} undo of unit ${unitId} requested. Reply with exactly OK.`;
}

/**
 * The auto-mode stub request (P3): for an UNMARKED closed-off block, one
 * in-series turn where the model writes the stub by calling close_unit —
 * the existing close flow (ledger, audit, fold) then carries it exactly as
 * a normal unit. Injected text, so `isSamInjected` excludes it from unit
 * openers (F4).
 */
/**
 * v0.0.25 (2026-10-25, summary child): mode-aware. In summaryMode=fork the
 * P3 rescue is a STUBLESS close — the summary child on a fork writes the stub
 * (the main model must not author it in-session; a stub passed here would
 * bypass the fork-mode contract and is refused by the close_unit handler).
 */
export function autoStubInstruction(firstEntryId: string, lastEntryId: string, summaryMode: "main" | "fork" = "main"): string {
	const call = summaryMode === "fork"
		? `and call close_unit WITHOUT a stub (the summary child on a fork summarizes that block from context and commits it via update_unit). Nothing else.`
		: `and call close_unit with that stub (1-4 sentences, cite what you observed). Nothing else.`;
	return (
		`${AUTO_STUB_PREFIX} Context pressure is high and the work block between entry ${firstEntryId} and entry ${lastEntryId} has no stub. ` +
		`Summarize that block now: what was done, the observed facts (tool outputs, file:line, counts, errors), ` +
		call
	);
}

/**
 * v0.0.25 (2026-10-25, summary child): the FORK-MODE close's first child —
 * the stub child's instruction. Delivered as a print-mode prompt on the FORK
 * (a side branch of the working session — the same fork mechanism as the
 * audit child, honouring forkMode: reduced after compaction, pi's full fork
 * otherwise). The child summarizes the closed span FROM CONTEXT (no tool
 * reads — Paul) and commits the stub by calling update_unit; the parent
 * extracts the toolCall args from the fork file (model-free). Reuses the
 * [sam-stub] prefix (P3) — the child's identity predicate
 * (lineIsStubFork, closeaudit.ts) keys off it.
 */
export function summaryChildInstruction(unitId: number): string {
	return (
		`${AUTO_STUB_PREFIX} Unit ${unitId} closes now (summaryMode=fork: you are the summary child on a fork of the working session — a side branch; the working session waits). ` +
		`Summarize the work in this session since the last closed unit — the latest "[Unit N ✓]" line in the session, or the whole session if there is none — into ` +
		`1-4 sentences capturing what was done AND what was checked, with the key facts and file/line references that must survive. ` +
		`Cite what you observed (tool outputs, file contents), not what the task claimed — the reconciliation reasoning (what you verified, what you left open) is precisely what the audit verifies. ` +
		`For findings you derived, but could not yet verify (assumptions, leads, suspected conflicts), mark them as intermediate and open, never as settled — and name the claim, the basis you observed, and what would verify it. ` +
		`Summarize from what is already in this session: do not call read or any other tool. ` +
		`When the stub is ready, call update_unit with it (no unitId — it resolves to this pending unit ${unitId}). Nothing else.`
	);
}

/** Stub replacement text for the first entry of a folded unit. */
export function foldStubText(unitId: number, stub: string, corrections?: string): string {
	const base = `[Unit ${unitId} ✓] ${stub}`;
	return corrections ? `${base} [CORRECTIONS: ${corrections}]` : base;
}

/** Detects a user message injected by this extension (audit instruction, undo ack). */
export function isSamInjected(text: string): boolean {
	return text.startsWith(SAM_MARKER_PREFIX);
}

/* ── P5 (2026-09-30): branch-audit — the side-branch audit + settlement ── */

/**
 * The branch-audit's section names (Paul's Q3 shape, 2026-09-30). The audit
 * reply's FIRST LINE stays exactly `VERIFIED` or `CORRECTIONS: <list>` (the
 * existing parseVerdict contract — the fold policy keys off that class);
 * the sections follow on their own lines and are EXTRACTED by SAM into the
 * settlement line — zero added inference, single source of truth (the reply).
 * EVIDENCE is the P5 addition: verbatim must-survive output (e.g. the H1
 * MARKER lines) so the compaction-takeover summary keeps what the
 * continuation needs (the C/D battery showed the continuation depends on
 * such lines; the takeover summary is the only place they survive pi's
 * summarizer).
 */
export const BRANCH_AUDIT_SECTION_NAMES = ["FACTS", "DECISIONS", "DISPROVED", "EXPLORED-DISCARDED", "EVIDENCE"] as const;

/**
 * The branch-audit instruction (P5). Self-contained like the R2 in-series
 * audit (same `[sam-audit]` prefix + unit id — the rebuild finder and
 * isSamInjected keep working), plus the reply-format block. Delivered on the
 * FORK file (a side branch of the session tree); the main session never
 * sees it. Deliverable via pi.sendUserMessage on the fork, or via the /sam
 * audit command (which drives the fork/switch dance).
 */
/**
 * MEDIUM AUDIT TIER (2026-10-17, Paul): the SECTIONED REPLY FORMAT shared by
 * the full and the medium audit (one line per section — the extraction and
 * the settlement line are unchanged; the line-1 contract differs per depth:
 * full has no NOT-YET-VERIFIED escape, medium's total-failure escape keeps it).
 */
function sectionedReplyFormat(unitId: number, line1: string): string {
	return (
		`Reply format: line 1 ${line1}. ` +
		`Then, one line per section, each "NAME: content", omitting empty sections — ` +
		`FACTS: <each observed fact that must survive, ONE ITEM PER LINE>; ` +
		`DECISIONS: <each decision made, ONE ITEM PER LINE>; ` +
		`DISPROVED: <each claim found false, with the observed value, one per line>; ` +
		`EXPLORED-DISCARDED: <each path explored and dropped, one per line>; ` +
		`EVIDENCE: <verbatim output lines that must survive afterwards (e.g. MARKER lines), one per line>. ` +
		`(the post-compaction summary renders each of these lines as its own bullet point — one item per line is the contract) ` +
		// 2026-10-06 (Paul): the per-fact unverified escape in the sectioned format — a fact
		// may ride its line explicitly unverified (the verdict line is not downgraded for that alone).
		`(a fact you did not verify and are not correcting: write it as 'unverified: <fact>' — the escape is per-fact, ` +
		`the unit's verdict line is not downgraded for it) ` +
		// MEDIUM AUDIT TIER (2026-10-17): the per-fact PLAUSIBLE marker — a fact that holds up
		// after the check without contradiction, but a cheap check cannot verify.
		`(a fact that holds up after your check without contradiction, but a cheap check cannot verify — ` +
		`a long-run result, an interpretive or causal claim: write it as 'plausible: <fact>') ` +
		`Nothing else after the sections.`
	);
}

export function branchAuditInstruction(unitId: number, payload?: SamAuditPayload): string {
	const base = auditInstruction(unitId, payload);
	const format = sectionedReplyFormat(
		unitId,
		// full's line-1 contract (2026-10-17, Paul: NYV allowed for full too — a completed
		// audit that verified nothing settles honestly NOT-YET-VERIFIED; the D9 hatch is
		// reserved for audit-PROCESS failures). Same escape shape as the medium tier.
		`exactly VERIFIED, PLAUSIBLE, or CORRECTIONS: <short list>, or (if you could not check anything at all) NOT-YET-VERIFIED: <short reason>`,
	);
	return base.replace(/Reply exactly VERIFIED, PLAUSIBLE, or CORRECTIONS: <short list>, and nothing else\.$/, format);
}

/**
 * MEDIUM AUDIT TIER (2026-10-17, decided by Paul — the routine close): the
 * instruction for a close BELOW the band (the new auto default — "medium is
 * the new default for auto, aside light"). Contract (Paul's rulings +
 * labelled synthesis):
 * - cross-check the stub against the unit's entries CHEAPLY; tool calls are
 *   allowed but only to confirm or refute a specific named claim (file
 *   reads, greps, bounded checks well under a minute) — never a redo of the
 *   unit's work (no re-running tests, builds, sweeps or research; a recorded
 *   tool output is the evidence of record). The budget is QUALITATIVE (no
 *   hard tool-call cap — batching several small checks over a few calls is
 *   fine; the incentive is to avoid excessively long or complex calls);
 * - the aim is CONTRADICTION DETECTION, not a cheaper verified: a claim a
 *   cheap check confirms stands verified; a claim a cheap check cannot
 *   settle stands PLAUSIBLE if nothing in the session contradicts it;
 * - the wall clock is the SAME as the full audit (SAM_AUDIT_TIMEOUT_MS —
 *   Paul: cold-KV-cache incidents eat the budget, the lighter checks make
 *   the medium audit faster inherently, a shorter hard cap would not);
 * - line 1: VERIFIED / PLAUSIBLE / CORRECTIONS / NOT-YET-VERIFIED (the
 *   total-failure escape — nothing could be checked at all).
 *
 * Wording = pins (house rule): this string ships with its test pins and is
 * vetoable by its owner (reword = pin rewrite).
 */
export function mediumAuditInstruction(unitId: number, payload?: SamAuditPayload, budgetMs?: number): string {
	const stub = payload?.stub?.trim();
	const prechecks = payload?.prechecks;
	// v0.0.14 (Paul, stop-early medium audit): budget awareness — the EFFECTIVE
	// timeout of this close (per-depth dials resolved by the parent) tells the
	// child its wall-clock limit up front, instead of only via the deadline
	// nudge at budget/2 (too late to help, measured 2026-10-18).
	const budget =
		typeof budgetMs === "number" && Number.isFinite(budgetMs) && budgetMs > 0
			? ` You have a wall-clock budget of about ${Math.max(1, Math.round(budgetMs / 60_000))} minutes, and each reasoning turn can take a minute or more: put all planned checks into a single parallel tool-call batch (at most two batches total), and once your checks suffice for a contradiction judgment, deliver the verdict — do not chase completeness.`
			: "";
	const ev = payload?.evidence;
	const facts = ev
		? [
				`files: ${(ev.files ?? []).length === 0 ? "(none observed)" : (ev.files ?? []).join(", ")}`,
				`errors: ${ev.errors ?? 0}`,
				`retries: ${ev.retries ?? 0}`,
				`non-trivial work: ${ev.nonTrivial ? "yes" : "no"}`,
			].join(" · ")
		: null;
	const intro =
		`${AUDIT_INSTRUCTION_PREFIX} Unit ${unitId} was just closed. ` +
		`${AUDIT_ROLE_PREAMBLE} ` +
		`MEDIUM AUDIT (the routine close): cross-check the stub below against what actually ` +
		`happened in the unit — cheaply. ` +
		(stub ? `\nSTUB (verbatim):\n${stub}\n` : "") +
		(facts ? `RECORDED AT CLOSE (system-extracted from the span): ${facts}. ` : "") +
		(prechecks ? `\nCHEAP PRE-CHECK (deterministic — no model reasoning involved):\n${prechecks}\n` : "") +
		`Where the stub and the unit's entries disagree, the entries are ground truth: ` +
		`observed tool outputs and file contents override both the stub and the task's claims. ` +
		`A claim the stub marks as intermediate and open — an assumption, a lead, or a suspected ` +
		`conflict, with its observed basis and what would verify it — is not itself a correction; ` +
		`audit it for the marking (clearly open, named basis, verify pointer), not for whether the ` +
		`assumption holds. ` +
		`You may make tool calls, but ONLY to confirm or refute a specific claim: read a file the ` +
		`stub names, grep for a value, a bounded check (well under a minute). You may not redo ` +
		`the unit's work: no re-running tests, builds, sweeps or research — a tool output recorded ` +
		`in the unit's entries is the evidence of record. Batching several small checks over a few ` +
		`calls is fine; nothing long-running or complex.` +
		budget +
		`Your aim is contradiction detection, not a cheaper verified: a claim a cheap check ` +
		`confirms stands verified; a claim a cheap check cannot settle (a long-run result, an ` +
		`interpretive or causal claim) stands PLAUSIBLE if nothing in the session contradicts it — ` +
		`mark it 'plausible: <fact>' on its section line. PLAUSIBLE is a complete answer, not a ` +
		`failure: name any possible conflict you observed and let the main session double-check it. ` +
		`If the stub directly contradicts ` +
		`something the session shows, reply CORRECTIONS: <short list>. ` +
		`If the unit's entries are no longer in view (for example, because native compaction compacted them), ` +
		`this instruction is self-contained: judge the stub against the recorded facts above; the raw span is ` +
		`preserved verbatim in this session's file (find the sam close record for Unit ${unitId}), and you may read it. ` +
		`If you could not check anything at all, reply NOT-YET-VERIFIED: <short reason>. ` +
		`Nothing else.`;
	return intro.replace(
		/Nothing else\.$/,
		sectionedReplyFormat(
			unitId,
			`exactly VERIFIED, PLAUSIBLE, or CORRECTIONS: <short list>, or (if you could not check anything at all) NOT-YET-VERIFIED: <short reason>`,
		),
	);
}

/**
 * D8 (2026-10-02, decided by Paul — the LIGHT audit) — the instruction for
 * a close inside the band (\u2265 W−2R, near the compaction line). Contract
 * (Paul's words + labelled synthesis): ONE TURN, ZERO TOOL CALLS; it "just
 * checks that filenames and statements have been delivered, not verify
 * them all"; claims the stub marks open STAY open; every claim not marked
 * open is NOT YET VERIFIED; it may "burn through the last 16k of context
 * that usually are reserved for pi-compaction" (the child window is the
 * full slot; the child is disposable — compaction inside it is
 * cancelable, the child is used no further after the audit); it is NOT a
 * fold-avoidance mechanism (synthesis — vetoable).
 *
 * Wording = pins (house rule): this string ships with its test pins and is
 * vetoable by its owner (reword = pin rewrite).
 */
export function lightAuditInstruction(unitId: number, payload?: SamAuditPayload): string {
	const stub = payload?.stub?.trim();
	const prechecks = payload?.prechecks;
	const ev = payload?.evidence;
	const facts = ev
		? [
				`files: ${(ev.files ?? []).length === 0 ? "(none observed)" : (ev.files ?? []).join(", ")}`,
				`errors: ${ev.errors ?? 0}`,
				`retries: ${ev.retries ?? 0}`,
				`non-trivial work: ${ev.nonTrivial ? "yes" : "no"}`,
			].join(" \u00b7 ")
		: null;
	return (
		`${AUDIT_INSTRUCTION_PREFIX} Unit ${unitId} was just closed. ` +
		`${AUDIT_ROLE_PREAMBLE} ` +
		`LIGHT AUDIT: the session is near the ` +
		`compaction line, so this is ONE turn and you make NO tool calls \u2014 no file reads, nothing executed; ` +
		`work only from what this session already shows. ` +
		`Check DELIVERY, not correctness: (1) that the files and outputs named in the stub and the recorded ` +
		`close facts are present in the unit's record above; (2) that the stub's statements are the delivered ` +
		`statements of the unit. ` +
		`Do NOT re-verify the content of any claim. ` +
		`A claim the stub marks as intermediate and open (an assumption, a lead, a suspected conflict) STAYS open. ` +
		`Every claim that is not marked open is NOT YET VERIFIED. ` +
		(stub ? `\nSTUB (verbatim):\n${stub}\n` : "") +
		(facts ? `RECORDED AT CLOSE (system-extracted from the span): ${facts}. ` : "") +
		(prechecks ? `\nCHEAP PRE-CHECK (deterministic — no model reasoning involved):\n${prechecks}\n` : "") +
		`If the unit's entries are no longer in view, this instruction is self-contained: the raw span is ` +
		`preserved verbatim in this session's file (find the sam close record for Unit ${unitId}), and you may ` +
		`note that in the delivery check. ` +
		`Reply exactly NOT-YET-VERIFIED: \u003cfiles: \u003cdelivered\u003e/\u003ctotal\u003e present; statements: delivered\u003e, and nothing else.`
	);
}

/**
 * D9 (2026-10-02, decided by Paul — the audit-failure hatch): the section
 * names of the SYNTHESIZED settlement (built by the extension when the
 * audit failed completely — there is no auditor reply to parse). The
 * content survives channel A exactly as described in the decision: "it
 * would still hold the filenames, dates, hashes and whatever the model
 * summarized" — that is the STUB + the RECORDED AT CLOSE evidence (the
 * close record is the source; nothing is re-derived). The status carries
 * the model's instruction: claims are UNVERIFIED — "verify before
 * acting". (My naming — flagged, vetoable: `UNVERIFIED-AUDIT-FAILED`.)
 */
export const WEAK_SETTLEMENT_SECTION_NAMES = ["STUB", "FILES", "REASON"] as const;

/**
 * Builds the settlement line (Paul's Q1/Q3 shape, retrievalId first — the
 * pi-smart-compact `smart_context` "ID on line 1" convention):
 *   `<hash> VERIFIED: fact 1, fact 2, decision 3, disproved 4, explored and discarded 5`
 * (+ `, evidence: <…>` when present). The record's `sections` map carries
 * the full values (the line is the display + compaction-summary form).
 * Pure; verified stable byte-for-byte by the suite pin.
 */
export function settlementLine(retrievalId: string, verdictClass: string, sections: Record<string, string>): string {
	// D8/D9 (2026-10-02): the two new settlement classes carry their own
	// shapes — the must-survive content is the audit object itself (the
	// delivery note / the model's summary), not the five audit sections.
	// AUTO-RETIRE (2026-10-16): the synthesized system settlement carries its
	// item list + fold in the "AUTO-RETIRE" section (the glue composes it).
	if (verdictClass === "AUTO-RETIRE") {
		const info = sections["AUTO-RETIRE"] ?? "";
		return info === "" ? `${retrievalId} AUTO-RETIRE — system-retired (no items)` : `${retrievalId} AUTO-RETIRE: ${info}`;
	}
	if (verdictClass === "NOT-YET-VERIFIED") {
		const note = sections["NOT-YET-VERIFIED"] ?? "";
		// D11 batch (2026-10-02): the weak line carries the STUB when the record
		// has one (content survival — the D9-hatch parity: "so the summary does
		// not get lost"); records without one (v3-era / pre-batch) keep the old
		// shape byte-identical (backward compatible).
		const stub = sections["STUB"] ?? "";
		const parts: string[] = [];
		if (stub !== "") parts.push(stub);
		if (note !== "") parts.push(note);
		const head = parts.length > 0 ? `NOT-YET-VERIFIED: ${parts.join(" · ")}` : "NOT-YET-VERIFIED";
		return `${retrievalId} ${head} — unmarked claims: verify before acting`;
	}
	if (verdictClass === "UNVERIFIED-AUDIT-FAILED") {
		const parts: string[] = [];
		if (sections["STUB"]) parts.push(sections["STUB"]);
		if (sections["FILES"]) parts.push(`files: ${sections["FILES"]}`);
		if (sections["REASON"]) parts.push(`audit failed (${sections["REASON"]})`);
		const tail = parts.length > 0 ? `: ${parts.join(", ")}` : "";
		return `${retrievalId} UNVERIFIED-AUDIT-FAILED${tail} — claims UNVERIFIED: verify before acting`;
	}
	if (verdictClass === "PRE-CHECKED") {
		// 2026-11-27 (pre-checks-only close, auditDepth=none): the deterministic
		// settlement line — the stub rides (content survival, parity with the
		// weak lines); no model audit ran, so no audit sections exist (the
		// pre-check block renders in the settlement BLOCK, not the line).
		const stub = sections["STUB"] ?? "";
		const head = stub !== "" ? `PRE-CHECKED: ${stub}` : "PRE-CHECKED";
		return `${retrievalId} ${head} — pre-checks only (no model audit); unmarked claims: verify before acting`;
	}
	const parts: string[] = [];
	if (verdictClass === "CORRECTIONS" && sections["CORRECTIONS"]) parts.push(sections["CORRECTIONS"]);
	if (sections["FACTS"]) parts.push(sections["FACTS"]);
	if (sections["DECISIONS"]) parts.push(sections["DECISIONS"]);
	if (sections["DISPROVED"]) parts.push(`disproved: ${sections["DISPROVED"]}`);
	if (sections["EXPLORED-DISCARDED"]) parts.push(`explored and discarded: ${sections["EXPLORED-DISCARDED"]}`);
	if (sections["EVIDENCE"]) parts.push(`evidence: ${sections["EVIDENCE"]}`);
	const tail = parts.length > 0 ? `: ${parts.join(", ")}` : "";
	return `${retrievalId} ${verdictClass}${tail}`;
}

/**
 * D11 (2026-10-02, DECIDED by Paul — goal persistence): the goal tools.
 * Soft expectation (Paul: "soft is what we want") — the model decides when a
 * goal update is appropriate; the deterministic takeover fallback is the
 * safety net. Wording = pins (house rule): these strings ship with their
 * test pins; reword = pin rewrite.
 */
export const ADJUST_GOAL_TOOL = {
	name: "adjust_goal",
	label: "adjust_goal",
	description:
		"Set or update the stored goal — the current objective, its scope, and the standing constraints " +
		"(acceptance criteria, permissions, any ask-me rules, and the open questions already agreed). " +
		"Call it as soon as the goal is clear: at the first user input, and after every change — steering " +
		"and answer rounds included — so the stored version always reflects the current agreement. " +
		"Each call REPLACES the previous version (latest wins; earlier versions stay in the session ledger — " +
		"read_goal lists them). The stored goal rides every compaction: it appears at the head of the " +
		"post-compaction summary, before the session content. To settle the goal as an audited fact, close it " +
		"with close_unit as a unit — the goal block itself is not audited.",
	parametersDescription:
		"goal: the FULL current goal (objective, scope, constraints, agreed open questions) — " +
		"a replacement, not a patch.",
	promptSnippet: "adjust_goal stores the current goal verbatim (replaces earlier versions; rides every compaction)",
	promptGuidelines: [
		"Call adjust_goal as soon as the goal is clear — the first user input and after every change (steering, answer rounds) — before closing units against it.",
		"Pass the whole current goal in one call: it replaces the stored version, it does not patch it.",
		"Before overwriting a stored goal, re-read it with read_goal so nothing important is lost.",
	],
} as const;

export const READ_GOAL_TOOL = {
	name: "read_goal",
	label: "read_goal",
	description:
		"Read the stored goal verbatim: the current (latest) version, when it was stored and how " +
		"(adjust_goal, or the takeover fallback — which means adjust_goal was never called), plus the " +
		"earlier versions still kept in the session ledger (version number + time + how). With an " +
		"optional id (the version number — 1 = oldest on this branch, the latest = current; the " +
		"adjust_goal ack and the version list name them) it returns THAT version verbatim, e.g. to " +
		"double-check the current goal against a previous one. Use it before overwriting the goal " +
		"(adjust_goal replaces, it does not append) so you can modify accordingly without dropping " +
		"important wording, and after a compaction to re-confirm what the goal is.",
	promptSnippet: "read_goal returns the stored goal verbatim (latest version + version list; pass { id: N } to read an earlier version N verbatim)",
	promptGuidelines: [
		"Read the goal before changing it; read it after any compaction to re-confirm it.",
		"To compare the goal against a previous version: read_goal with { id: N } (N = the #number from the version list or the adjust_goal ack).",
	],
} as const;

/** `adjust_goal` result one-liner (what the working model reads back). Wording = pins. */
export function adjustGoalResultText(version: number): string {
	return (
		`Goal stored (version ${version}; latest wins — earlier versions stay in the ledger, listable via read_goal). ` +
		`The goal rides every compaction as the first block of the post-compaction summary. ` +
		`If it should settle as an audited fact, close it with close_unit as a unit.`
	);
}

/**
 * v5 RETIRE (2026-10-06, Paul): the retirement/upgrade tools.
 * RETIRE_UNITS_TOOL: bookkeeping-only (the curated content rides the NEW
 * unit's own close_unit stub — a normal close, audited like any close);
 * UNRETIRE_TOOL: the soft-reversal (retirement never deletes — the session
 * ledger + the banked sidecars are immutable; only the post-compaction
 * render changes). Wording = pins.
 */
export const RETIRE_UNITS_TOOL = {
	name: "retire_units",
	label: "retire_units",
	description:
		"Retire old settled units so they stop re-appearing at every fold — SOFT: nothing is deleted " +
		"(every retired unit stays retrievable via sam_retrieve <id>, listable via /sam, and restorable " +
		"via unretire); only the post-compaction summary render changes. TWO ways, one call, mixed routing: " +
		"(1) UPGRADE — superseded:[unit ids] + supersededBy:<the NEW unit id>: you FIRST write a normal " +
		"close_unit whose STUB deliberately carries over only what still matters from those units " +
		"(e.g. 2 files and a fact from u1, one open question from u2, most of u4 — that new unit is " +
		"audited like any close and gains a 'supersedes: …' line), THEN call retire_units with the old ids + " +
		"that unit's id; (2) DROP — dropped:[unit ids]: complete retirement (no content carried anywhere). " +
		"Leave units you still need ALONE (name them in NEITHER list). Use it when a retire offer fired " +
		"(after the first close following a fold, the settlement stack is large), or whenever you judge old " +
		"units stale — working on settled facts is ground truth; do not re-derive old work.",
	promptSnippet:
		"retire_units retires old settled units SOFT (retrievable + restorable): UPGRADE them into a new curated close_unit (superseded + supersededBy) or DROP them outright (dropped); unsuperseded unit ids stay untouched",
	promptGuidelines: [
		"The new unit's close_unit stub carries the selected content; retire_units only links/drops.",
		"Start the carrier's close_unit stub with the first line RETIRE-CARRY uA, uB, uC (the units you carry) — a marked carrier close is audited LIGHT (carry-over is a copy, not new work).",
		"supersededBy is required when superseded is non-empty; a bad id refuses the WHOLE call (atomic — nothing is committed).",
	],
} as const;

export const UNRETIRE_TOOL = {
	name: "unretire",
	label: "unretire",
	description:
		"Restore previously retired unit(s) to the post-compaction summary (the reversal of retire_units). " +
		"Retirement was soft — the summaries were never deleted (sam_retrieve served them all along), so " +
		"unretire only removes the retirement mark (latest-wins per unit); from the next fold the unit(s) " +
		"render in full again.",
	promptSnippet: "unretire restores retired units to the summary (soft reversal — nothing was ever deleted)",
	promptGuidelines: ["Use it when a retirement was a mistake or the unit becomes relevant again."],
} as const;

/** `retire_units` ack (what the model reads back). Wording = pins. */
export function retireAckText(superseded: readonly number[], supersededBy: number | undefined, dropped: readonly number[]): string {
	const parts: string[] = [];
	if (superseded.length > 0) parts.push(`superseded by u${supersededBy}: ${superseded.map((u) => `u${u}`).join(", ")}`);
	if (dropped.length > 0) parts.push(`dropped: ${dropped.map((u) => `u${u}`).join(", ")}`);
	return (
		`Retired — ${parts.join(" · ")} — effective from the next summary (older folded summaries already written are history); ` +
		`every retired unit stays retrievable (sam_retrieve <id>) and restorable (unretire).`
	);
}

/** `retire_units` refusal (atomic — nothing was committed). Wording = pins. */
export function retireRefuseText(why: string): string {
	return `Retire REFUSED: ${why} — nothing changed (no retirement was committed).`;
}

/** `unretire` ack. Wording = pins. */
export function unretireAckText(units: readonly number[]): string {
	return `Unretired: ${units.map((u) => `u${u}`).join(", ")} — back in the summary from the next fold (retirement was soft — nothing was deleted).`;
}

/* ── context-pressure safenet (decision point 1, Paul 2026-10-16) ────────
 *
 * Part a: the pressure nudge — the post-fold emergency order. Q4 ruling:
 * it CONSUMES the soft retire offer for that span ("an emergency order,
 * not a suggestion" — the model is told what already happened, not asked).
 * Part b: the AUTO-RETIRE block — the system's backstop retirement rendered
 * into the takeover summary (the oldest settled units are GONE from the
 * settlement stack; this block is their only trace in the summary, with a
 * retrieval pointer per unit). Wording = pins (house rule): these strings
 * ship with their test pins; reword = pin rewrite.
 */

/** The pressure nudge (D7 channel, sent after the fold ack). The model
 *  learned from the ack that a fold just happened — this is the order. */
export function pressureNudgeText(postFoldTokens: number, lineTokens: number, headroom: number): string {
	return (
		`[sam-pressure] ACT NOW — the fold just happened and the summary it left sits at ~${postFoldTokens} tokens: ` +
		`within ${headroom} of pi's own auto-fold line (~${lineTokens} tokens), where pi would fold again natively, without asking. ` +
		`Retire stale units in THIS turn: retire_units (or unretire to correct a prior retirement) — ` +
		`UPGRADE what still matters into a NEW close_unit (stub first line "RETIRE-CARRY uA, uB") or DROP the rest. ` +
		`This order consumed the soft retire offer for this span — if you do not act, the next fold retires the oldest settled units itself (soft — retrievable, restorable). ` +
		`If nothing is stale, close the next checkable unit normally and say nothing.`
	);
}

/** The AUTO-RETIRE block (takeover summary, after the settlement stack, before
 *  ORPHANED). `rec` is the active auto-retire entry. Compact by design — one
 *  line per unit, no section bodies (the originals stay retrievable). */
export function autoRetireBlock(rec: {
	retrievalId: string;
	unitId: number;
	units: readonly number[];
	items: readonly { unitId: number; retrievalId: string; verdictClass: string }[];
	absorbed?: { retrievalId: string; unitId: number; units: readonly number[] };
	reason?: string;
}): string {
	const head = `${AUTO_RETIRE_HEADING_PREFIX}${rec.units.map((u) => `u${u}`).join(", ")} · ${rec.retrievalId}`;
	const lines: string[] = [head];
	const items: string[] = rec.items.map((it) => `- u${it.unitId} (${it.verdictClass}) · original: sam_retrieve ${it.retrievalId}`);
	if (items.length > 0) lines.push(items.join("\n"));
	if (rec.absorbed !== undefined) {
		const a = rec.absorbed;
		lines.push(`- absorbed: #${a.retrievalId} (u${a.unitId}; ${a.units.map((u) => `u${u}`).join(", ")} — earlier auto-retire, chain via sam_retrieve ${a.retrievalId})`);
	}
	if (rec.reason !== undefined && rec.reason !== "") lines.push(`- reason: ${rec.reason}`);
	return lines.join("\n\n");
}

/** The AUTO-RETIRE block's heading prefix (render + the carried-summary strip).
 *  Kept in protocol.ts next to the render; branchaudit re-exports it for the
 *  takeover assembly. */
export const AUTO_RETIRE_HEADING_PREFIX = "## AUTO-RETIRE — ";

/** `read_goal` with no goal stored yet (guides the model to set one). Wording = pins. */
export const READ_GOAL_NO_GOAL_TEXT =
	"No goal stored yet. If the goal is clear, set it now with adjust_goal — " +
	"it will then ride every compaction and be retrievable at any point with read_goal.";

/** Goal tools on a side-branch audit (the rogue-auditor guard, goal family). Wording = pins. */
export function goalToolAuditForkText(tool: "adjust_goal" | "read_goal" | "retire_units" | "unretire"): string {
	return `This session is a SAM side-branch audit in progress: ${tool} is not available here. Complete the audit reply as instructed.`;
}

/** Description of the `sam_retrieve` tool (what the working model reads). */
export const SAM_RETRIEVE_TOOL = {
	name: "sam_retrieve",
	label: "sam_retrieve",
	description:
		"Retrieve the original content behind a SAM record, by retrieval id (the <hash> on a " +
		"settlement line, e.g. from a compaction summary) or by unit number as 'unit 3'. " +
		"By default returns the audit (instruction + full verdict reply with reasoning) from its " +
		"banked side-branch file, or the raw entries for a compacted span. The unit's RAW span — " +
		"the exact entries the close audited — is also retrievable on the SAME id: span=index " +
		"(a per-entry map), entry=<k> (verbatim, chunked via from=<offset>), anchor (search over " +
		"the full raw entry text). Read-only: it never modifies the session.",
	parametersDescription:
		"id: the retrieval hash (12-hex) or 'unit 3'; section: optional section (FACTS, " +
		"DECISIONS, DISPROVED, EXPLORED-DISCARDED, EVIDENCE) or AUDIT for the full reply (audit " +
		"text only); span: 'index' for the per-entry raw-span map; entry: a 0-based entry number " +
		"(verbatim fetch, up to 6,000 chars — continue with from=<offset>); anchor: an exact " +
		"substring searched over the FULL raw span text first, then the banked audit text.",
	promptSnippet: "sam_retrieve recovers the original content behind a SAM settlement hash (audit reply, compacted span, the raw span: index / entry / anchor)",
	promptGuidelines: [
		"Use sam_retrieve when a settlement line, compaction summary, or ledger record references a retrieval id and you need the original content.",
		"For the unit's RAW span (the entries it audited, verbatim): sam_retrieve <id> span=index to map it, entry=<k> to fetch one entry (chunked), anchor \"exact phrase\" to search the full text.",
	],
} as const;

/**
 * close_unit tool description (v4-plan §5 S6 — the house rule: protocol
 * strings ship with their pinned tests + the design note). The only close_unit
 * surface since 2026-10-16 (the SAM_AUDIT_DELIVERY dial is REMOVED — the
 * byte-stable v3 2-tool surface is gone with it).
 *
 * S6 iteration (banked from the 2026-10-01 reference run);
 * the "self-contained chunk" phrasing of the first v4 draft is superseded by
 * the sharper "checkable deliverable" definition.
 *
 * S7 iteration (wording of record 2026-10-01 eve — Paul's draft, implemented
 * as drafted; provenance = the TWO live close-dial runs (settled reference
 * run + `sam-small-units`, both without self-partitioning the
 * collect/patch phase — the S6 anti-batch clause had no live supporter) +
 * the D7 nudge design (dev-repo `329a96f`)):
 * a unit is (a) one checkable deliverable OR (b) a substantial finding or
 * question after multiple tool calls + reasoning turns (a discovery, a user
 * decision, a claim, a new finding needing verification — this is what makes
 * a collection phase closable by definition, the measured gap of both runs);
 * findings derived but not yet verified are marked "intermediate and open"
 * (the assumed-interface-mismatch example is Paul's live case);
 * the survival promise is stated ("key facts and datapoints of closed units
 * will survive a compaction"); the explicit "do not batch" line is out of
 * the description (kept in guideline 1); three mechanical fixes disclosed on
 * the first landing ("stores"→"store", "to"→"two" interfaces, one dangling
 * colon → period — any revertible).
 *
 * S7.1 (same day — agent grammar/semantic pass under Paul's explicit
 * mandate: fix minor grammar/semantic slips, the DIRECTION (the new category
 * for derived, open questions/assumptions/leads) is invariant; ALL CHANGES
 * DISCLOSED, VETOABLE): the two example lists attach to THEIR category
 * (either/or skeleton kept; the dangling list becomes appositives);
 * "Your stated" off the survival promise (it is the SYSTEM's promise to the
 * model); the new epistemic status is NAMED (assumptions, leads, suspected
 * conflicts) and its stub contract sharpened: "mark them as intermediate and
 * open, never as settled — and name the claim, the basis you observed, and
 * what would verify it"; the audit instruction now audits marked claims for
 * the MARKING, not the assumption's truth (auditInstruction below); guideline
 * 2 gains the escape clause for marked assumptions; the example names what
 * exactly seems to contradict (the checkable core of a lead); the nudge's
 * `context` text aligns to category (b) (nudge.ts).
 */
export const CLOSE_UNIT_TOOL_V4 = {
	name: "close_unit",
	label: "close_unit",
	description:
		"Close a completed work unit and store its intermediate summary. " +
		"Key facts and datapoints of closed units will survive a compaction. " +
		"Keep the stored goal current (D11): when the goal is (re)clear — the first user input, or a change " +
		"such as steering or an answer round — call adjust_goal with the current goal BEFORE closing units " +
		"that depend on it; the goal rides every compaction as the first summary block. " +
		"A unit is either one checkable deliverable — a task, or one checkable piece of it " +
		"(a verified-and-reconciled doc pair, a resolved conflict, an updated section, a function, " +
		"a bug fix) — or a substantial finding or question after multiple tool calls and reasoning " +
		"turns: a discovery, a user decision, a claim, a new finding that needs further verification. " +
		"Close it as it completes: closing is a checkpoint, not the end — open questions may stay " +
		"open; record them in the stub as open, never as resolved. " +
		"A settled close is also a natural fold point: everything up to the close is summarized in the " +
		"settlement lines, so folding right after a close is cheap even at LOW context consumption — a " +
		"folded session runs faster and has more available context, and filling the window to the brim is " +
		"not the wisest choice when proper summaries of the older context already exist. " +
		"Pass the stub: 1-4 sentences capturing what was done AND what was checked, with the key " +
		"facts and file/line references that must survive; cite what you observed (tool outputs, " +
		"file contents), not what the task claimed — the reconciliation reasoning (what you verified, " +
		"what you left open) is precisely what the audit verifies. " +
		"For findings you derived, but could not yet verify (assumptions, leads, suspected conflicts), " +
		"mark them as intermediate and open, never as settled — and name the claim, the basis you " +
		"observed, and what would verify it. " +
		"Example: an assumed mismatch between two interfaces in code — name the files or sources " +
		"involved and what exactly seems to contradict. " +
		"Closing a unit starts the next one — several closes per turn are normal; each close " +
		"audits its own span (from the turn's opener for the first close, from the previous close " +
		"for the next). Closing runs its verification audit on a side session: the session waits " +
		"while it runs (like any slow tool), the audit exchange never appears in this " +
		"conversation, and the close is effective either way \u2014 the one-line result tells you which. " +
		"The routine close is audited MEDIUM: a cheap contradiction check plus confirmation of " +
		"cheaply checkable claims \u2014 with no contradiction observed the result is PLAUSIBLE (the " +
		"cheaply checkable claims stand verified, the rest stand plausibility-level, marked). " +
		"Audit outcomes besides VERIFIED / CORRECTIONS: near pi's compaction line the audit runs " +
		"LIGHT (one turn, no tools) and the result is NOT-YET-VERIFIED \u2014 the stub and its evidence " +
		"settle as-is and every claim not marked open is marked \u2018verify before acting\u2019; if the audit " +
		"fails entirely the close settles as UNVERIFIED (audit-failed) \u2014 the summary survives with its " +
		"claims marked \u2018verify before acting\u2019. The depth parameter is a RARE per-close override, not " +
		"the default way: normally omit it (the configured level applies \u2014 auto: the calm-zone setting, " +
		"medium by default, below the band and light at/above it; /sam depth and SAM_AUDIT_DEPTH override " +
		"the auto). Pass depth only for the rare occasions where the configured audit would be a waste of " +
		"budget (e.g. a simple committed-and-reported close), or to re-audit a failed close at a cheaper " +
		"rung \u2014 a same-stub re-close with depth: 'light' settles it cheaply, 'full' verifies it thoroughly, " +
		"and /sam reaudit does the same from the command side.",
	parametersDescription:
		"The stub for the closed unit: what was done and what was checked, with the observed facts that must survive. " +
		"Optional, RARE: depth \u2014 'light', 'medium', or 'full' \u2014 a FULL per-close override of the configured " +
		"audit level (it overrides even a /sam depth session setting, for this one close). The default way is " +
		"to omit it: the configured level applies (auto: light at/above the watch line, the calm-zone setting \u2014 " +
		"medium by default \u2014 below). Use it only for the rare occasions where the configured audit would be a " +
		"waste of budget (e.g. a simple committed-and-reported close), or to re-audit a failed close at a cheaper rung.",
	promptSnippet:
		"close_unit closes a completed work unit with its stub (the audit runs synchronously on a side session; the unit stays in view until compaction)",
	promptGuidelines: [
		"Call close_unit when a unit's deliverable is done and checked — as it completes, before the context grows long; do not batch several deliverables into one close.",
		"A settled close is a clean fold point: folding right after a close is cheap even at low context consumption (the settlement lines summarize the older context — a folded session runs faster and has more available context; filling the window to the brim is not the wisest choice).",
		"Keep the goal stored as current as the work: adjust_goal as soon as the goal is clear and after every change (steering, answer rounds), before closing units that depend on it.",
		"The stub must cite observed results (file:line, counts, errors) and the checks that established them, not the task's claims — except for claims marked intermediate and open: name the claim, the basis you observed, and what would verify it.",
		"A close is a checkpoint, not the end: open questions stay open — state them as open in the stub.",
		"Do not call close_unit while the unit's work is still in progress or over work you have not done yet.",
		"If the result says the audit is UNVERIFIED (audit-failed) or NOT-YET-VERIFIED — or PLAUSIBLE and you want a thorough verdict — call close_unit again with the same stub and depth: 'full' (to settle a failed close cheaply, depth: 'light').",
	],
} as const;

export const CLOSE_UNIT_ALREADY_CLOSED_TEXT =
	"No new work since the last close_unit: the current unit is already closed. " +
	"If this is a new task, ask the user for it — do not re-close.";

/**
 * v0.0.25 (2026-10-25, summary child): the FORK-MODE close_unit tool block.
 * summaryMode=fork (opt-in since v0.0.27 — the default is main): the main
 * model closes WITHOUT a stub — the
 * summary child on a fork summarizes the closed span from context (no
 * reads) and commits it via update_unit; the parent extracts the toolCall
 * args from the fork file and commits the close record from that stub
 * (stubSource: "child"), then the routine audit runs on a second fork.
 * Shared sentences are byte-identical to CLOSE_UNIT_TOOL_V4 (cold-KV:
 * main-mode users keep the V4 block untouched — the dial selects at tool
 * registration, call-time).
 */
export const CLOSE_UNIT_TOOL_FORK = {
	name: "close_unit",
	label: "close_unit",
	description:
		"Close a completed work unit; its summary is written by a summary child on a fork. " +
		"Key facts and datapoints of closed units will survive a compaction. " +
		"Keep the stored goal current (D11): when the goal is (re)clear — the first user input, or a change " +
		"such as steering or an answer round — call adjust_goal with the current goal BEFORE closing units " +
		"that depend on it; the goal rides every compaction as the first summary block. " +
		"A unit is either one checkable deliverable — a task, or one checkable piece of it " +
		"(a verified-and-reconciled doc pair, a resolved conflict, an updated section, a function, " +
		"a bug fix) — or a substantial finding or question after multiple tool calls and reasoning " +
		"turns: a discovery, a user decision, a claim, a new finding that needs further verification. " +
		"Close it as it completes: closing is a checkpoint, not the end — open questions may stay " +
		"open; record them in the stub as open, never as resolved. " +
		"A settled close is also a natural fold point: everything up to the close is summarized in the " +
		"settlement lines, so folding right after a close is cheap even at LOW context consumption — a " +
		"folded session runs faster and has more available context, and filling the window to the brim is " +
		"not the wisest choice when proper summaries of the older context already exist. " +
		"Call close_unit WITHOUT a stub — a summary child on a fork summarizes the closed span from the " +
		"session context (no reads) and commits it via update_unit; the close is then committed from that " +
		"stub, and the routine verification audit runs on a second fork. " +
		"Passing a stub is refused: it would bypass the summary child (set summaryMode=main to close " +
		"with your own stub). " +
		"If the stub child fails (spawn, timeout, no-reply, truncated, or unparseable) the close is " +
		"REFUSED — nothing is recorded; retry by calling close_unit again (a fresh close). " +
		"Example stub shape: 1-4 sentences capturing what was done AND what was checked, with the key " +
		"facts and file/line references that must survive; cite what you observed (tool outputs, " +
		"file contents), not what the task claimed — the reconciliation reasoning (what you verified, " +
		"what you left open) is precisely what the audit verifies. " +
		"For findings you derived, but could not yet verify (assumptions, leads, suspected conflicts), " +
		"mark them as intermediate and open, never as settled — and name the claim, the basis you " +
		"observed, and what would verify it. " +
		"Example: an assumed mismatch between two interfaces in code — name the files or sources " +
		"involved and what exactly seems to contradict. " +
		"Closing a unit starts the next one — several closes per turn are normal; each close " +
		"audits its own span (from the turn's opener for the first close, from the previous close " +
		"for the next). Closing runs both children on side sessions: the session waits " +
		"while they run (like any slow tool), the exchanges never appear in this " +
		"conversation, and the close is effective either way \u2014 the one-line result tells you which. " +
		"The routine close is audited MEDIUM: a cheap contradiction check plus confirmation of " +
		"cheaply checkable claims \u2014 with no contradiction observed the result is PLAUSIBLE (the " +
		"cheaply checkable claims stand verified, the rest stand plausibility-level, marked). " +
		"Audit outcomes besides VERIFIED / CORRECTIONS: near pi's compaction line the audit runs " +
		"LIGHT (one turn, no tools) and the result is NOT-YET-VERIFIED \u2014 the stub and its evidence " +
		"settle as-is and every claim not marked open is marked \u2018verify before acting\u2019; if the audit " +
		"fails entirely the close settles as UNVERIFIED (audit-failed) \u2014 the summary survives with its " +
		"claims marked \u2018verify before acting\u2019. The depth parameter is a RARE per-close override, not " +
		"the default way: normally omit it (the configured level applies \u2014 auto: the calm-zone setting, " +
		"medium by default, below the band and light at/above it; /sam depth and SAM_AUDIT_DEPTH override " +
		"the auto). Pass depth only for the rare occasions where the configured audit would be a waste of " +
		"budget (e.g. a simple committed-and-reported close), or to re-audit a failed close at a cheaper " +
		"rung \u2014 a same-unit re-close with depth: 'light' settles it cheaply (the stub child " +
		"re-summarizes the same unit), 'full' verifies it thoroughly, " +
		"and /sam reaudit does the same from the command side.",
	parametersDescription:
		"Pass no arguments at all \u2014 do not pass a stub (in summaryMode=fork the stub is written by the summary child; a stub passed here is refused). " +
		"Optional, RARE: depth \u2014 'light', 'medium', or 'full' \u2014 a FULL per-close override of the configured " +
		"audit level (it overrides even a /sam depth session setting, for this one close). The default way is " +
		"to omit it: the configured level applies (auto: light at/above the watch line, the calm-zone setting \u2014 " +
		"medium by default \u2014 below). Use it only for the rare occasions where the configured audit would be a " +
		"waste of budget (e.g. a simple committed-and-reported close), or to re-audit a failed close at a cheaper rung.",
	promptSnippet:
		"close_unit closes a completed work unit without a stub (the summary child on a fork writes the stub; the audit runs synchronously on a side session; the unit stays in view until compaction)",
	promptGuidelines: [
		"Call close_unit when a unit's deliverable is done and checked \u2014 as it completes, before the context grows long; do not batch several deliverables into one close.",
		"A settled close is a clean fold point: folding right after a close is cheap even at low context consumption (the settlement lines summarize the older context \u2014 a folded session runs faster and has more available context; filling the window to the brim is not the wisest choice).",
		"Keep the goal stored as current as the work: adjust_goal as soon as the goal is clear and after every change (steering, answer rounds), before closing units that depend on it.",
		"Call close_unit with no stub argument \u2014 the summary child on a fork summarizes the closed span from context (no reads) and commits the stub via update_unit.",
		"A close is a checkpoint, not the end: open questions stay open \u2014 the summary child records them as open in the stub.",
		"Do not call close_unit while the unit's work is still in progress or over work you have not done yet.",
		"If the result says the close was REFUSED (the stub child failed) \u2014 nothing was recorded; call close_unit again. If the audit is UNVERIFIED (audit-failed) or NOT-YET-VERIFIED \u2014 or PLAUSIBLE and you want a thorough verdict \u2014 call close_unit again (the stub child re-summarizes the same unit) with depth: 'full' (to settle a failed close cheaply, depth: 'light').",
	],
} as const;

/**
 * v0.0.25 (2026-10-25, summary child): update_unit — the stub-commit tool.
 * In the summary child (a fork of the working session) this is the commit
 * path: one update_unit call stores the stub the child was asked to write.
 * In the MAIN session it is a bookkeeping-only correction (latest-wins
 * kind:"stub" entry; NO automatic re-audit — close_unit with the updated
 * stub, or /sam reaudit <n>, is the explicit lever). In the AUDIT child it
 * is refused (the auditor must not edit what it audits). unitId is
 * OPTIONAL: omitted ⇒ the pending close's unit — valid ONLY in the stub
 * child (the main session refuses an omitted id: there is no current
 * unclosed unit to correct — pass the unit id explicitly); explicit ⇒
 * that closed unit (a closed unit can be updated more than once).
 */
export const UPDATE_UNIT_TOOL = {
	name: "update_unit",
	label: "update_unit",
	description:
		"Update a closed unit's stored stub (latest-wins). " +
		"In the main session this is a bookkeeping-only correction of a CLOSED unit (pass the unit id — no unit may be omitted there): the committed settlement stands \u2014 re-audit explicitly (close_unit with the updated stub, or /sam reaudit <n>); no audit runs automatically. " +
		"In the summary child (a fork of the working session, summaryMode=fork) this is the commit path: call it exactly once with the stub you were asked to write (no unitId). " +
		"The audit child must not call it \u2014 the auditor does not edit what it audits.",
	parametersDescription:
		"stub \u2014 the new stub for the unit (required): what was done and what was checked, with the observed facts that must survive. " +
		"unitId \u2014 the unit to update (optional): omitted \u2014 in the summary child, the pending close's unit (the next free id); in the main session an omitted id is refused (pass the unit id explicitly). An explicit id \u2014 that closed unit (a closed unit can be updated more than once)",
	promptSnippet:
		"update_unit updates a stored unit stub (latest-wins; bookkeeping-only in the main session \u2014 no automatic re-audit; the commit path of the summary child)",
	promptGuidelines: [
		"In the main session: use update_unit only to correct a stored stub after the fact \u2014 the settlement stands until you re-audit explicitly (close_unit with the updated stub, or /sam reaudit <n>).",
		"In the summary child: call update_unit exactly once with the stub (no unitId), then stop.",
	],
} as const;

/** v4: the no-work-since-previous-close refusal (v4-plan §4). */
export const CLOSE_UNIT_NO_NEW_WORK_TEXT =
	"No new work since the previous close_unit, so there is nothing to close for this unit. " +
	"The previous close is effective; do the remaining work first, then call close_unit for this unit.";

/** v4 (`close` dial): the audit-fork identity refusal — this session is
 *  itself a side-branch audit; close_unit is not part of the auditor's job. */
export const CLOSE_UNIT_AUDIT_FORK_TEXT =
	"This session is a SAM side-branch audit in progress: close_unit is not available here. " +
	"Complete the audit reply as instructed.";

/** v0.0.25: the SUMMARY-CHILD identity refusal — this session is the stub
 *  child (a fork of the working session); close_unit is not the stub child's
 *  job (it would spawn a child's child). */
export const CLOSE_UNIT_STUB_CHILD_TEXT =
	"This session is a SAM summary child in progress: close_unit is not available here. " +
	"Write the summary and call update_unit (no unitId) as instructed.";

/** v0.0.25: the generic child-session refusal — names the session kind the
 *  model is in (the F7 guard generalized from [sam-audit] to [sam-stub]
 *  children: every child-exclusive tool returns self-explaining text
 *  stating which session the model is in). */
export function childSessionRefusalText(tool: string, kind: "audit" | "stub"): string {
	return kind === "audit"
		? `This session is a SAM side-branch audit in progress: ${tool} is not available here. Complete the audit reply as instructed.`
		: `This session is a SAM summary child in progress: ${tool} is not available here. Write the summary and call update_unit (no unitId) as instructed.`;
}

/** v0.0.25: fold_now in the summary child — refused (a fold here could drop
 *  the [sam-stub] instruction the parent's extraction keys off, and the
 *  child's one turn never needs compaction). */
export const FOLD_NOW_STUB_CHILD_TEXT =
	"This session is a SAM summary child in progress: fold_now is not available here. " +
	"Write the summary and call update_unit (no unitId) as instructed.";

/** close_unit refusal for an empty stub over demonstrable work (P3 anti-self-sealing gate). */
export function emptyStubRefusalText(detail: string): string {
	return (
		`close_unit refused — ${detail}. ` +
		`Call close_unit again with a real stub (1-4 sentences citing observed results).`
	);
}

import type { SamMode } from "./state.ts";

/** Modes implementable in P2 (assisted/auto are P3). */
export const P2_MODES: readonly SamMode[] = ["display", "manual"];

/** Modes implementable in P3 (assisted sweep + auto escape hatch delivered). */
export const P3_MODES: readonly SamMode[] = ["display", "manual", "assisted", "auto"];
