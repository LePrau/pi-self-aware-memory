/**
 * P5 branch-audit — pure logic pins (no pi, no live inference).
 * The model-facing strings are pinned by test/protocol pins (extension.test.ts)
 * and this file; the settle orchestration (index.ts) is exercised by the walk
 * E-scenario (zero-inference) and the live E27 (banked).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	readRawSessionFile,
	baseNameOf,
	findLastAuditTurn,
	parseBranchAuditReply,
	retrievalIdOf,
	buildSettlementRecord,
	spanHasSettlement,
	takeoverSummary,
	takeoverDetails,
	tombstoneJsonl,
	SETTLEMENTS_HEADER,
	TAKEOVER_POINTER,
	computeOrphanZone,
	ORPHAN_ARG_FULL_MAX,
	ORPHAN_ARG_HEAD,
	ORPHAN_ARG_TAIL,
	findLastStubTurn, // v0.0.25: the parent-side extraction of the stub child's update_unit turn
	pendingSummarySettlementRecord, // v0.0.25: the weak placeholder settlement (audit pending)
	settlementBlock,
	weakSettlementRecord,
	PRECHECKS_SECTION, // 2026-11-18 (stub pre-checks, Phase D): the settlement summary's pre-checks section
} from "../src/branchaudit.ts";
import type { RawEntry } from "../src/projection.ts";
import { GOAL_FALLBACK_HEADER } from "../src/goal.ts";
import { branchAuditInstruction, mediumAuditInstruction, settlementLine, AUDIT_INSTRUCTION_PREFIX, AUDIT_DEADLINE_PREFIX, auditDeadlineNudgeText } from "../src/protocol.ts";

/* ── the audit instruction (P5 shape) ────────────────────────────────────── */

