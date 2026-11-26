/**
 * Unit tests: protocol text — the model-facing contract.
 * Run: node --test test/
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
	AUDIT_INSTRUCTION_PREFIX,
	AUDIT_ROLE_PREAMBLE,
	P2_MODES,
	SAM_MARKER_PREFIX,
	UNDO_ACK_PREFIX,
	auditInstruction,
	branchAuditInstruction,
	foldStubText,
	isSamInjected,
	lightAuditInstruction,
	mediumAuditInstruction,
	undoAck,
} from "../src/protocol.ts";

test("audit instruction: prefix, unit id, ground-truth mandate, S7 marked-claims audit, reply discipline", () => {
	const text = auditInstruction(3);
	assert.ok(text.startsWith(AUDIT_INSTRUCTION_PREFIX), "starts with the marker prefix");
	assert.match(text, /^\[sam-audit\] Unit 3\b/, "names the unit (the rebuild finder depends on this shape)");
	assert.match(text, /VERIFIED/, "demands the VERIFIED verdict word");
	assert.match(text, /CORRECTIONS:/, "demands the CORRECTIONS format");
	assert.match(text, /ground truth/i, "carries the ground-truth mandate (P1 fix)");
	// S7 (2026-10-01): the third epistemic status — claims the close description
	// tells the model to mark "intermediate and open" (assumptions, leads,
	// suspected conflicts) must NOT be CORRECTION targets for their
	// unverifiedness: the auditor checks the MARKING, or the model learns not
	// to mark (the training failure the clause exists to prevent).
	assert.match(text, /marks as intermediate and open/, "S7: marked claims are part of the audit contract");
	assert.match(text, /is not itself a correction/, "S7: marked assumptions/leads are not CORRECTION targets");
	assert.match(text, /audit it for the marking/, "S7: the audit checks the marking (open, named basis, verify pointer)");
	assert.match(text, /not for whether the assumption holds/, "S7: nor the assumption's truth");
	assert.match(text, /nothing else/, "demands the exact-reply discipline");
	// 2026-10-06 (Paul, audit-ergonomics): economy + the evidence hierarchy + the
	// per-fact unverified escape (long audits were the slow tail; the child must
	// not earn its cost by re-running what the unit already ran).
	assert.match(text, /evidence of record/i, "economy: the span's recorded outputs are the evidence");
	assert.match(text, /do not re-derive it/, "recorded evidence is trusted, not re-derived");
	assert.match(text, /Long-running or expensive commands are discouraged/, "long/expensive commands discouraged");
	assert.match(text, /low-latency timeout/, "a command that must run stays short-lived");
	assert.match(text, /never re-run a test suite, a build/, "costly work is not re-run");
	assert.match(text, /stays as claimed, marked unverified/, "the per-fact unverified escape exists");
});

test("2026-11-25 (WISHLIST: role clarity): every audit instruction carries the AUDITOR ROLE preamble — fork identity, history-as-evidence, the single task, stop after the verdict (the unit-33 / unit-101 narrative-reply failure modes)", () => {
	const cases: Array<[string, string]> = [
		["full", auditInstruction(3)],
		["branch", branchAuditInstruction(3, { stub: "s" })],
		["medium", mediumAuditInstruction(3, { stub: "s" })],
		["light", lightAuditInstruction(3, { stub: "s" })],
	];
	for (const [name, text] of cases) {
		assert.ok(text.startsWith(`${AUDIT_INSTRUCTION_PREFIX} Unit 3 was just closed.`), `${name}: the prefix + unit id stays first (the rebuild finder contract)`);
		assert.ok(text.includes(AUDIT_ROLE_PREAMBLE), `${name}: the preamble is present`);
		assert.match(text, /You are the AUDIT CHILD/, `${name}: the role is stated`);
		assert.match(text, /side-branch session forked from the working session/, `${name}: the fork nature is stated`);
		assert.match(text, /NOT the working session/, `${name}: the negative identity is stated (unit 33: the child doubted it was a fork)`);
		assert.match(text, /evidence about the unit, not your task/, `${name}: the history above is reframed as evidence`);
		assert.match(text, /Do no other work/, `${name}: other work is forbidden`);
		assert.match(text, /no reports to the user/, `${name}: no report-writing (unit 101: the child wrote a report to the user instead of a verdict)`);
		assert.match(text, /then stop\./, `${name}: the audit ends with the verdict`);
	}
});

test("P4 R2: the audit instruction is SELF-CONTAINED — stub verbatim + recorded facts + session-file pointer", () => {
	const stub = "Wrote config.ts (3 lines) and verified the build.";
	const text = auditInstruction(7, {
		stub,
		evidence: { files: ["config.ts[write]"], errors: 2, retries: 1, nonTrivial: true },
	});
	// shape compatibility (rebuild finder / isSamInjected / walk guards)
	assert.match(text, /^\[sam-audit\] Unit 7\b/, "still prefix + unit id first");
	// the claim is carried inline — no lookup into the (possibly compacted) conversation
	assert.ok(text.includes(`STUB (verbatim):\n${stub}`), "the stub is inline, exactly as closed");
	// the objective close-time floor is carried (system-extracted, not claimed)
	assert.match(text, /RECORDED AT CLOSE/, "the recorded-facts line is present");
	assert.match(text, /files: config\.ts\[write\]/, "files touched are named");
	assert.match(text, /errors: 2/, "error count carried");
	assert.match(text, /retries: 1/, "retry count carried");
	assert.match(text, /non-trivial work: yes/, "non-triviality carried");
	// honest ground-truth order: entries (when in view) override the stub
	assert.match(text, /entries are ground truth/, "ground-truth mandate intact");
	// the compacted case has a reachable referent (F1: the file keeps every original byte)
	assert.match(text, /session's file/, "points at the session file when entries are out of view");
	assert.match(text, /sam close record for Unit 7/, "names how to find the raw span there");
	assert.match(text, /compaction/i, "explicitly covers the native-compaction case");
});

test("P4 R2: payload-less call stays valid (restored/legacy closes) — self-contained via the mandate + pointer", () => {
	const text = auditInstruction(2);
	assert.match(text, /^\[sam-audit\] Unit 2\b/);
	assert.match(text, /ground truth/i);
	assert.match(text, /session's file/);
	assert.ok(!text.includes("STUB (verbatim):"), "no stub line without a stub (nothing inline-quoted that isn't there)");
	assert.ok(!text.includes("RECORDED AT CLOSE"), "no facts line without evidence (no fabricated floor)");
});

test("P4 R2: zero-value evidence is rendered honestly (the floor found nothing — the auditor sees that)", () => {
	const text = auditInstruction(4, { stub: "touched nothing notable.", evidence: { files: [], errors: 0, retries: 0, nonTrivial: false } });
	assert.match(text, /files: \(none observed\)/);
	assert.match(text, /errors: 0/);
	assert.match(text, /non-trivial work: no/);
});

test("fold stub text: marker + stub, corrections appended when present", () => {
	assert.equal(foldStubText(1, "wrote data.txt"), "[Unit 1 ✓] wrote data.txt");
	assert.equal(
		foldStubText(2, "counted 5 lines", "line count is actually 6"),
		"[Unit 2 ✓] counted 5 lines [CORRECTIONS: line count is actually 6]",
	);
});

test("undo ack: marker family, unit id, exact reply demanded", () => {
	const text = undoAck(7);
	assert.ok(text.startsWith(UNDO_ACK_PREFIX));
	assert.match(text, /unit 7/);
	assert.match(text, /exactly OK/);
});

test("isSamInjected: the whole [sam- family is self-noise", () => {
	assert.equal(isSamInjected("[sam-audit] Unit 1 ..."), true);
	assert.ok(isSamInjected(UNDO_ACK_PREFIX + " x"), true);
	assert.equal(isSamInjected("[sam] no dash"), false, "[sam] without the dash is not our marker");
	assert.equal(isSamInjected("the user said [sam-...]"), false, "must be a prefix");
	assert.equal(isSamInjected("hello"), false);
});

test("marker prefixes share the [sam- family", () => {
	assert.ok(AUDIT_INSTRUCTION_PREFIX.startsWith(SAM_MARKER_PREFIX));
	assert.ok(UNDO_ACK_PREFIX.startsWith(SAM_MARKER_PREFIX));
});

test("P2 modes are exactly display + manual, in order", () => {
	assert.deepEqual([...P2_MODES], ["display", "manual"]);
});

/* ── v4 (close-audit) protocol strings (S6 — house rule: strings + pins +
   design note together; note = dev repo v4-plan §5 S6) ──────────────────── */
   // The only close_unit tool const since 2026-10-16 (the v3 CLOSE_UNIT_TOOL
   // and its dial are REMOVED — CLOSE_UNIT_TOOL_V4 pins the surviving copy).

