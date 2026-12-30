/**
 * v0.0.52 (2026-11-27) — the pre-checks-only close (auditDepth=none) + the
 * allow-upgrade dial: the pure core of src/closeaudit.ts, src/protocol.ts and
 * src/branchaudit.ts. All functions are total and side-effect free.
 *
 * Run: node --test test/*.test.ts
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
	auditUpgradeAllowed,
	auditCeilingOf,
	DEPTH_RANK,
	auditUpgradeRefusalText,
	CLOSE_AUDIT_DEFER_REASONS,
	closeAuditResultLine,
	canSupersede,
	settlementRung,
	classifyReClose,
} from "../src/closeaudit.ts";
import { settlementLine } from "../src/protocol.ts";
import {
	precheckedRetrievalIdOf,
	precheckedSettlementRecord,
	settlementBlock,
} from "../src/branchaudit.ts";

// ── the allow-upgrade dial ─────────────────────────────────────────────

test("auditUpgradeAllowed: on/off discipline (default on — only 'off' is special)", () => {
	assert.equal(auditUpgradeAllowed({}), true, "unset ⇒ on");
	assert.equal(auditUpgradeAllowed({ SAM_AUDIT_ALLOW_UPGRADE: "off" }), false);
	assert.equal(auditUpgradeAllowed({ SAM_AUDIT_ALLOW_UPGRADE: "on" }), true);
});

test("auditCeilingOf: the effective setting resolved to a concrete rung", () => {
	assert.equal(auditCeilingOf({ SAM_AUDIT_DEPTH: "none" }), "none");
	assert.equal(auditCeilingOf({ SAM_AUDIT_DEPTH: "auto" }), "medium", "auto ⇒ calm default (medium)");
	assert.equal(auditCeilingOf({ SAM_AUDIT_DEPTH: "auto", SAM_AUDIT_CALM_DEPTH: "light" }), "light");
	assert.equal(auditCeilingOf({ SAM_AUDIT_DEPTH: "auto", SAM_AUDIT_BAND_DEPTH: "full" }), "full", "v0.0.64: auto ceiling is the higher of calm and band");
	assert.equal(auditCeilingOf({ SAM_AUDIT_DEPTH: "auto", SAM_AUDIT_CALM_DEPTH: "full", SAM_AUDIT_BAND_DEPTH: "medium" }), "full", "calm above band ⇒ calm");
	assert.equal(auditCeilingOf({ SAM_AUDIT_DEPTH: "light" }), "light");
	assert.equal(auditCeilingOf({ SAM_AUDIT_DEPTH: "full" }), "full");
	assert.equal(auditCeilingOf({}), "medium", "the default setting (auto + medium calm)");
});

test("DEPTH_RANK: the ordered rung (none < light < medium < full)", () => {
	assert.ok(DEPTH_RANK.none < DEPTH_RANK.light);
	assert.ok(DEPTH_RANK.light < DEPTH_RANK.medium);
	assert.ok(DEPTH_RANK.medium < DEPTH_RANK.full);
});

test("auditUpgradeRefusalText: the over-ceiling refusal line (pin)", () => {
	assert.equal(
		auditUpgradeRefusalText("none", "light"),
		"close_unit refused (audit upgrade not allowed): requested depth 'light' is above the configured audit depth (no model audit (auditDepth=none)) and SAM_AUDIT_ALLOW_UPGRADE is off. Nothing was recorded; call close_unit again without the depth argument to settle at the setting.",
	);
	assert.equal(
		auditUpgradeRefusalText("light", "full"),
		"close_unit refused (audit upgrade not allowed): requested depth 'full' is above the configured audit depth (depth 'light') and SAM_AUDIT_ALLOW_UPGRADE is off. Nothing was recorded; call close_unit again without the depth argument to settle at the setting.",
	);
});

test("CLOSE_AUDIT_DEFER_REASONS: 'precheck-failed' is a defer reason", () => {
	assert.ok(CLOSE_AUDIT_DEFER_REASONS.includes("precheck-failed"));
});

// ── the deterministic settlement (branchaudit) ─────────────────────────

test("precheckedRetrievalIdOf: deterministic, 12 hex, unit/stub-sensitive", () => {
	const a = precheckedRetrievalIdOf(7, "the stub text");
	const b = precheckedRetrievalIdOf(7, "the stub text");
	const c = precheckedRetrievalIdOf(8, "the stub text");
	const d = precheckedRetrievalIdOf(7, "different stub");
	assert.equal(a, b, "stable for the same unit + stub");
	assert.match(a, /^[0-9a-f]{12}$/);
	assert.notEqual(a, c, "unit-sensitive");
	assert.notEqual(a, d, "stub-sensitive");
});

test("precheckedSettlementRecord: the deterministic PRE-CHECKED settlement (pin)", () => {
	const r = precheckedSettlementRecord(42, "- the stub line", "repos used: /workspace", 1700000000000);
	assert.equal(r.verdict, "PRE-CHECKED");
	assert.equal(r.auditFile, "", "no auditor reply exists");
	assert.equal(r.replyId, null);
	assert.equal(r.parsedClean, true);
	assert.equal(r.sections["STUB"], "- the stub line");
	assert.ok(r.sections["PRE-CHECKS"], "the pre-checks block rides when present");
	assert.equal(r.line, `${r.retrievalId} PRE-CHECKED: - the stub line — pre-checks only (no model audit); unmarked claims: verify before acting`);
	const bare = precheckedSettlementRecord(43, "- the stub");
	assert.ok(!("PRE-CHECKS" in bare.sections), "no pre-checks block when absent");
	assert.equal(bare.line, `${bare.retrievalId} PRE-CHECKED: - the stub — pre-checks only (no model audit); unmarked claims: verify before acting`);
});

test("settlementLine: the PRE-CHECKED line form (pin)", () => {
	assert.equal(
		settlementLine("abcdef123456", "PRE-CHECKED", { STUB: "- a finding" }),
		"abcdef123456 PRE-CHECKED: - a finding — pre-checks only (no model audit); unmarked claims: verify before acting",
	);
});

test("settlementBlock: the PRE-CHECKED heading + sections (pin)", () => {
	const r = precheckedSettlementRecord(5, "- a finding", "repos used: /workspace", 1);
	const block = settlementBlock(r);
	assert.ok(block.startsWith("## u5 — PRE-CHECKED (pre-checks only) · " + r.retrievalId), `heading: ${block.split("\n")[0]}`);
	assert.ok(block.includes("**STUB**"));
	assert.ok(block.includes("PRE-CHECKS (deterministic — no model reasoning involved)"));
	assert.ok(block.includes("claims: verify before acting"));
});

// ── the close RESULT line ──────────────────────────────────────────────

test("closeAuditResultLine: the preChecked form, upgrade affordance (pin; 2026-11-30 rework wording)", () => {
	const line = closeAuditResultLine({
		unitId: 11,
		form: "preChecked",
		retrievalId: "abcdef123456",
		found: 3,
		notFound: 0,
		noHigherSettle: false,
		stubLines: 2,
		stubChars: 55,
	});
	assert.equal(
		line,
		"Unit 11 closed — pre-checked (no model audit, auditDepth=none): pre-checks: 3 reference(s) found; no other files or commits could cheaply be found — filename-like strings in the stub may have gone undetected, or be false-positives (not actual files/commits); existence checks only (no semantic verification) (abcdef123456). To upgrade, call close_unit again with the same stub and depth: 'light' (delivery check), 'medium' (quick check) or 'full' (thorough) (or run /sam reaudit 11). — stub: 2 lines · 55 chars",
	);
});

test("closeAuditResultLine: preChecked with not-found refs + no-higher-settle tail (pin; 2026-11-30 rework wording)", () => {
	const line = closeAuditResultLine({
		unitId: 12,
		form: "preChecked",
		retrievalId: "abcdef123456",
		found: 1,
		notFound: 2,
		noHigherSettle: true,
		stubLines: 1,
		stubChars: 30,
	});
	assert.equal(
		line,
		"Unit 12 closed — pre-checked (no model audit, auditDepth=none): pre-checks: 1 reference(s) found, 2 not found cheaply; no other files or commits could cheaply be found — filename-like strings in the stub may have gone undetected, or be false-positives (not actual files/commits); existence checks only (no semantic verification) (abcdef123456). No higher settle is possible while SAM_AUDIT_ALLOW_UPGRADE is off — lift the setting to re-audit unit 12. — stub: 1 line · 30 chars",
	);
});

test("closeAuditResultLine: preChecked when nothing was found (pin; 2026-11-30 — a no-output run is the UNVERIFIED form, not preChecked)", () => {
	const line = closeAuditResultLine({
		unitId: 13,
		form: "preChecked",
		retrievalId: "abcdef123456",
		found: 0,
		notFound: 4,
		noHigherSettle: false,
		stubLines: 1,
		stubChars: 10,
	});
	assert.equal(
		line,
		"Unit 13 closed — pre-checked (no model audit, auditDepth=none): no files or commits could cheaply be found — filename-like strings in the stub may have gone undetected, or be false-positives (not actual files/commits); existence checks only (no semantic verification) (abcdef123456). To upgrade, call close_unit again with the same stub and depth: 'light' (delivery check), 'medium' (quick check) or 'full' (thorough) (or run /sam reaudit 13). — stub: 1 line · 10 chars",
	);
});

// ── the rung + supersede semantics ─────────────────────────────────────

test("settlementRung: PRE-CHECKED is rung 0 (below NOT-YET-VERIFIED)", () => {
	assert.equal(settlementRung("PRE-CHECKED"), 0);
	assert.ok(settlementRung("PRE-CHECKED") < settlementRung("NOT-YET-VERIFIED"));
});

test("canSupersede: any model settlement supersedes PRE-CHECKED; never the other way", () => {
	assert.ok(canSupersede("PRE-CHECKED", "UNVERIFIED-AUDIT-FAILED"), "NYV supersedes PRE-CHECKED");
	assert.ok(canSupersede("PRE-CHECKED", "MEDIUM"));
	assert.ok(canSupersede("PRE-CHECKED", "STRONG"));
	assert.ok(!canSupersede("PRE-CHECKED", "PRE-CHECKED"), "same rung — no re-settle");
	assert.ok(!canSupersede("UNVERIFIED-AUDIT-FAILED", "PRE-CHECKED"), "no downgrade");
	assert.ok(!canSupersede("MEDIUM", "PRE-CHECKED"));
});

test("classifyReClose: a PRE-CHECKED unit is upgradeable (re-audit target)", () => {
	const view = { lastCloseUnitId: 20 as const, lastCloseStub: "- stub", lastCloseSettled: true, lastSettlementStrength: "PRE-CHECKED" as const, nextUnitId: 21 };
	assert.equal(classifyReClose(view, "- stub"), "re-audit", "the pre-checked settlement is an upgrade target (rung 0), same stub");
	const strong = { ...view, lastSettlementStrength: "STRONG" as const };
	assert.equal(classifyReClose(strong, "- stub"), "new-unit", "STRONG is final — a new unit instead");
});