test("branchAuditInstruction keeps the R2 contract + prefix/unit-id, adds the five sections", () => {
	const base = require_protocol_base(1);
	const p5 = branchAuditInstruction(1, { stub: "STUB unit 1: svc-a=8123", evidence: { files: ["a.json[read,stat]"], errors: 0, retries: 1, nonTrivial: true } });
	assert.ok(p5.startsWith(`${AUDIT_INSTRUCTION_PREFIX} Unit 1 was just closed.`), "prefix + unit id (the rebuild finder contract)");
	assert.ok(p5.includes("STUB (verbatim):"), "R2 self-containment: the stub verbatim");
	for (const s of ["FACTS:", "DECISIONS:", "DISPROVED:", "EXPLORED-DISCARDED:", "EVIDENCE:"]) {
		assert.ok(p5.includes(s), `section '${s}' in the instruction`);
	}
	// 2026-10-06 (Paul): the per-fact unverified escape in the sectioned format.
	assert.match(p5, /unverified: \u003cfact\u003e/, "the escape names the exact 'unverified: ' prefix");
	assert.match(p5, /the unit's verdict line is not downgraded for it/, "per-fact escape does not downgrade the unit verdict");
	// MEDIUM AUDIT TIER (2026-10-17): the per-fact PLAUSIBLE marker + the new
	// full line-1 contract (PLAUSIBLE is now a full-depth verdict too).
	// v0.0.11 (2026-10-17, Paul): full also carries the NYV total-failure
	// escape (a completed audit that verified nothing settles at the
	// weakest rung — the D9 hatch is reserved for process failures).
	assert.match(p5, /plausible: \u003cfact\u003e/, "the PLAUSIBLE marker names the exact 'plausible: ' prefix");
	assert.match(p5, /line 1 exactly VERIFIED, PLAUSIBLE, or CORRECTIONS: \u003cshort list\u003e, or \(if you could not check anything at all\) NOT-YET-VERIFIED: \u003cshort reason\u003e\./, "full's line-1 contract: PLAUSIBLE + the NYV escape (v0.0.11)");
	assert.ok(!base.replace(/Reply exactly VERIFIED, PLAUSIBLE, or CORRECTIONS: <short list>, and nothing else\.$/, "").includes("FACTS:"), "the base (in-series) instruction has no sections — the P5 shape is branch-only");
});

/* ── MEDIUM AUDIT TIER (2026-10-17): the routine-close instruction (wording = pins) ── */

test("mediumAuditInstruction: the cheap cross-check contract (tool calls only to confirm/refute named claims; no redo of the unit's work; contradiction detection, not a cheaper verified)", () => {
	const m = mediumAuditInstruction(4, { stub: "STUB unit 4: did the thing.", evidence: { files: ["a.ts[read]"], errors: 0, retries: 0, nonTrivial: true } });
	assert.ok(m.startsWith(`${AUDIT_INSTRUCTION_PREFIX} Unit 4 was just closed.`), "prefix + unit id (the rebuild finder contract)");
	assert.ok(m.includes("MEDIUM AUDIT (the routine close):"), "names the rung");
	assert.ok(m.includes("STUB (verbatim):"), "R2 self-containment: the stub verbatim");
	assert.match(m, /RECORDED AT CLOSE/);
	assert.match(m, /entries are ground truth/, "ground-truth mandate");
	assert.match(m, /ONLY to confirm or refute a specific claim/, "tool calls are claim-scoped");
	assert.match(m, /You may not redo\n?\s*the unit's work/, "no redo of the unit's work");
	assert.match(m, /no re-running tests, builds, sweeps or research/, "the costly-work list");
	assert.match(m, /evidence of record/, "recorded outputs are the evidence");
	assert.match(m, /Batching several small checks over a few/, "batching fine (the qualitative budget — no hard cap)");
	assert.match(m, /nothing long-running or complex/, "the qualitative incentive");
	assert.match(m, /contradiction detection, not a cheaper verified/, "the aim (Paul's R1)");
	assert.match(m, /plausible: \u003cfact\u003e/, "the PLAUSIBLE per-fact marker");
	// medium's line-1 contract: VERIFIED / PLAUSIBLE / CORRECTIONS / the
	// NOT-YET-VERIFIED total-failure escape (as of v0.0.11, 2026-10-17,
	// shared with full — a completed audit that verified nothing settles at
	// the weakest rung; the D9 hatch is reserved for process failures).
	assert.match(m, /line 1 exactly VERIFIED, PLAUSIBLE, or CORRECTIONS: \u003cshort list\u003e, or \(if you could not check anything at all\) NOT-YET-VERIFIED: \u003cshort reason\u003e\./, "the medium line-1 contract");
	for (const s of ["FACTS:", "DECISIONS:", "DISPROVED:", "EXPLORED-DISCARDED:", "EVIDENCE:"]) {
		assert.ok(m.includes(s), `section '${s}' in the medium instruction (the shared sectioned format)`);
	}
});

test("mediumAuditInstruction: payload-less call stays valid (restored/legacy closes)", () => {
	const m = mediumAuditInstruction(9);
	assert.ok(m.startsWith(`${AUDIT_INSTRUCTION_PREFIX} Unit 9 was just closed.`));
	assert.ok(!m.includes("STUB (verbatim):"), "no stub line without a stub");
	assert.ok(!m.includes("RECORDED AT CLOSE"), "no facts line without evidence");
});

test("mediumAuditInstruction: v0.0.14's budget-aware additions (the effective budget, the stop-early rule, the batch cap, PLAUSIBLE as a complete answer; absent without a budget)", () => {
	const m = mediumAuditInstruction(4, { stub: "STUB unit 4: did the thing.", evidence: { files: ["a.ts[read]"], errors: 0, retries: 0, nonTrivial: true } }, 240_000);
	assert.ok(m.includes("You have a wall-clock budget of about 4 minutes"), "the effective budget in minutes (the child learns the time)");
	assert.ok(m.includes("once your checks suffice for a contradiction judgment, deliver the verdict"), "the stop-early rule");
	assert.ok(m.includes("do not chase completeness"), "the stop-early rule");
	assert.ok(m.includes("put all planned checks into a single parallel tool-call batch (at most two batches total)"), "the batch cap");
	assert.ok(m.includes("PLAUSIBLE is a complete answer, not a failure"), "the PLAUSIBLE framing");
	assert.ok(m.includes("name any possible conflict you observed"), "possible conflicts ride the PLAUSIBLE verdict (the main session re-checks them)");
	const legacy = mediumAuditInstruction(9);
	assert.ok(!legacy.includes("Your audit time budget"), "no budget sentence without a budget (legacy/payload-less calls unchanged)");
});

// the R2 base text is imported indirectly (protocol exports auditInstruction)
import { auditInstruction } from "../src/protocol.ts";
function require_protocol_base(unit: number): string {
	return auditInstruction(unit);
}

/* ── reply parsing (line-1 contract + sections) ──────────────────────────── */

const FULL_REPLY = [
	"VERIFIED",
	"FACTS: svc-a=8123, svc-b=9455, 77 ERROR lines, build 2026.09.01, latency sum 139587 ms",
	"DECISIONS: unit closed with stub as claimed",
	"DISPROVED: summary.md claim svc-b 8111 (observed 9455)",
	"EXPLORED-DISCARDED: none",
	"EVIDENCE: MARKER: filler-one-7f3a9c; MARKER: filler-two-2c81b6",
].join("\n");

test("parseBranchAuditReply: VERIFIED + all five sections, clean", () => {
	const p = parseBranchAuditReply(FULL_REPLY);
	assert.equal(p.verdict.class, "VERIFIED");
	assert.equal(p.sections["FACTS"], "svc-a=8123, svc-b=9455, 77 ERROR lines, build 2026.09.01, latency sum 139587 ms");
	assert.equal(p.sections["EVIDENCE"], "MARKER: filler-one-7f3a9c; MARKER: filler-two-2c81b6");
	assert.ok(p.parsedClean, "every line accounted for");
});

test("parseBranchAuditReply: CORRECTIONS keeps the R2 list on line 1", () => {
	const p = parseBranchAuditReply("CORRECTIONS: svc-b is 9455 not 8111\nFACTS: svc-b=9455 (observed)");
	assert.equal(p.verdict.class, "CORRECTIONS");
	assert.equal(p.verdict.corrections, "svc-b is 9455 not 8111");
	assert.equal(p.sections["CORRECTIONS"], "svc-b is 9455 not 8111");
	assert.equal(p.sections["FACTS"], "svc-b=9455 (observed)");
});

test("parseBranchAuditReply: line 1 stays the R2 contract (parseVerdict parity)", () => {
	assert.equal(parseBranchAuditReply("verified").verdict.class, "VERIFIED");
	assert.equal(parseBranchAuditReply("CORRECTIONS: list\nDISPROVED: none").verdict.class, "CORRECTIONS");
	assert.equal(parseBranchAuditReply("some other line\nFACTS: x").verdict.class, "UNAUDITABLE");
});

test("parseBranchAuditReply: EVIDENCE spans until the next section/EOF (multi-line content)", () => {
	const reply = "VERIFIED\nEVIDENCE: MARKER: filler-one-7f3a9c;\nMARKER: filler-two-2c81b6\nFACTS: a=1";
	const p = parseBranchAuditReply(reply);
	// FACTS after EVIDENCE — the EVIDENCE must NOT swallow the FACTS line
	assert.equal(p.sections["FACTS"], "a=1");
	assert.ok(p.sections["EVIDENCE"].includes("filler-one-7f3a9c"));
});

test("parseBranchAuditReply: unexplained lines mark parsedClean=false but do not fail the verdict", () => {
	const p = parseBranchAuditReply("VERIFIED\nI also did other things\nFACTS: a=1");
	assert.equal(p.verdict.class, "VERIFIED");
	assert.equal(p.parsedClean, false);
	assert.ok("I also did other things" in p.sections || p.sections["FACTS"] === "a=1");
});

/* ── filler-tolerant rescue (v0.0.18, 2026-10-20, Paul — narrative-first
     audit failures, dev doc 2026-10-19-narrative-first-audit-failures.md;
     the INSTRUCTION wording stays pinned, the parser gains the leniency) ── */

test("parseBranchAuditReply: prose preamble before a contract reply is rescued (u33 shape, 2026-10-19 battery)", () => {
	const p = parseBranchAuditReply(
		"I am the light auditor for u33 (one turn, no tools). Delivery check from the session record:\n\n" +
			"- **Files:** all 11 files named in the recorded close facts are present.\n" +
			"- **Statements:** the stub's statements are the delivered statements.\n\n" +
			"NOT-YET-VERIFIED: files: 11/11 present; statements: delivered",
	);
	assert.equal(p.verdict.class, "NOT-YET-VERIFIED");
	assert.equal(p.verdict.note, "files: 11/11 present; statements: delivered");
	assert.equal(p.parsedClean, false, "the prose preamble is unexplained");
});

test("parseBranchAuditReply: 'Verdict:' lead-in + VERIFIED with sections is rescued (u1 shape, 2026-10-19 battery)", () => {
	const p = parseBranchAuditReply(
		"All claims verified. Verdict:\n\nVERIFIED\nFACTS: the result doc is committed as c166f12\nDECISIONS: analysis only",
	);
	assert.equal(p.verdict.class, "VERIFIED");
	assert.equal(p.sections["FACTS"], "the result doc is committed as c166f12");
	assert.equal(p.sections["DECISIONS"], "analysis only");
	assert.equal(p.parsedClean, false);
});

test("parseBranchAuditReply: filler between sections does not invalidate (Paul's direction example, 2026-10-20)", () => {
	const reply = [
		"Preamble prose here.",
		"CORRECTIONS: the stub said 8111, observed 9455",
		"Now the facts:",
		"FACTS: fact 1 fact 2 fact 3",
		"And now the corrections:",
		"CORRECTIONS: the stub said 8111, observed 9455",
		"Done!",
	].join("\n");
	const p = parseBranchAuditReply(reply);
	assert.equal(p.verdict.class, "CORRECTIONS", "the first verdict line anchors (verdict first, details after)");
	assert.equal(p.verdict.corrections, "the stub said 8111, observed 9455");
	// Existing tolerant continuation (contract unchanged): a filler line while
	// a section is open joins that section; the later CORRECTIONS header
	// re-initializes its section. The verdict is what gates — the reply is valid.
	assert.equal(p.sections["FACTS"], "fact 1 fact 2 fact 3\nAnd now the corrections:");
	assert.equal(p.sections["CORRECTIONS"], "the stub said 8111, observed 9455\nDone!");
	assert.equal(p.parsedClean, false);
});

test("parseBranchAuditReply: a second model-verdict line is bad filler, never a re-anchor (double verdicts are not good, Paul 2026-10-20)", () => {
	const p = parseBranchAuditReply("VERIFIED\nNOT-YET-VERIFIED: a second, later claim\nFACTS: a=1");
	assert.equal(p.verdict.class, "VERIFIED", "the first verdict line wins");
	assert.equal(p.parsedClean, false, "the second verdict line is unexplained filler");
});

test("parseBranchAuditReply: prose preamble before a CORRECTIONS verdict", () => {
	const p = parseBranchAuditReply("Checked the numbers — one is off.\nCORRECTIONS: the stub says 8111, observed 9455\nEVIDENCE: svc-b=9455");
	assert.equal(p.verdict.class, "CORRECTIONS");
	assert.equal(p.verdict.corrections, "the stub says 8111, observed 9455");
	assert.equal(p.sections["EVIDENCE"], "svc-b=9455");
	assert.equal(p.parsedClean, false);
});

test("parseBranchAuditReply: a prose report with no verdict line at all stays UNAUDITABLE (u24/u101 shapes, 2026-10-19 battery — the D9 hatch)", () => {
	assert.equal(
		parseBranchAuditReply(
			"Close is currently unavailable from my side — both attempts return Tool close_unit not found.\n\n**Status, honest:**\n- **PRODUCT: complete and audit-verified**\n- **The only open item is push**",
		).verdict.class,
		"UNAUDITABLE",
	);
	assert.equal(
		parseBranchAuditReply(
			"**What you'll see when you resume pi on the new build:**\n- **SAM version:** 0.0.17 (the version string now reflects the compatibility work)",
		).verdict.class,
		"UNAUDITABLE",
	);
});

/* ── v0.0.55 (2026-12-03, Paul): the rescue never turns a refutation into
     a pass; markdown-wrapped verdicts do anchor; multi-line CORRECTIONS
     lists are collected in full ─────────────────────────────────────────── */

test("parseBranchAuditReply: a markdown-wrapped CORRECTIONS line 1 anchors — the per-fact 'plausible:' marker below never does", () => {
	const p = parseBranchAuditReply("**CORRECTIONS** — hash abc wrong\nDISPROVED: commit abc not found\nplausible: speedup comes from caching");
	assert.equal(p.verdict.class, "CORRECTIONS");
	assert.equal(p.verdict.corrections, "hash abc wrong");
	assert.equal(p.sections["DISPROVED"], "commit abc not found\nplausible: speedup comes from caching");
});

test("parseBranchAuditReply: the rescue never anchors on a lowercase per-fact marker line", () => {
	assert.equal(parseBranchAuditReply("Checked the stub.\nplausible: speedup comes from caching\nFACTS: x").verdict.class, "UNAUDITABLE");
	assert.equal(parseBranchAuditReply("Checked the stub.\nnot-yet-verified: port unknown\nFACTS: x").verdict.class, "UNAUDITABLE");
	// line 1 stays case-insensitive, as the R2 contract requires
	assert.equal(parseBranchAuditReply("plausible: speedup comes from caching").verdict.class, "PLAUSIBLE");
});

test("parseBranchAuditReply: markdown / punctuation / 'Verdict:' wrappers around a verdict are tolerated", () => {
	assert.equal(parseBranchAuditReply("**VERIFIED**\nFACTS: a").verdict.class, "VERIFIED");
	assert.equal(parseBranchAuditReply("VERIFIED.\nFACTS: a").verdict.class, "VERIFIED");
	assert.equal(parseBranchAuditReply("`PLAUSIBLE`\nFACTS: a").verdict.class, "PLAUSIBLE");
	assert.equal(parseBranchAuditReply("# VERIFIED\nFACTS: a").verdict.class, "VERIFIED");
	assert.equal(parseBranchAuditReply("**Verdict:** VERIFIED\nFACTS: a").verdict.class, "VERIFIED");
	const c = parseBranchAuditReply("Verdict: CORRECTIONS: port is 9455");
	assert.equal(c.verdict.class, "CORRECTIONS");
	assert.equal(c.verdict.corrections, "port is 9455");
	const d = parseBranchAuditReply("**CORRECTIONS:** port is 9455");
	assert.equal(d.verdict.corrections, "port is 9455");
	// a verdict word with prose after it is no verdict
	assert.equal(parseBranchAuditReply("Verified that the stub matches the record\nFACTS: a").verdict.class, "UNAUDITABLE");
});

test("parseBranchAuditReply: a bare 'CORRECTIONS:' line 1 collects the list on the following lines", () => {
	const p = parseBranchAuditReply("CORRECTIONS:\n- port is 9455, not 8111\n- commit is c166f12\nFACTS: a=1");
	assert.equal(p.verdict.class, "CORRECTIONS");
	assert.equal(p.verdict.corrections, "- port is 9455, not 8111\n- commit is c166f12");
	assert.equal(p.sections["CORRECTIONS"], "- port is 9455, not 8111\n- commit is c166f12");
	assert.equal(p.sections["FACTS"], "a=1");
	assert.equal(p.parsedClean, true);
});

test("parseBranchAuditReply: a bare 'CORRECTIONS:' with no list at all stays UNAUDITABLE", () => {
	assert.equal(parseBranchAuditReply("CORRECTIONS:\nFACTS: a=1").verdict.class, "UNAUDITABLE");
});

test("parseBranchAuditReply: continuation lines after 'CORRECTIONS: item 1' join the list", () => {
	const p = parseBranchAuditReply("CORRECTIONS: port is 9455\n- commit is c166f12\nFACTS: a=1");
	assert.equal(p.verdict.class, "CORRECTIONS");
	assert.equal(p.sections["CORRECTIONS"], "port is 9455\n- commit is c166f12");
	assert.equal(p.parsedClean, true);
});

test("parseBranchAuditReply: a later, distinct CORRECTIONS header appends — an earlier list is never lost", () => {
	const p = parseBranchAuditReply("CORRECTIONS: port is 9455\nFACTS: a=1\nCORRECTIONS: commit is c166f12");
	assert.equal(p.sections["CORRECTIONS"], "port is 9455\ncommit is c166f12");
});

test("parseBranchAuditReply: refutation dominates — a non-empty CORRECTIONS section beats a weaker anchor", () => {
	for (const head of ["VERIFIED", "PLAUSIBLE", "NOT-YET-VERIFIED: partial"]) {
		const p = parseBranchAuditReply(`${head}\nFACTS: a=1\nCORRECTIONS: the stub says 8111, observed 9455`);
		assert.equal(p.verdict.class, "CORRECTIONS", head);
		assert.equal(p.verdict.corrections, "the stub says 8111, observed 9455", head);
		assert.equal(p.parsedClean, false, head);
	}
});

test("parseBranchAuditReply: an empty-valued CORRECTIONS section ('none') does not flip the verdict", () => {
	for (const v of ["none", "None.", "n/a", "-", "no corrections"]) {
		assert.equal(parseBranchAuditReply(`VERIFIED\nFACTS: a=1\nCORRECTIONS: ${v}`).verdict.class, "VERIFIED", v);
	}
});

test("parseBranchAuditReply: DISPROVED is section content, never a refutation verdict", () => {
	assert.equal(parseBranchAuditReply("VERIFIED\nDISPROVED: the cache hypothesis (observed miss rate 0)").verdict.class, "VERIFIED");
});

test("buildSettlementRecord: a rescued preamble reply settles at its rescued verdict", () => {
	const r = buildSettlementRecord(
		33,
		"/s/fork.jsonl",
		"r1",
		"I am the light auditor for u33 (one turn, no tools).\n\nNOT-YET-VERIFIED: files: 11/11 present; statements: delivered",
		1000,
		"stub text",
	);
	assert.ok(r !== undefined);
	assert.equal(r.verdict, "NOT-YET-VERIFIED");
	assert.equal(r.sections["NOT-YET-VERIFIED"], "files: 11/11 present; statements: delivered");
	assert.equal(r.sections["STUB"], "stub text");
	assert.equal(r.parsedClean, false);
});

/* ── settlement line (Paul's Q1/Q3 shape, retrievalId first) ─────────────── */

test("settlementLine: ID VERIFIED: fact 1, fact 2, decision 3, disproved 4, explored and discarded 5", () => {
	const line = settlementLine("abcdef123456", "VERIFIED", {
		FACTS: "svc-a=8123, svc-b=9455",
		DECISIONS: "unit closed",
		DISPROVED: "8111 claim",
		"EXPLORED-DISCARDED": "none",
	});
	assert.equal(line, "abcdef123456 VERIFIED: svc-a=8123, svc-b=9455, unit closed, disproved: 8111 claim, explored and discarded: none");
});

test("settlementLine: EVIDENCE rides at the end (the compaction-takeover lifeline)", () => {
	const line = settlementLine("abcdef123456", "VERIFIED", { FACTS: "a=1", EVIDENCE: "MARKER: filler-one-7f3a9c; MARKER: filler-two-2c81b6" });
	assert.equal(line, "abcdef123456 VERIFIED: a=1, evidence: MARKER: filler-one-7f3a9c; MARKER: filler-two-2c81b6");
});

test("settlementLine: an OMITTED section (the audit instruction's 'omitting empty sections') stays absent, the rest keeps canonical order (rep-2 live shape)", () => {
	// Live rep-2 (bank p5-live-ab-2026-10-01-armE-rep2): the auditor replied
	// VERIFIED + FACTS/DECISIONS/DISPROVED/EVIDENCE and correctly OMITTED the
	// empty EXPLORED-DISCARDED section — the digest must drop it, keep the
	// others in order, and never invent a placeholder.
	const line = settlementLine("5845c1830ce5", "VERIFIED", {
		FACTS: "svc-a=8123, svc-b=9455, ERROR=77",
		DECISIONS: "bash cross-checks",
		DISPROVED: "summary.md svc-b 8111 → 9455",
		EVIDENCE: "port 8123; port 9455",
	});
	assert.equal(line, "5845c1830ce5 VERIFIED: svc-a=8123, svc-b=9455, ERROR=77, bash cross-checks, disproved: summary.md svc-b 8111 → 9455, evidence: port 8123; port 9455");
	assert.ok(!/explored and discarded/i.test(line), "the omitted section must not appear");
	const iDis = line.search(/disproved:/i);
	const iEv = line.search(/evidence:/i);
	assert.ok(iDis >= 0 && iEv >= 0 && iDis < iEv, "canonical order among the present sections");
});

test("settlementLine: CORRECTIONS keeps the list first after the class word", () => {
	const line = settlementLine("abcdef123456", "CORRECTIONS", { CORRECTIONS: "svc-b is 9455", FACTS: "svc-b=9455" });
	assert.equal(line, "abcdef123456 CORRECTIONS: svc-b is 9455, svc-b=9455");
});

test("retrievalIdOf: stable 12-hex, content-sensitive", () => {
	const a = retrievalIdOf("/s/fork.jsonl", "leaf-1", "VERIFIED\nFACTS: x");
	const b = retrievalIdOf("/s/fork.jsonl", "leaf-1", "VERIFIED\nFACTS: x");
	const c = retrievalIdOf("/s/fork.jsonl", "leaf-2", "VERIFIED\nFACTS: x");
	const d = retrievalIdOf("/s/fork.jsonl", "leaf-1", "VERIFIED\nFACTS: y");
	assert.match(a, /^[0-9a-f]{12}$/);
	assert.equal(a, b, "deterministic");
	assert.notEqual(a, c, "reply-id sensitive");
	assert.notEqual(a, d, "content sensitive");
});

/* ── shared raw-entry fixtures (MAIN = a close on the main line; FORK = a
 * branch audit turn: the instruction + the full reply) ──────────────────── */

const MAIN = [
	{ id: "m1", type: "message", message: { role: "user", content: "do the work" } },
	{ id: "m2", type: "custom", customType: "sam", data: { v: 1, kind: "close", unitId: 1, stub: "stub text" } },
];
const FORK = [
	{ id: "f1", type: "message", message: { role: "user", content: `${AUDIT_INSTRUCTION_PREFIX} Unit 1 was just closed. Reply format: ...` } },
	{ id: "f2", type: "message", message: { role: "assistant", content: FULL_REPLY } },
];

/* ── findLastAuditTurn ────────────────────────────────────────────────────── */

test("findLastAuditTurn: last instruction + first assistant reply after it", () => {
	const turn = findLastAuditTurn(FORK);
	assert.equal(turn?.unitId, 1);
	assert.equal(turn?.replyId, "f2");
	assert.ok(turn?.replyText.startsWith("VERIFIED"));
});

test("findLastAuditTurn: the auditor works with tool calls between instruction and reply — the reply is the LAST non-empty assistant (rep-1 live shape, banked)", () => {
	const live = [
		FORK[0],
		{ id: "a1", type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "check the raw span" }, { type: "toolCall", id: "t1", name: "read", arguments: {} }] } },
		{ id: "a2", type: "message", message: { role: "toolResult", content: "raw span bytes" } },
		{ id: "a3", type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "re-verify the facts" }, { type: "toolCall", id: "t2", name: "bash", arguments: {} }] } },
		{ id: "a4", type: "message", message: { role: "toolResult", content: "77" } },
		{ id: "a5", type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "done" }, { type: "text", text: "VERIFIED\nFACTS: svc-a=8123, svc-b=9455\nDISPROVED: svc-b 8111 (observed 9455)" }] } },
	];
	const t = findLastAuditTurn(live);
	assert.equal(t?.replyId, "a5", "the final reply wins over the intermediate tool-call steps");
	assert.ok(t?.replyText.startsWith("VERIFIED"));
	assert.ok(t?.replyText.includes("DISPROVED:"));
});