import { CLOSE_UNIT_TOOL_V4, CLOSE_UNIT_NO_NEW_WORK_TEXT, CLOSE_UNIT_AUDIT_FORK_TEXT } from "../src/protocol.ts";

test("v4 close_unit copy (S7 iteration, wording of record 2026-10-01 eve — Paul's draft): two unit categories (checkable deliverable OR substantial finding/question after multiple tool calls + reasoning turns), intermediate-and-open marking for unverified derived findings (the assumed-mismatch example), checkpoint-not-end, reconciliation-reasoning stub, closing starts the next one, synchronous side-session audit, close effective on deferral", () => {
	assert.equal(CLOSE_UNIT_TOOL_V4.name, "close_unit");
	assert.equal(CLOSE_UNIT_TOOL_V4.label, "close_unit");
	// S6 clauses (kept verbatim in S7 — the reference-run iteration):
	assert.match(CLOSE_UNIT_TOOL_V4.description, /one checkable deliverable/);
	assert.match(CLOSE_UNIT_TOOL_V4.description, /Close it as it completes/);
	assert.match(CLOSE_UNIT_TOOL_V4.description, /checkpoint, not the end/);
	assert.match(CLOSE_UNIT_TOOL_V4.description, /open questions may stay open/);
	assert.match(CLOSE_UNIT_TOOL_V4.description, /as open, never as resolved/);
	assert.match(CLOSE_UNIT_TOOL_V4.description, /what was done AND what was checked/);
	assert.match(CLOSE_UNIT_TOOL_V4.description, /reconciliation reasoning/);
	assert.match(CLOSE_UNIT_TOOL_V4.description, /precisely what the audit verifies/);
	assert.match(CLOSE_UNIT_TOOL_V4.description, /Closing a unit starts the next one/);
	assert.match(CLOSE_UNIT_TOOL_V4.description, /several closes per turn are normal/);
	assert.match(CLOSE_UNIT_TOOL_V4.description, /side session/);
	assert.match(CLOSE_UNIT_TOOL_V4.description, /the session waits while it runs/);
	assert.match(CLOSE_UNIT_TOOL_V4.description, /the audit exchange never appears in this conversation/);
	assert.match(CLOSE_UNIT_TOOL_V4.description, /the close is effective either way/);
	// D8 + D9 (2026-10-02): the two added audit outcomes ride the copy (pins):
	assert.match(CLOSE_UNIT_TOOL_V4.description, /near pi's compaction line the audit runs LIGHT \(one turn, no tools\)/);
	assert.match(CLOSE_UNIT_TOOL_V4.description, /NOT-YET-VERIFIED/);
	assert.match(CLOSE_UNIT_TOOL_V4.description, /settles as UNVERIFIED \(audit-failed\)/);
	// v0.0.14: the per-close depth arg is a FULL OVERRIDE (RARE-escape framing, not the
	// default way — the configured level applies unless the model says otherwise), and
	// the re-close affordance gained the cheap light downgrade for failed closes:
	assert.match(CLOSE_UNIT_TOOL_V4.description, /The depth parameter is a RARE per-close override, not the default way/);
	assert.match(CLOSE_UNIT_TOOL_V4.parametersDescription, /it overrides even a \/sam depth session setting, for this one close/);
	assert.match(CLOSE_UNIT_TOOL_V4.description, /to re-audit a failed close at a cheaper rung/);
	assert.match(CLOSE_UNIT_TOOL_V4.description, /a same-stub re-close with depth: 'light' settles it cheaply/);
	// S7 + S7.1 clauses (2026-10-01 eve wording — the two live runs showed the
	// collection phase was not closable as a "deliverable"; category (b) makes
	// it closable by definition, and the third epistemic status — assumptions,
	// leads, suspected conflicts ("intermediate and open", never settled) —
	// rides the stub with its claim, observed basis, and verify pointer):
	assert.match(CLOSE_UNIT_TOOL_V4.description, /and store its intermediate summary/);
	assert.match(CLOSE_UNIT_TOOL_V4.description, /Key facts and datapoints of closed units will survive a compaction/);
	assert.match(CLOSE_UNIT_TOOL_V4.description, /or a substantial finding or question after multiple tool calls and reasoning turns/);
	assert.match(CLOSE_UNIT_TOOL_V4.description, /a discovery, a user decision, a claim, a new finding that needs further verification/);
	assert.match(CLOSE_UNIT_TOOL_V4.description, /assumptions, leads, suspected conflicts/);
	assert.match(CLOSE_UNIT_TOOL_V4.description, /mark them as intermediate and open/);
	assert.match(CLOSE_UNIT_TOOL_V4.description, /never as settled/);
	assert.match(CLOSE_UNIT_TOOL_V4.description, /name the claim, the basis you observed, and what would verify it/);
	assert.match(CLOSE_UNIT_TOOL_V4.description, /assumed mismatch between two interfaces in code/);
	assert.match(CLOSE_UNIT_TOOL_V4.description, /name the files or sources involved and what exactly seems to contradict/);
	// the v3 "at most one per unit" + "runs from the user message" claims are gone
	// (the v3 copy itself is REMOVED with the dial, 2026-10-16)
	assert.ok(!/At most one close_unit per unit/.test(CLOSE_UNIT_TOOL_V4.description));
	assert.ok(!/the unit runs from the user message/.test(CLOSE_UNIT_TOOL_V4.description));
	// the first-draft "self-contained chunk" phrasing is superseded by the
	// sharper checkable-deliverable definition (S6 wording of record)
	assert.ok(!/self-contained chunk of work/.test(CLOSE_UNIT_TOOL_V4.description));
	assert.match(CLOSE_UNIT_TOOL_V4.promptSnippet, /synchronously on a side session/);
	assert.match(CLOSE_UNIT_TOOL_V4.promptSnippet, /stays in view until compaction/);
	const g = CLOSE_UNIT_TOOL_V4.promptGuidelines;
	assert.ok(g.some((line) => line.includes("checkpoint, not the end")), "guideline carries the checkpoint semantics");
	assert.ok(g.some((line) => line.includes("do not batch several deliverables into one close")), "guideline: close per deliverable, as it completes");
	assert.ok(g.some((line) => line.includes("except for claims marked intermediate and open")), "guideline: the S7 escape — marked assumptions carry claim + observed basis + verify pointer");
	assert.ok(g.some((line) => line.includes("close_unit again with the same stub")), "guideline: the deferred-retry affordance");
});

test("v4 refusal texts (the replaced CLOSE_UNIT_PENDING role + the audit-fork guard)", () => {
	assert.equal(
		CLOSE_UNIT_NO_NEW_WORK_TEXT,
		"No new work since the previous close_unit, so there is nothing to close for this unit. " +
			"The previous close is effective; do the remaining work first, then call close_unit for this unit.",
	);
	assert.equal(
		CLOSE_UNIT_AUDIT_FORK_TEXT,
		"This session is a SAM side-branch audit in progress: close_unit is not available here. " +
			"Complete the audit reply as instructed.",
	);
});

/* ══ context-pressure safenet (2026-10-16): the model-facing pins ══
 *  Wording = pins (house rule): these strings ship with the tests;
 *  reword = pin rewrite. */

import { settlementLine, pressureNudgeText, autoRetireBlock, AUTO_RETIRE_HEADING_PREFIX } from "../src/protocol.ts";

test("SAFENET: settlementLine AUTO-RETIRE arm (the synthesized system settlement line)", () => {
	const info = "u2 (VERIFIED), u3 (UNVERIFIED) — system-retired at fold f1; content retrievable via sam_retrieve unit 5";
	assert.equal(
		settlementLine("abc123456789", "AUTO-RETIRE", { "AUTO-RETIRE": info }),
		`abc123456789 AUTO-RETIRE: ${info}`,
		"the item list rides the line (the display + compaction-summary form)",
	);
	assert.equal(
		settlementLine("abc123456789", "AUTO-RETIRE", {}),
		"abc123456789 AUTO-RETIRE — system-retired (no items)",
		"no section ⇒ the honest fallback line",
	);
});

test("SAFENET: pressureNudgeText — the Q4 'ACT NOW' emergency order (byte-pinned)", () => {
	const t = pressureNudgeText(94_000, 94_688, 20_000);
	assert.equal(
		t,
		`[sam-pressure] ACT NOW — the fold just happened and the summary it left sits at ~94000 tokens: ` +
			`within 20000 of pi's own auto-fold line (~94688 tokens), where pi would fold again natively, without asking. ` +
			`Retire stale units in THIS turn: retire_units (or unretire to correct a prior retirement) — ` +
			`UPGRADE what still matters into a NEW close_unit (stub first line "RETIRE-CARRY uA, uB") or DROP the rest. ` +
			`This order consumed the soft retire offer for this span — if you do not act, the next fold retires the oldest settled units itself (soft — retrievable, restorable). ` +
			`If nothing is stale, close the next checkable unit normally and say nothing.`,
	);
	// the contract points the pin verifies: order, not suggestion (Q4)
	assert.ok(t.startsWith("[sam-pressure] ACT NOW"), "emergency order framing (Q4)");
	assert.ok(t.includes("consumed the soft retire offer"), "the offer consumption is stated (Q4)");
	assert.ok(t.includes("the next fold retires"), "the backstop is stated (part b)");
});

test("SAFENET: autoRetireBlock — the takeover-summary block (byte-pinned)", () => {
	const head = autoRetireBlock({
		retrievalId: "0123456789ab",
		unitId: 5,
		units: [2, 3],
		items: [
			{ unitId: 2, retrievalId: "aaaa11111111", verdictClass: "VERIFIED" },
			{ unitId: 3, retrievalId: "bbbb22222222", verdictClass: "UNVERIFIED-AUDIT-FAILED" },
		],
		absorbed: { retrievalId: "cccc33333333", unitId: 4, units: [1] },
		reason: "pressure backstop at fold f1",
	});
	assert.equal(
		head,
		[
			"## AUTO-RETIRE — u2, u3 · 0123456789ab",
			"- u2 (VERIFIED) · original: sam_retrieve aaaa11111111\n- u3 (UNVERIFIED-AUDIT-FAILED) · original: sam_retrieve bbbb22222222",
			"- absorbed: #cccc33333333 (u4; u1 — earlier auto-retire, chain via sam_retrieve cccc33333333)",
			"- reason: pressure backstop at fold f1",
		].join("\n\n"),
		"one line per unit, the matryoshka absorbed line, the reason line (compact by design)",
	);
	// minimal shape: no absorbed, no reason
	const minimal = autoRetireBlock({
		retrievalId: "0123456789ab",
		unitId: 6,
		units: [7],
		items: [{ unitId: 7, retrievalId: "dddd44444444", verdictClass: "VERIFIED" }],
	});
	assert.equal(minimal, "## AUTO-RETIRE — u7 · 0123456789ab\n\n- u7 (VERIFIED) · original: sam_retrieve dddd44444444");
	assert.equal(AUTO_RETIRE_HEADING_PREFIX, "## AUTO-RETIRE — ", "the strip anchor is byte-pinned");
});

/* ── v0.0.25 fork mode (the summary child) — protocol strings ───────────── */

import {
	AUTO_STUB_PREFIX,
	CLOSE_UNIT_TOOL_FORK,
	UPDATE_UNIT_TOOL,
	summaryChildInstruction,
	childSessionRefusalText,
	CLOSE_UNIT_STUB_CHILD_TEXT,
	FOLD_NOW_STUB_CHILD_TEXT,
} from "../src/protocol.ts";

test("v0.0.25: summaryChildInstruction — the child's contract (no reads; update_unit with no unitId; the instructed unit named; S7-style marking)", () => {
	const t = summaryChildInstruction(2);
	assert.ok(t.startsWith(`${AUTO_STUB_PREFIX} Unit 2 `), "the child's identity marker + the instructed unit (lineIsStubFork keys off this shape)");
	assert.match(t, /side branch; the working session waits/);
	assert.match(t, /since the last closed unit/);
	assert.match(t, /do not call read or any other tool/, "no reads — the span is summarized from context (Paul 2)");
	assert.match(t, /call update_unit with it \(no unitId — it resolves to this pending unit 2\)/);
	assert.match(t, /mark them as intermediate and open/, "derived findings stay open");
});

test("v0.0.25: the mode-aware tool copies — fork close_unit (no stub) and update_unit (the commit lever, latest-wins, bookkeeping-only in main)", () => {
	assert.equal(CLOSE_UNIT_TOOL_FORK.name, "close_unit");
	assert.match(CLOSE_UNIT_TOOL_FORK.description, /Call close_unit WITHOUT a stub/);
	assert.match(CLOSE_UNIT_TOOL_FORK.description, /Passing a stub is refused/, "the fork-mode refusal the model sees");
	assert.match(CLOSE_UNIT_TOOL_FORK.description, /set summaryMode=main to close/);
	assert.match(CLOSE_UNIT_TOOL_FORK.description, /the close is REFUSED — nothing is recorded; retry by calling close_unit again/);

	assert.equal(UPDATE_UNIT_TOOL.name, "update_unit");
	assert.match(UPDATE_UNIT_TOOL.description, /latest-wins/);
	assert.match(UPDATE_UNIT_TOOL.description, /bookkeeping-only correction of a CLOSED unit/, "main-session semantics");
	assert.match(UPDATE_UNIT_TOOL.description, /no audit runs automatically/);
	assert.match(UPDATE_UNIT_TOOL.description, /the commit path/);
	assert.match(UPDATE_UNIT_TOOL.description, /the auditor does not edit what it audits/);
	assert.match(UPDATE_UNIT_TOOL.parametersDescription, /omitted — in the summary child, the pending close's unit \(the next free id\)/);
	assert.match(UPDATE_UNIT_TOOL.parametersDescription, /in the main session an omitted id is refused/);
	assert.match(UPDATE_UNIT_TOOL.parametersDescription, /a closed unit can be updated more than once/, "Paul's forward spec");
});

test("v0.0.25: the child-session refusal texts — self-explaining, name the session kind (F7 generalized to [sam-stub] children)", () => {
	assert.equal(childSessionRefusalText("close_unit", "audit"), "This session is a SAM side-branch audit in progress: close_unit is not available here. Complete the audit reply as instructed.");
	assert.equal(childSessionRefusalText("adjust_goal", "stub"), "This session is a SAM summary child in progress: adjust_goal is not available here. Write the summary and call update_unit (no unitId) as instructed.");
	assert.equal(CLOSE_UNIT_STUB_CHILD_TEXT, "This session is a SAM summary child in progress: close_unit is not available here. Write the summary and call update_unit (no unitId) as instructed.");
	assert.equal(FOLD_NOW_STUB_CHILD_TEXT, "This session is a SAM summary child in progress: fold_now is not available here. Write the summary and call update_unit (no unitId) as instructed.");
});