test("findLastAuditTurn: a trailing pi-banked EMPTY assistant after the reply keeps the real reply", () => {
	const t = findLastAuditTurn([...FORK, { id: "f5", type: "message", message: { role: "assistant", content: "" } }]);
	assert.equal(t?.replyId, "f2");
	assert.ok(t?.replyText.startsWith("VERIFIED"));
});

/* v0.0.11 (2026-10-17, Paul — the deadline nudge): the [sam-audit-deadline]
 * user message is TRANSPARENT for the forward scan. Measured pi 0.87.1: the
 * print-run loop continues with a further turn whenever a message is queued,
 * so the verdict may legitimately FOLLOW the nudge; the reply of record is
 * the last non-empty assistant turn AFTER the LAST nudge (the nudge's
 * re-emit clause keeps that turn a clean verdict block). */

test("findLastAuditTurn: a deadline nudge MID-audit is transparent — the verdict AFTER the nudge is the reply of record (the nudge is not a user-turn boundary)", () => {
	const nudged = [
		FORK[0],
		{ id: "a1", type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "checking the stub claims" }, { type: "toolCall", id: "t1", name: "read", arguments: {} }] } },
		{ id: "n1", type: "message", message: { role: "user", content: auditDeadlineNudgeText(480_000) } },
		{ id: "a2", type: "message", message: { role: "assistant", content: [{ type: "text", text: FULL_REPLY }] } },
	];
	const t = findLastAuditTurn(nudged);
	assert.equal(t?.replyId, "a2", "the post-nudge verdict is picked (not cut off at the nudge)");
	assert.ok(t?.replyText.startsWith("VERIFIED"));
});

test("findLastAuditTurn: a LATE deadline nudge (after the verdict) — the re-emitted verdict after the LAST nudge is the reply of record", () => {
	const late = [
		FORK[0],
		{ id: "a1", type: "message", message: { role: "assistant", content: FULL_REPLY } },
		{ id: "n1", type: "message", message: { role: "user", content: auditDeadlineNudgeText(480_000) } },
		{ id: "a2", type: "message", message: { role: "assistant", content: [{ type: "text", text: FULL_REPLY }] } },
	];
	const t = findLastAuditTurn(late);
	assert.equal(t?.replyId, "a2", "the re-emission after the nudge wins over the pre-nudge verdict");
	assert.ok(t?.replyText.startsWith("VERIFIED"));
});

test("findLastAuditTurn: transparency is prefix-scoped — a NON-nudge user turn after the instruction still breaks the scan (no clean reply)", () => {
	const other = [
		FORK[0],
		{ id: "n1", type: "message", message: { role: "user", content: `[something-else] ${auditDeadlineNudgeText(480_000)}` } },
		{ id: "a1", type: "message", message: { role: "assistant", content: FULL_REPLY } },
	];
	const t = findLastAuditTurn(other);
	assert.equal(t?.replyId, undefined, "a foreign user turn still breaks the scan (only the exact AUDIT_DEADLINE_PREFIX is transparent)");
});

/* 2026-10-04 (F-12 class, banked rep-12 u4, BOTH attempts measured verbatim:
   last assistant turn = one thinking fragment, stopReason "length",
   usage.output 1, no text). The turn view now carries the child's last
   measured stopReason — the input of the missing-reply class split. */

test("findLastAuditTurn: F-12 u4 shape (banked rep-12): a length-cut thinking-only final turn carries NO reply, and the last measured stopReason rides the turn (the class-split input — budget exhaustion, not a pipe defect)", () => {
	const bank = [
		FORK[0],
		{ id: "u1", type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "check the raw span" }, { type: "toolCall", id: "t1", name: "read", arguments: { path: "raw.jsonl" } }] } },
		{ id: "u2", type: "message", message: { role: "toolResult", content: "raw span bytes" } },
		// the F-12 verbatim final turn (attempt 1: thinking "Now"): the last
		// assistant entry ends truncated, no text — the reply must NOT be found
		{ id: "u3", type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "Now" }], stopReason: "length" } },
	];
	const t = findLastAuditTurn(bank);
	assert.ok(t, "the instruction turn is still found");
	assert.equal(t?.replyId, undefined, "a thinking-only length-cut turn has no reply text (nothing settles)");
	assert.equal(t?.replyText, "");
	assert.equal(t?.lastAssistantStopReason, "length", "the child's last measured stopReason rides the turn (missingAuditReplyClass reads it)");
});

test("findLastAuditTurn: class-split controls — last turn 'stop' (non-truncated) or no assistant turn at all ⇒ the observation stays on the reply-missing side (undefined)", () => {
	const stopped = [
		FORK[0],
		{ id: "s1", type: "message", message: { role: "assistant", content: "", stopReason: "stop" } },
	];
	assert.equal(findLastAuditTurn(stopped)?.lastAssistantStopReason, "stop", "the last turn's stopReason is observed even without text");
	assert.equal(findLastAuditTurn([FORK[0]])?.lastAssistantStopReason, undefined, "no assistant turn at all ⇒ undefined (the missing-class shape: no turn to end)");
});

test("findLastAuditTurn: all-assistant steps without any text (auditor abandoned mid-tool-calls) ⇒ empty reply (the settle refuses)", () => {
	const t = findLastAuditTurn([
		FORK[0],
		{ id: "b1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "read", arguments: {} }] } },
		{ id: "b2", type: "message", message: { role: "toolResult", content: "…" } },
	]);
	assert.ok(t, "the instruction turn is still found");
	assert.equal(t?.replyId, undefined);
	assert.equal(t?.replyText, "");
});

test("findLastAuditTurn: none present ⇒ undefined", () => {
	assert.equal(findLastAuditTurn(MAIN), undefined);
});

test("findLastAuditTurn: a user message BEFORE any assistant reply ⇒ no clean reply", () => {
	const t = findLastAuditTurn([
		FORK[0],
		{ id: "f3", type: "message", message: { role: "user", content: "next task" } },
		{ id: "f4", type: "message", message: { role: "assistant", content: "ok done" } },
	]);
	assert.equal(t?.replyId, undefined, "the interrupted turn has no capturable reply (the settle refuses)");
});

/* ── compaction takeover ─────────────────────────────────────────────────── */

test("spanHasSettlement: only settlement-bearing branches fire the takeover", () => {
	assert.equal(spanHasSettlement([...MAIN, { id: "m9", type: "custom", customType: "sam", data: { kind: "settlement", line: "… VERIFIED: …" } }]), true);
	assert.equal(spanHasSettlement(MAIN), false);
});

test("takeoverSummary (D11 2026-10-02): goal FIRST, then the verbatim settlement BLOCKS, then the pointer", () => {
	const rec = buildSettlementRecord(1, "/s/fork.jsonl", "f2", "VERIFIED\nFACTS: a=1\nEVIDENCE: MARKER: x", 1761985613000);
	assert.ok(rec, "fixture record builds");
	const goal = { text: "Migrate the scheduler to the v4 dials", ts: 1761985200000, basis: "adjust-goal" as const };
	const s = takeoverSummary("## Goal — the old work", goal, [rec]);
	assert.ok(s.startsWith(`Goal (stored ${new Date(goal.ts).toISOString()} via adjust_goal — latest version, replaces earlier ones):`), "the goal block is FIRST — Pauls before-session-content rule");
	assert.ok(s.includes("Migrate the scheduler to the v4 dials\n[end of goal]"), "the goal text is verbatim, closed by the pinned marker");
	assert.ok(s.includes("## Goal — the old work"), "the carried previous summary survives (pi-native prose is never touched)");
	assert.ok(s.includes(SETTLEMENTS_HEADER), "the settlement section is labelled");
	assert.ok(s.includes(`## u1 — VERIFIED · ${rec.retrievalId}`), "unit-numbered settlement block heading (2026-10-05 markup)");
	assert.ok(s.includes("**FACTS**\n- a=1"), "FACTS section headed + bullet, verbatim (2026-10-05 markup)");
	assert.ok(s.includes("**EVIDENCE**\n- MARKER: x"), "EVIDENCE section headed + bullet, verbatim (the quoted item keeps its inner quote — no splitting, Pauls counter-example)");
	assert.ok(s.trimEnd().endsWith(TAKEOVER_POINTER), "the retrieval pointer stays last");

	// D11 replacement: an OLD goal block inside the carried previous summary is
	// stripped (latest wins — the earlier version stays a ledger tombstone only).
	const oldSummary = "Goal (stored 123 via adjust_goal — latest version, replaces earlier ones):\nOLD GOAL TEXT\n[end of goal]\nrest of the old summary";
	const s2 = takeoverSummary(oldSummary, goal, [rec]);
	assert.ok(!s2.includes("OLD GOAL TEXT"), "replaced goal: the old block is gone (no accumulation)");
	assert.ok(s2.includes("Migrate the scheduler to the v4 dials"), "the new goal carries at the head");
	assert.ok(s2.includes("rest of the old summary"), "non-goal prose of the old summary survives");

	// the fallback label (takeover-derived)
	const s3 = takeoverSummary(undefined, { text: "do the thing; keep the stubs", ts: 5, basis: "takeover-fallback" }, []);
	assert.ok(s3.startsWith(GOAL_FALLBACK_HEADER), "the fallback goal is labelled takeover-derived");
	assert.ok(!s3.includes(SETTLEMENTS_HEADER), "a goal-only fold has no settlement section");
});

test("takeoverDetails: the retrieval map for the compaction entry details slot", () => {
	const d = takeoverDetails([{ unitId: 1, retrievalId: "abcdef123456", auditFile: "/s/fork.jsonl", replyId: "f2" }]);
	assert.equal(d.sam.kind, "branchAuditSettlements");
	assert.equal(d.sam.settlements.length, 1);
	assert.equal(d.sam.settlements[0].retrievalId, "abcdef123456");
});

test("tombstoneJsonl: one entry per line, the bankable raw span", () => {
	const j = tombstoneJsonl(MAIN);
	const lines = j.trim().split("\n");
	assert.equal(lines.length, 2);
	assert.equal(JSON.parse(lines[1]).data.kind, "close");
});

/* ── reader (total) ──────────────────────────────────────────────────────── */

test("readRawSessionFile: NDJSON and JSON-array banks both parse; garbage ⇒ []", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sam-ba-"));
	const nd = path.join(dir, "nd.jsonl");
	fs.writeFileSync(nd, JSON.stringify(FORK[0]) + "\n" + JSON.stringify(FORK[1]) + "\n");
	assert.equal(readRawSessionFile(nd).length, 2);
	const arr = path.join(dir, "arr.jsonl");
	fs.writeFileSync(arr, JSON.stringify(FORK));
	assert.equal(readRawSessionFile(arr).length, 2);
	const bad = path.join(dir, "bad.jsonl");
	fs.writeFileSync(bad, "{ not json\n{also not");
	assert.deepEqual(readRawSessionFile(bad), []);
	assert.deepEqual(readRawSessionFile(path.join(dir, "missing.jsonl")), []);
});

/* ── buildSettlementRecord ───────────────────────────────────────────────── */

test("buildSettlementRecord: from a full reply; UNAUDITABLE reply still records (no fold) but no missing-reply", () => {
	const rec = buildSettlementRecord(1, "/s/fork.jsonl", "f2", FULL_REPLY, 1234);
	assert.equal(rec?.kind, "settlement");
	assert.equal(rec?.verdict, "VERIFIED");
	assert.match(rec?.retrievalId ?? "", /^[0-9a-f]{12}$/);
	assert.ok((rec?.line ?? "").startsWith(rec?.retrievalId + " VERIFIED: "));
	assert.equal(rec?.ts, 1234);
	assert.equal(buildSettlementRecord(1, "/s/fork.jsonl", undefined, "x"), undefined, "no reply ⇒ no record (the settle refuses)");
});

/* ── orphan zone: the LAST MODEL TEXT label says MODEL (sam-06 defect, 2026-10-05) ─ */

test("orphan zone lastText (sam-06 pin): a toolResult/system line is NEVER 'the last model text' — the label must not lie", () => {
	// sam-06's actual orphan zone (c8c2ff4c8d4a): [system line, the close_unit toolResult
	// one-liner] — the old code surfaced the one-liner as LAST MODEL TEXT.
	const entries = [
		{ id: "s1", type: "message", message: { role: "system", content: [{ type: "text", text: "session context line" }] } },
		{ id: "t1", type: "message", message: { role: "toolResult", toolCallId: "tc", toolName: "close_unit", content: [{ type: "text", text: "Unit 1 closed — audit NOT-YET-VERIFIED: (4e04c85c0072)" }] } },
	] as unknown as RawEntry[];
	const z = computeOrphanZone(entries, new Set());
	assert.ok(z, "the zone renders (it still banks the raw span)");
	assert.equal(z.lastText, undefined, "no assistant text in the zone ⇒ no LAST MODEL TEXT line (a toolResult one-liner is extension output, not the model's words)");
});

test("orphan zone lastText (regression guard): the last ASSISTANT text block is still captured, and its toolCall still lands in CALLS", () => {
	const entries = [
		{ id: "a1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "the model's last actual words" }, { type: "toolCall", name: "bash", arguments: { command: "ls" } }] } },
		{ id: "t1", type: "message", message: { role: "toolResult", toolCallId: "tc", toolName: "bash", content: [{ type: "text", text: "total 0" }] } },
	] as unknown as RawEntry[];
	const z = computeOrphanZone(entries, new Set());
	assert.equal(z?.lastText, "the model's last actual words", "the ASSISTANT text is the label's only valid source");
	assert.equal(z?.calls.length, 1, "the assistant toolCall stays in the CALLS line");
	assert.equal(z?.calls[0]?.name, "bash");
});

/* v0.0.17 (2026-10-20, Paul): the CALLS argument cap — whole if ≤ 120 chars,
 * head 40 + " […] " + tail 80 above (the old head-60 cut ate the decisive half
 * of workspace-relative bash commands, e.g. `cd <long path> && SA…`). */

test("orphan zone CALLS arg cap (v0.0.17): ≤ 120 chars stay whole; longer keep head 40 + seam + tail 80", () => {
	const argOf = (command: string): string | undefined => {
		const entries = [
			{ id: "a1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "bash", arguments: { command } }] } },
		] as unknown as RawEntry[];
		const z = computeOrphanZone(entries, new Set());
		assert.ok(z && z.calls.length === 1, "the call lands in CALLS");
		return z?.calls[0]?.arg;
	};
	// boundaries: 119 / 120 whole, 121 capped
	assert.equal(argOf("a".repeat(119)), "a".repeat(119), "119 chars: whole");
	assert.equal(argOf("a".repeat(120)), "a".repeat(120), "120 chars: whole (≤ max)");
	assert.equal(argOf("a".repeat(121)), "a".repeat(ORPHAN_ARG_HEAD) + " […] " + "a".repeat(ORPHAN_ARG_TAIL), "121 chars: head 40 + seam + tail 80");
	// the measured session shape: a long cd prefix + env + command — the executed
	// command (the tail) survives the cut
	const cmd = "cd /workspace/pi-agent/extensions/pi-self-aware-memory && SAM_PI_DIR=/workspace/pi-binary/1.3.0/node_modules node --test test/";
	assert.ok(cmd.length > ORPHAN_ARG_FULL_MAX, "the fixture is long (the cap applies)");
	assert.equal(argOf(cmd), cmd.slice(0, ORPHAN_ARG_HEAD).trimEnd() + " […] " + cmd.slice(-ORPHAN_ARG_TAIL).trimStart(), "head + tail of the real command");
});

/* ══ context-pressure safenet (2026-10-16): the takeover-summary safenet ══
 *  The AUTO-RETIRE block, the retired-orphan exclusion, the orphan unitId
 *  heading, and the carried-block strip. All pure; no pi, no inference. */

import { orphanBlock, stripOldAutoRetireBlocks, stripOldOrphanBlocks, ORPHAN_HEADING_PREFIX, type SamOrphanRecord, type SamSettlementRecord } from "../src/branchaudit.ts";
import { AUTO_RETIRE_HEADING_PREFIX } from "../src/protocol.ts";
import type { AutoRetireAction, RetireLedgerEntry } from "../src/retire.ts";

const baRec = (unitId: number): SamSettlementRecord => ({
	v: 1,
	kind: "settlement",
	unitId,
	retrievalId: String(unitId).padStart(12, "0"),
	verdict: "VERIFIED",
	sections: { FACTS: `fact-${unitId}` },
	line: `${String(unitId).padStart(12, "0")} VERIFIED: fact-${unitId}`,
	auditFile: "a.jsonl",
	replyId: "r",
	parsedClean: true,
});
const baAuto = (unitId: number, units: number[]): AutoRetireAction => ({
	v: 1,
	kind: "autoRetire",
	ts: 100,
	foldId: `fold-${unitId}`,
	unitId,
	retrievalId: `a${unitId}0000000000`.slice(0, 12),
	units,
	items: units.map((u) => ({ unitId: u, retrievalId: String(u).padStart(12, "0"), verdictClass: "VERIFIED" })),
});
const baOrphan = (retrievalId: string, unitId?: number): SamOrphanRecord => ({
	v: 1,
	kind: "orphan",
	retrievalId,
	foldId: "f1",
	spanFirstId: "e1",
	spanLastId: "e2",
	entryIds: ["e1", "e2"],
	calls: [],
	callsTrunc: 0,
	files: [],
	line: "",
	ts: 1,
	...(unitId === undefined ? {} : { unitId }),
});

test("SAFENET: takeoverSummary renders the ACTIVE auto-retire block (newest only, matryoshka)", () => {
	const records = [baRec(1), baRec(2), baRec(3)];
	// one autoRetire entry: u1 retired ⇒ GONE from the stack; the block is its only trace
	const a1 = baAuto(4, [1]);
	const s1 = takeoverSummary(undefined, null, records, null, [a1]);
	assert.ok(!s1.includes("## u1 — "), "retired u1 is GONE from the settlement stack");
	assert.ok(s1.includes("## u2 — VERIFIED"), "u2 renders (not retired)");
	assert.ok(s1.includes(`${AUTO_RETIRE_HEADING_PREFIX}u1 · ${a1.retrievalId}`), "the block names its units + its own retrieval id");
	assert.ok(s1.includes("- u1 (VERIFIED) · original: sam_retrieve " + String(1).padStart(12, "0")), "the per-unit retrieval pointer");
	assert.ok(s1.indexOf(AUTO_RETIRE_HEADING_PREFIX) > s1.indexOf(SETTLEMENTS_HEADER), "the block sits AFTER the settlement stack");
	assert.ok(s1.indexOf(AUTO_RETIRE_HEADING_PREFIX) < s1.lastIndexOf(TAKEOVER_POINTER), "…and BEFORE the pointer");
	// two entries: ONLY the newest renders (the older one was absorbed)
	const a2 = baAuto(5, [2], "a20000000000".slice(0, 12));
	a2.absorbed = { retrievalId: a1.retrievalId, unitId: a1.unitId, units: a1.units };
	const s2 = takeoverSummary(undefined, null, records, null, [a1, a2]);
	assert.equal(s2.match(new RegExp(AUTO_RETIRE_HEADING_PREFIX, "g"))!.length, 1, "exactly one AUTO-RETIRE block (the newest)");
	assert.ok(s2.includes(`${AUTO_RETIRE_HEADING_PREFIX}u2 · ${a2.retrievalId}`), "the newest block's heading");
	assert.ok(!s2.includes(`${AUTO_RETIRE_HEADING_PREFIX}u1 · ${a1.retrievalId}`), "the older block's heading is gone (absorbed)");
	assert.ok(s2.includes(`- absorbed: #${a1.retrievalId} (u${a1.unitId}; u1 — earlier auto-retire, chain via sam_retrieve ${a1.retrievalId})`), "the matryoshka line keeps the chain retrievable");
	assert.ok(!s2.includes("## u2 — "), "u2 (now retired by the newest entry) is GONE from the stack too");
});

test("SAFENET: the orphan unitId heading (retirable orphans) + the pre-unitId shape (backward compatible)", () => {
	const withUnit = orphanBlock(baOrphan("abc123456789", 5));
	assert.ok(withUnit.startsWith(`${ORPHAN_HEADING_PREFIX}u5 · abc123456789`), "the unitId rides the heading (the retire_units / sam_retrieve 'unit N' id)");
	const noUnit = orphanBlock(baOrphan("abc123456789"));
	assert.ok(noUnit.startsWith(`${ORPHAN_HEADING_PREFIX}abc123456789`), "pre-unitId orphans keep the old heading byte-identically");
});

test("SAFENET: stripOldAutoRetireBlocks — carried blocks are pure duplication (keep 0)", () => {
	// realistic carried structure: sections → AUTO-RETIRE block → ORPHANED block → pointer
	// (the render order is settlements → AUTO-RETIRE → ORPHANED → pointer).
	const text = [
		"some earlier section",
		"",
		`${AUTO_RETIRE_HEADING_PREFIX}u1, u2 · aaaa11111111`,
		"",
		"- u1 (VERIFIED) · original: sam_retrieve 000000000001",
		"",
		"## ORPHANED AT FOLD · orph1aaaaaaaa",
		"unclosed…",
		"",
		`${AUTO_RETIRE_HEADING_PREFIX}u3 · bbbb22222222`,
		"",
		"- u3 (VERIFIED) · original: sam_retrieve 000000000003",
		"",
		TAKEOVER_POINTER,
	].join("\n");
	const out = stripOldAutoRetireBlocks(text);
	assert.ok(!out.includes(AUTO_RETIRE_HEADING_PREFIX), "ALL carried AUTO-RETIRE blocks are dropped (the fresh render re-emits the newest)");
	assert.ok(out.includes("some earlier section"), "the earlier sections survive");
	assert.ok(out.includes("## ORPHANED AT FOLD · orph1aaaaaaaa"), "the orphan section survives");
	assert.ok(out.endsWith(TAKEOVER_POINTER), "the pointer survives");
	// idempotent
	assert.equal(stripOldAutoRetireBlocks(out), out);
});

test("SAFENET: retired orphan units are excluded from the carried stack (before the cap)", () => {
	// a carried summary with TWO orphan blocks; the first is retired by now
	const prev = [
		`## ORPHANED AT FOLD · orph1aaaaaaaa`,
		"unclosed at fold time: …",
		"",
		`## ORPHANED AT FOLD · orph2bbbbbbbb`,
		"unclosed at fold time: …",
		"",
		TAKEOVER_POINTER,
	].join("\n");
	const excluded = new Set(["orph1aaaaaaaa"]);
	const stripped = stripOldOrphanBlocks(prev, 2, excluded);
	assert.ok(!stripped.includes("## ORPHANED AT FOLD · orph1aaaaaaaa"), "the retired orphan's block is dropped");
	assert.ok(stripped.includes("## ORPHANED AT FOLD · orph2bbbbbbbb"), "the unretired one stays");
	// through the full takeover: the carried block drops, the FRESH orphan appends
	const fresh = baOrphan("orph3ccccccc", 7);
	const sum = takeoverSummary(prev, null, [], fresh, undefined, 2, excluded);
	assert.ok(!sum.includes("## ORPHANED AT FOLD · orph1aaaaaaaa"), "the retired carried orphan is gone from the new summary");
	assert.ok(sum.includes("## ORPHANED AT FOLD · orph2bbbbbbbb"), "the surviving carried orphan stays");
	assert.ok(sum.includes(`${ORPHAN_HEADING_PREFIX}u7 · orph3ccccccc`), "the fresh (unit-bearing) orphan appends");
	// without the exclusion set the carry behaves as before (cap only)
	const noExcl = takeoverSummary(prev, null, [], fresh);
	assert.ok(noExcl.includes("## ORPHANED AT FOLD · orph1aaaaaaaa"), "no exclusion ⇒ both carried blocks stay (within the cap)");
});

/* ── v0.0.25 fork mode — the stub child's turn extraction (parent side) ── */

test("findLastStubTurn: the stub child's BRANCH (fork session file) — keys off the [sam-stub] instruction, the LAST update_unit toolCall, the stop reason up to the next user message", () => {
	const INSTRUCTION = `[sam-stub] Unit 2 closes now (summaryMode=fork). When the stub is ready, call update_unit with it.`;
	// the child's fork: main history (with the LAST close record of unit 2's PENDING id in the re-summary shape) — the extraction only needs the instruction + the toolCall
	const branch: RawEntry[] = [
		{ id: "m1", type: "message", message: { role: "user", content: "do the work" } },
		{ id: "m2", type: "message", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" } },
		{ id: "u1", type: "message", message: { role: "user", content: INSTRUCTION } },
		{
			id: "a1",
			type: "message",
			message: { role: "assistant", content: [{ type: "toolCall", id: "tu1", name: "update_unit", arguments: { stub: "did X; checked Y" } }], stopReason: "toolUse" },
		},
		{
			id: "a2",
			type: "message",
			message: { role: "assistant", content: [{ type: "text", text: "Recorded" }], stopReason: "stop" },
		},
	];
	const t = findLastStubTurn(branch);
	assert.ok(t !== undefined, "the turn is found");
	assert.equal(t!.unitId, 2, "the unit comes from the instruction (NOT from any ledger)");
	assert.equal(t!.instructionId, "u1");
	assert.deepEqual(t!.stubArgs, { stub: "did X; checked Y" }, "the LAST update_unit args; unitId omitted ⇒ absent (the parent mints/assigns)");
	assert.equal(t!.lastAssistantStopReason, "stop");

	// an explicit unitId (a re-summary child that passed it) rides through
	const explicit: RawEntry[] = [...branch.slice(0, 3), {
		id: "a1",
		type: "message",
		message: { role: "assistant", content: [{ type: "toolCall", id: "tu1", name: "update_unit", arguments: { stub: "again", unitId: 2 } }], stopReason: "toolUse" },
	}, {
		id: "a2",
		type: "message",
		message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" },
	}];
	assert.deepEqual(findLastStubTurn(explicit)!.stubArgs, { stub: "again", unitId: 2 });

	// the LAST of several update_unit calls wins
	const twice: RawEntry[] = [...branch.slice(0, 3), {
		id: "b1",
		type: "message",
		message: { role: "assistant", content: [{ type: "toolCall", id: "tu1", name: "update_unit", arguments: { stub: "first" } }], stopReason: "toolUse" },
	}, {
		id: "b2",
		type: "message",
		message: { role: "assistant", content: [{ type: "toolCall", id: "tu2", name: "update_unit", arguments: { stub: "second" } }], stopReason: "toolUse" },
	}];
	assert.equal(findLastStubTurn(twice)!.stubArgs?.stub, "second");

	// a non-update_unit toolCall is transparent; an error stop reason rides through
	const err: RawEntry[] = [...branch.slice(0, 3), {
		id: "e1",
		type: "message",
		message: { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "x" } }], stopReason: "toolUse" },
	}, {
		id: "e2",
		type: "message",
		message: { role: "assistant", content: [{ type: "toolCall", id: "tu1", name: "update_unit", arguments: { stub: "s" } }], stopReason: "error" },
	}];
	const te = findLastStubTurn(err);
	assert.equal(te!.stubArgs?.stub, "s");
	assert.equal(te!.lastAssistantStopReason, "error", "the timeout/error classification reads this");

	// no update_unit at all ⇒ stubArgs undefined (the stub-reply-missing refusal)
	const none: RawEntry[] = [...branch.slice(0, 3), {
		id: "n1",
		type: "message",
		message: { role: "assistant", content: [{ type: "text", text: "I will write it." }], stopReason: "stop" },
	}];
	assert.equal(findLastStubTurn(none)!.stubArgs, undefined);

	// a later user turn (a deadline nudge) does NOT break the scan; a foreign user turn BETWEEN instruction and toolCall does
	const deadline: RawEntry[] = [...branch, { id: "d1", type: "message", message: { role: "user", content: `${AUDIT_DEADLINE_PREFIX} budget` } }];
	assert.ok(findLastStubTurn(deadline) !== undefined, "the deadline nudge is transparent");
	const foreignBetween: RawEntry[] = [
		branch[0], branch[1], branch[2],
		{ id: "f1", type: "message", message: { role: "user", content: "something else" } },
		branch[3],
	];
	const tf = findLastStubTurn(foreignBetween);
	assert.ok(tf !== undefined, "the instruction is still found");
	assert.equal(tf!.stubArgs, undefined, "the scan breaks at the foreign user turn — the update_unit after it is not part of the stub turn");

	// no stub instruction at all (the main line) ⇒ undefined
	assert.equal(findLastStubTurn(branch.slice(0, 2)), undefined);
});

test("pendingSummarySettlementRecord: the weak placeholder settlement — the STUB section + the audit-pending note + the weak retrieval id", () => {
	const rec = pendingSummarySettlementRecord(3, "the child's stub", "/tmp/audit.jsonl");
	assert.equal(rec.unitId, 3);
	assert.equal(rec.sections?.STUB, "the child's stub");
	assert.ok(rec.sections !== undefined && "NOT_YET_VERIFIED_PLACEHOLDER" in rec.sections, "the pending note is a settlement section");
	assert.match(rec.sections.NOT_YET_VERIFIED_PLACEHOLDER, /summary child/i);
	assert.match(rec.sections.NOT_YET_VERIFIED_PLACEHOLDER, /pending/);
	assert.ok(typeof rec.retrievalId === "string" && rec.retrievalId.length > 0);
	assert.ok(typeof rec.ts === "number");
});

test("baseNameOf: the last path segment on any platform (the v0.0.45 Windows fork-path fix)", () => {
	// POSIX (the gate's platform — unchanged behaviour)
	assert.equal(baseNameOf("/home/user/.pi/agent/sessions/--G--Git--/2026-11-17T12-34-56-789Z_019abc.jsonl"), "2026-11-17T12-34-56-789Z_019abc.jsonl");
	assert.equal(baseNameOf("plain.jsonl"), "plain.jsonl");
	// Windows (the measured defect — a "/"-only split returned the WHOLE absolute path)
	const win = "C:\\Users\\Sabrina\\.pi\\agent\\sessions\\--G--Git--\\2026-11-17T12-34-56-789Z_019abc.jsonl";
	assert.equal(baseNameOf(win), "2026-11-17T12-34-56-789Z_019abc.jsonl");
	// mixed separators (Windows paths may legally carry both)
	assert.equal(baseNameOf("C:/a/b\\c.jsonl"), "c.jsonl");
	// no separator at all (total)
	assert.equal(baseNameOf(""), "");
});

/* ── 2026-11-18 (stub pre-checks, Phase D — summary carry) ───────────────── */

test("settlementBlock: the deterministic pre-check positives ride every verdict shape; omitted entirely when empty", () => {
	const positives = "git repos used: /w/a\ncommit c1 exists in repo /w/a\nfile src/x.ts exists in /w/a and /w/b";
	// strong: the block precedes the audit's own sections (the settled Phase D
	// order — verdict + pre-checks + existing audit summary)
	const strong = buildSettlementRecord(1, "/s/fork.jsonl", "f2", "VERIFIED\nFACTS: a=1\nEVIDENCE: MARKER: x", 1234, undefined, positives);
	assert.ok(strong !== undefined);
	const strongBlock = settlementBlock(strong);
	assert.ok(strongBlock.includes(`**PRE-CHECKS (deterministic — no model reasoning involved)**`));
	assert.ok(strongBlock.indexOf(PRECHECKS_SECTION) < strongBlock.indexOf("**FACTS**"), "pre-checks before the audit sections");
	assert.ok(strongBlock.includes("- commit c1 exists in repo /w/a"));
	assert.ok(strongBlock.includes("- file src/x.ts exists in /w/a and /w/b"));
	// 2026-11-19 (layout decision, Paul): strong settlements carry the STUB FIRST
	// — reasoning order: stub's claims, then the positively checked pre-check
	// facts, then the audit's own verdict (same layout for all strong verdicts).
	const strongStub = buildSettlementRecord(6, "/s/fork.jsonl", "f6", "VERIFIED\nFACTS: a=1", 1234, "the strong stub text", positives);
	assert.ok(strongStub !== undefined && strongStub.stub === "the strong stub text", "the stub rides the record");
	const strongStubBlock = settlementBlock(strongStub);
	assert.ok(strongStubBlock.indexOf("**STUB**") > -1, "the STUB section renders for strong verdicts");
	assert.ok(strongStubBlock.indexOf("**STUB**") < strongStubBlock.indexOf(PRECHECKS_SECTION), "stub before pre-checks");
	assert.ok(strongStubBlock.indexOf(PRECHECKS_SECTION) < strongStubBlock.indexOf("**FACTS**"), "pre-checks before the audit sections");
	assert.ok(!strongStub.line.includes("STUB"), "the one-line settlementLine stays byte-stable (no stub)");
	// NYV: after the STUB, before the DELIVERY note
	const nyv = buildSettlementRecord(2, "/s/fork.jsonl", "f3", "NOT-YET-VERIFIED: files: 1/1 present", 1234, "the stub text", positives);
	assert.ok(nyv !== undefined);
	const nyvBlock = settlementBlock(nyv);
	assert.ok(nyvBlock.indexOf(PRECHECKS_SECTION) > nyvBlock.indexOf("**STUB**"), "pre-checks after the stub");
	assert.ok(nyvBlock.indexOf(PRECHECKS_SECTION) < nyvBlock.indexOf("**DELIVERY**"), "pre-checks before the delivery note");
	// audit-failed: after the REASON, before the UNVERIFIED claim line
	const weak = weakSettlementRecord(3, "the stub", ["f1"], "audit failed (spawn)", undefined, "file f1 exists in /w");
	const weakBlock = settlementBlock(weak);
	assert.ok(weakBlock.indexOf(PRECHECKS_SECTION) > weakBlock.indexOf("**REASON**"));
	assert.ok(weakBlock.indexOf(PRECHECKS_SECTION) < weakBlock.indexOf("claims UNVERIFIED"));
	// empty / absent: the section is omitted entirely (confirmed suggestion 3 —
	// legacy records keep their byte-stable shape)
	const bare = buildSettlementRecord(4, "/s/fork.jsonl", "f4", "VERIFIED\nFACTS: a=1", 1234);
	assert.ok(bare !== undefined && !settlementBlock(bare).includes(PRECHECKS_SECTION));
	assert.ok(!settlementBlock(weakSettlementRecord(5, "stub", [], "audit failed (x)")).includes(PRECHECKS_SECTION));
	// the one-line settlementLine stays unchanged (byte-stable contract)
	assert.ok(!strong.line.includes(PRECHECKS_SECTION));
});
