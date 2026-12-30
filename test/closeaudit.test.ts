/**
 * v4 close-audit pure core (src/closeaudit.ts) — the S2 gate (v4-plan §5).
 * All functions are total and side-effect free; the spawn itself is glue
 * (index.ts) with an injectable runner (the handler matrix is
 * test/close-audit.test.ts, no real process in any suite).
 *
 * Run: node --test test/*.test.ts
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
	CLOSE_AUDIT_DEFER_REASONS,
	closeRecordForUnit,
	stripIncompatibleArgs,
	prepareChildArgs,
	auditChildArgs,
	replayToolLoadout, // v0.0.54: the KV-cold fork fix (the parent loadout pin)
	parseGlobalCompactionEnabled,
	parseArmMarker,
	shouldRestoreCompaction,
	D10A_ARM_MARKER,
	parsePrepareHandoffLine,
	parsePrepareHandoff,
	childDiagnosticDetail, // v0.0.14: D9-hatch diagnostic detail (4 KB cap)
	AUDIT_DIAGNOSTIC_CAP_CHARS,
	auditTimeoutMs,
	auditTimeoutMsForDepth, // v0.0.14: per-depth hard budgets
	calmAuditDepthOf, // v0.0.14: the calm-zone level (SAM_AUDIT_CALM_DEPTH)
	bandAuditDepthOf, // v0.0.64: the band-zone level (SAM_AUDIT_BAND_DEPTH)
	auditStreamModeOf, // json-stream--audit: the audit report channel (SAM_AUDIT_STREAM)
	SAM_AUDIT_TIMEOUT_DEFAULT_MS,
	SAM_AUDIT_TIMEOUT_MAX_MS,
	classifyReClose,
	closeAuditResultLine,
	stubLineCount,
	stubCharCount,
	lineIsAuditFork,
	settledUnitIds,
	lastCloseRecord,
	autoAuditDepth,
	auditDepthOf,
	closeAuditDecision,
	missingAuditReplyClass,
	settlementRung,
	strengthRung,
	canSupersede,
	classifyReCloseStubless, // v0.0.25: the stubless D5 arm (re-summary)
	lineIsChildSession, // v0.0.25 (F7): the generalized child-session guard
	lineIsStubFork, // v0.0.25: the stub child's side-branch identity
	isStubInstructionEntry, // v0.0.25: the child instruction shape (P3-safe)
	stubInstructionUnitId, // v0.0.25: the instructed unit id
	resolvedStubFor, // v0.0.25: the latest-wins resolved stub
	latestSettlementFor, // v0.0.25: the latest settlement (placeholder guard)
	stubStageRefusalText, // v0.0.25: the F4 refusal line
	STUB_STAGE_REASONS, // v0.0.25: the stub-stage reasons (v0.0.26: + stub-update-unavailable)
} from "../src/closeaudit.ts";
import { ladderFor } from "../src/governor.ts";

/* ── D8 depth decision (single derivation — 2026-10-03 decision-in-ledger) ── */

test("closeAuditDecision: ONE derivation of zone + depth + tokens (auto dial), so the recorded number IS the used number", () => {
	const ladder = ladderFor(131072, null)!; // W=131072 R=16384 → watch line 98304
	const ctxCal = { getContextUsage: () => ({ tokens: 90_000, contextWindow: 131072 }) };
	const dec = closeAuditDecision(ladder, ctxCal as never);
	assert.equal(dec.ctxTokens, 90_000, "the exact tokens the ruler read are returned");
	assert.equal(dec.zone, "calm");
	assert.equal(dec.depth, "medium", "auto dial: calm (below band) ⇒ medium — the routine close (2026-10-17)");

	const ctxWatch = { getContextUsage: () => ({ tokens: 100_000, contextWindow: 131072 }) };
	assert.equal(closeAuditDecision(ladder, ctxWatch as never).depth, "light", "auto dial: watch ⇒ light");
	assert.equal(closeAuditDecision(ladder, ctxWatch as never).zone, "watch");

	// unavailable tokens / no ruler ⇒ the below-band default MEDIUM (R6 2026-10-17:
	// auto never dispatches full — full is explicit-only; the fail-safe direction is
	// never a silent LIGHT — the light rung needs a MEASURED band)
	const ctxNull = { getContextUsage: () => ({ tokens: null, contextWindow: 131072 }) };
	assert.equal(closeAuditDecision(ladder, ctxNull as never).depth, "medium");
	assert.equal(closeAuditDecision(ladder, ctxNull as never).ctxTokens, null);
	// no getContextUsage at all (older pi shapes) ⇒ the same below-band default
	assert.equal(closeAuditDecision(ladder, {} as never).depth, "medium");
	// no ladder (the ruler is unreadable) ⇒ the same below-band default
	assert.equal(closeAuditDecision(null, ctxWatch as never).depth, "medium");
});

test("closeAuditDecision: the env dial ALWAYS wins over the auto zone (and the tokens still ride the record)", () => {
	const ladder = ladderFor(131072, null)!;
	const ctxWatch = { getContextUsage: () => ({ tokens: 100_000, contextWindow: 131072 }) };
	const ctxCal = { getContextUsage: () => ({ tokens: 90_000, contextWindow: 131072 }) };
	assert.equal(closeAuditDecision(ladder, ctxCal as never, { SAM_AUDIT_DEPTH: "light" }).depth, "light", "dial light beats calm zone");
	assert.equal(closeAuditDecision(ladder, ctxWatch as never, { SAM_AUDIT_DEPTH: "full" }).depth, "full", "dial full beats watch zone");
	assert.equal(closeAuditDecision(ladder, ctxCal as never, { SAM_AUDIT_DEPTH: "medium" }).depth, "medium", "dial medium beats calm zone (explicit, not auto)");
	assert.equal(auditDepthOf({ SAM_AUDIT_DEPTH: "medium" }), "medium", "auditDepthOf accepts the medium rung");
	assert.equal(auditDepthOf({ SAM_AUDIT_DEPTH: "bogus" }), "auto", "an unknown dial value stays auto (the validator rejects it)");
	// the dial case still records the tokens the zone WAS computed from
	assert.equal(closeAuditDecision(ladder, ctxCal as never, { SAM_AUDIT_DEPTH: "light" }).ctxTokens, 90_000);
});

test("closeAuditDecision: the F-14 u1 shape — a ruler that DROPS the close turn's output (input+cacheRead) lands calm; the totalTokens ruler lands light — both at the measured 65,536 geometry", () => {
	const W = 65_536, R = 16_384;
	const ladder = ladderFor(W, null)!;
	const watchLine = W - 2 * R; // 32768
	// F-14 u1 close turn (measured, banked run of 2026-10-03): input=49 output=1359 cacheRead=32627
	const narrow = 49 + 32_627; // old harness ruler (in+cr): 32676 — 92 UNDER the line
	const total = 49 + 1_359 + 32_627; // totalTokens: 34035 — 1267 OVER the line
	assert.equal(narrow, total - 1_359, "premise: the whole gap is the close turn's 1,359 output tokens");
	assert.equal(closeAuditDecision(ladder, { getContextUsage: () => ({ tokens: narrow, contextWindow: W }) } as never).zone, "calm", "narrow ruler ⇒ calm ⇒ medium (below band) — the F-14 u1 shape, re-rung 2026-10-17");
	assert.equal(closeAuditDecision(ladder, { getContextUsage: () => ({ tokens: total, contextWindow: W }) } as never).zone, "watch", "totalTokens ruler ⇒ watch ⇒ light-legal (what the extension dispatched)");
});


test("stripIncompatibleArgs: drops session/mode/print flags (and their values), keeps model/provider/extensions", () => {
	const out = stripIncompatibleArgs([
		"--model", "qwen38-gsq-rco-kv",
		"--mode", "rpc",
		"-e", "slow-qube",
		"---custom",
	]);
	// note: "---custom" is NOT in the strip list → passes through (total unknown-flag rule)
	assert.deepEqual(out, ["--model", "qwen38-gsq-rco-kv", "-e", "slow-qube", "---custom"]);
});

test("stripIncompatibleArgs: --session-id (walk parent argv) is dropped WITH its value — the S9-measured collision (pi: --session-id cannot be combined with --session)", () => {
	const out = stripIncompatibleArgs(["--provider", "p1mock", "--session-id", "some-id", "--session", "/x/main.jsonl", "-p", "prompt text", "--offline"]);
	assert.deepEqual(out, ["--provider", "p1mock", "--offline"]);
});



test("stripIncompatibleArgs: value-required flags consume their value; booleans drop alone (pi 0.87.1 cli/args.ts grammar)", () => {
	const out = stripIncompatibleArgs([
		"-p", "a prompt",
		"--mode", "-weird",
		"--resume",
		"--session", "x",
		"--fork", "f",
		"--name", "n",
		"-c",
		"--model", "m",
	]);
	assert.deepEqual(out, ["--model", "m"]);
});

test("stripIncompatibleArgs: -p value rule is pi's exact rule (no '@'/single-dash value taken; triple-dash excepted)", () => {
	assert.deepEqual(stripIncompatibleArgs(["-p", "-x", "--model", "m"]), ["-x", "--model", "m"]);
	assert.deepEqual(stripIncompatibleArgs(["-p", "@file", "--model", "m"]), ["@file", "--model", "m"]);
	assert.deepEqual(stripIncompatibleArgs(["-p", "---x", "--model", "m"]), ["--model", "m"]); // pi takes this as the message
	assert.deepEqual(stripIncompatibleArgs(["--print", "hi", "--model", "m"]), ["--model", "m"]);
});

test("prepareChildArgs: [cli, ...stripped, --session \u003cmainFile\u003e, -p, /sam-prepare-audit N] (D1: the MAIN session pin is mandatory; 2026-10-16: the internal command replaced the user-facing /sam audit)", () => {
	const out = prepareChildArgs("/pi/cli.js", ["--mode", "rpc", "-p", "old", "--model", "m"], "/sessions/main.jsonl", 3);
	assert.deepEqual(out, ["/pi/cli.js", "--model", "m", "--session", "/sessions/main.jsonl", "-p", "/sam-prepare-audit 3"]);
	// an inherited --session is incompatible (stripped with its value) — the main-file pin is the one that lands
	const b = prepareChildArgs("/pi/cli.js", ["--session", "foreign"], "/sessions/main.jsonl", 3);
	assert.deepEqual(b, ["/pi/cli.js", "--session", "/sessions/main.jsonl", "-p", "/sam-prepare-audit 3"]);
});

test("closeRecordForUnit: the unit's own committed close record (stub-identity-free; the /sam reaudit key)", () => {
	const branch = [
		{ id: "u1", kind: "message", message: { role: "user", content: "work" } },
		{ id: "c1", kind: "custom", customType: "sam", data: { v: 1, kind: "close", unitId: 1, stub: "did A", toolCallId: "tcA" } },
		{ id: "c2", kind: "custom", customType: "sam", data: { v: 1, kind: "close", unitId: 2, stub: "did B", toolCallId: "tcB" } },
		{ id: "c1b", kind: "custom", customType: "sam", data: { v: 1, kind: "close", unitId: 1, stub: "did A", toolCallId: "tcA2" } },
	];
	assert.deepEqual(closeRecordForUnit(branch, 2), { unitId: 2, stub: "did B", toolCallId: "tcB", index: 2 });
	// the NEWEST record of a re-issued unit wins
	assert.deepEqual(closeRecordForUnit(branch, 1), { unitId: 1, stub: "did A", toolCallId: "tcA2", index: 3 });
	assert.equal(closeRecordForUnit(branch, 9), undefined);
	// a record missing its toolCallId is not a usable close record
	const bad = [{ id: "x", kind: "custom", customType: "sam", data: { v: 1, kind: "close", unitId: 7, stub: "no call id" } }];
	assert.equal(closeRecordForUnit(bad, 7), undefined);
});

test("auditChildArgs: pins --session <forkFile> (the strongest pin; added only when absent) and -p last", () => {
	const a = auditChildArgs("/cli", ["--model", "m"], "/sessions/fork.jsonl", "INSTR");
	assert.deepEqual(a, ["/cli", "--model", "m", "--session", "/sessions/fork.jsonl", "-p", "INSTR"]);
	const b = auditChildArgs("/cli", ["--session", "already"], "/sessions/fork.jsonl", "INSTR");
	// an inherited --session is INCOMPATIBLE (stripped with its value) — the fork file pin is always the one that lands
	assert.deepEqual(b, ["/cli", "--session", "/sessions/fork.jsonl", "-p", "INSTR"]);
});

test("auditChildArgs v0.0.46: modelRef pins --model <provider>/<id> (the Windows model-auth fix); undefined/empty keep the pre-fix argv; an inherited --model/--provider pair is replaced by the pin", () => {
	const a = auditChildArgs("/cli", [], "/sessions/fork.jsonl", "INSTR", "strata/qwen3");
	assert.deepEqual(a, ["/cli", "--session", "/sessions/fork.jsonl", "--model", "strata/qwen3", "-p", "INSTR"]);
	// fail-open: no modelRef ⇒ the pre-0.0.46 argv (an inherited --model stays)
	const b = auditChildArgs("/cli", ["--model", "m"], "/sessions/fork.jsonl", "INSTR");
	assert.deepEqual(b, ["/cli", "--model", "m", "--session", "/sessions/fork.jsonl", "-p", "INSTR"]);
	// an empty modelRef is treated as absent
	const c = auditChildArgs("/cli", [], "/sessions/fork.jsonl", "INSTR", "");
	assert.deepEqual(c, ["/cli", "--session", "/sessions/fork.jsonl", "-p", "INSTR"]);
	// the pin WINS: an inherited --provider/--model pair is dropped (flag + value) and replaced
	const d = auditChildArgs("/cli", ["--provider", "p", "--model", "old"], "/sessions/fork.jsonl", "INSTR", "strata/qwen3");
	assert.deepEqual(d, ["/cli", "--session", "/sessions/fork.jsonl", "--model", "strata/qwen3", "-p", "INSTR"]);
});

/* ── handoff parse (the stdout capture channel) ──────────────────────────── */

const HANDOFF = {
	"sam-branch-prepare": {
		unitId: 1,
		forkFile: "/sessions/fork.jsonl",
		forkSessionId: "fork-01",
		instruction: "[sam-audit] Unit 1 was just closed.",
	},
};

test("handoff: the plain JSON line parses (rep-0/rep-3 capture channel)", () => {
	const h = parsePrepareHandoffLine(JSON.stringify(HANDOFF));
	assert.deepEqual(h, HANDOFF["sam-branch-prepare"]);
});

test("handoff: the RPC-wrapped form (JSON in .message) parses too (walk v3 / live-e-shape)", () => {
	const wrapped = { type: "extension_ui_request", message: JSON.stringify(HANDOFF) };
	const h = parsePrepareHandoffLine(JSON.stringify(wrapped));
	assert.deepEqual(h, HANDOFF["sam-branch-prepare"]);
});

test("handoff: garbage / wrong-key lines → undefined (total)", () => {
	assert.equal(parsePrepareHandoffLine("not json"), undefined);
	assert.equal(parsePrepareHandoffLine(JSON.stringify({ other: 1 })), undefined);
	assert.equal(parsePrepareHandoffLine(JSON.stringify({ "sam-branch-prepare": { unitId: 1 } })), undefined);
});

test("handoff: a multi-line stream finds the handoff line", () => {
	const stream = "boot log\n" + JSON.stringify(HANDOFF) + "\ntrailing\n";
	assert.deepEqual(parsePrepareHandoff(stream), HANDOFF["sam-branch-prepare"]);
});

test("handoff: forkEntryCount rides the handoff (v0.0.30 — fresh child calls only)", () => {
	const withCount = {
		"sam-branch-prepare": { ...HANDOFF["sam-branch-prepare"], forkEntryCount: 42 },
	};
	const h = parsePrepareHandoffLine(JSON.stringify(withCount));
	assert.ok(h);
	assert.equal(h.forkEntryCount, 42);
	// an old-build handoff (no field) still parses — the caller falls back
	// to the pre-fix count (belt + braces)
	const hOld = parsePrepareHandoffLine(JSON.stringify(HANDOFF));
	assert.ok(hOld);
	assert.equal(hOld.forkEntryCount, undefined);
});

/* ── timeout dial ────────────────────────────────────────────────────────── */

test("auditTimeoutMs: unset ⇒ 8-minute default (D3)", () => {
	assert.equal(auditTimeoutMs({}), SAM_AUDIT_TIMEOUT_DEFAULT_MS);
	assert.equal(auditTimeoutMs({ SAM_AUDIT_TIMEOUT_MS: "" }), SAM_AUDIT_TIMEOUT_DEFAULT_MS);
	assert.equal(auditTimeoutMs({ SAM_AUDIT_TIMEOUT_MS: "not-a-number" }), SAM_AUDIT_TIMEOUT_DEFAULT_MS);
	assert.equal(auditTimeoutMs({ SAM_AUDIT_TIMEOUT_MS: "0" }), SAM_AUDIT_TIMEOUT_DEFAULT_MS);
	assert.equal(auditTimeoutMs({ SAM_AUDIT_TIMEOUT_MS: "-5" }), SAM_AUDIT_TIMEOUT_DEFAULT_MS);
});

test("auditTimeoutMs: a valid value wins; absurd values are capped, never infinite", () => {
	assert.equal(auditTimeoutMs({ SAM_AUDIT_TIMEOUT_MS: "90000" }), 90_000);
	assert.equal(auditTimeoutMs({ SAM_AUDIT_TIMEOUT_MS: "999999999999" }), SAM_AUDIT_TIMEOUT_MAX_MS);
});

/* ── v0.0.14: the calm-zone level (setting) + the per-depth hard budgets ── */

test("calmAuditDepthOf: the below-band auto level as a SETTING (SAM_AUDIT_CALM_DEPTH — medium default, garbage ⇒ medium)", () => {
	assert.equal(calmAuditDepthOf({}), "medium", "unset ⇒ medium (the default — unchanged behaviour)");
	assert.equal(calmAuditDepthOf({ SAM_AUDIT_CALM_DEPTH: "medium" }), "medium");
	assert.equal(calmAuditDepthOf({ SAM_AUDIT_CALM_DEPTH: "full" }), "full");
	assert.equal(calmAuditDepthOf({ SAM_AUDIT_CALM_DEPTH: "" }), "medium", "blank ⇒ fail-safe medium");
	assert.equal(calmAuditDepthOf({ SAM_AUDIT_CALM_DEPTH: "light" }), "light", "v0.0.44: light is a valid calm value (the user can set light in two places)");
	assert.equal(calmAuditDepthOf({ SAM_AUDIT_CALM_DEPTH: "bogus" }), "medium", "garbage ⇒ fail-safe medium");
});

test("auditStreamModeOf: the audit report channel as a SETTING (SAM_AUDIT_STREAM — json default, file ⇒ fork-file only, garbage ⇒ json)", () => {
	assert.equal(auditStreamModeOf({}), "json", "unset ⇒ json (the branch default)");
	assert.equal(auditStreamModeOf({ SAM_AUDIT_STREAM: "json" }), "json");
	assert.equal(auditStreamModeOf({ SAM_AUDIT_STREAM: "file" }), "file");
	assert.equal(auditStreamModeOf({ SAM_AUDIT_STREAM: "" }), "json", "blank ⇒ fail-safe json");
	assert.equal(auditStreamModeOf({ SAM_AUDIT_STREAM: "bogus" }), "json", "garbage ⇒ fail-safe json");
});

test("autoAuditDepth: below the band the calm-zone level applies; the band rung stays light; the depth dial still wins outright", () => {
	assert.equal(autoAuditDepth({}, "calm"), "medium");
	assert.equal(autoAuditDepth({ SAM_AUDIT_CALM_DEPTH: "full" }, "calm"), "full", "the setting raises the below-band rung");
	assert.equal(autoAuditDepth({ SAM_AUDIT_CALM_DEPTH: "light" }, "calm"), "light", "v0.0.44: the setting lowers the below-band rung");
	assert.equal(autoAuditDepth({}, "watch"), "light", "the band rung is unaffected by the calm setting");
	assert.equal(autoAuditDepth({ SAM_AUDIT_CALM_DEPTH: "full" }, "action"), "light", "the band rung is unaffected by the calm setting (action included)");
	assert.equal(autoAuditDepth({ SAM_AUDIT_DEPTH: "full" }, "calm"), "full", "the depth dial wins outright");
	assert.equal(autoAuditDepth({ SAM_AUDIT_DEPTH: "medium" }, "watch"), "medium", "the depth dial wins outright (even above the band)");
});

test("bandAuditDepthOf: the near-fold-line auto level as a SETTING (SAM_AUDIT_BAND_DEPTH — light default, garbage ⇒ light)", () => {
	assert.equal(bandAuditDepthOf({}), "light", "unset ⇒ light (the band contract — unchanged behaviour)");
	assert.equal(bandAuditDepthOf({ SAM_AUDIT_BAND_DEPTH: "light" }), "light");
	assert.equal(bandAuditDepthOf({ SAM_AUDIT_BAND_DEPTH: "medium" }), "medium");
	assert.equal(bandAuditDepthOf({ SAM_AUDIT_BAND_DEPTH: "full" }), "full");
	assert.equal(bandAuditDepthOf({ SAM_AUDIT_BAND_DEPTH: "" }), "light", "blank ⇒ fail-safe light");
	assert.equal(bandAuditDepthOf({ SAM_AUDIT_BAND_DEPTH: "bogus" }), "light", "garbage ⇒ fail-safe light");
});

test("autoAuditDepth (v0.0.64): the band level is settable — medium/full at the watch line and action, calm unchanged", () => {
	assert.equal(autoAuditDepth({ SAM_AUDIT_BAND_DEPTH: "medium" }, "watch"), "medium");
	assert.equal(autoAuditDepth({ SAM_AUDIT_BAND_DEPTH: "medium" }, "action"), "medium", "action included");
	assert.equal(autoAuditDepth({ SAM_AUDIT_BAND_DEPTH: "full" }, "watch"), "full");
	assert.equal(autoAuditDepth({ SAM_AUDIT_BAND_DEPTH: "medium" }, "calm"), "medium", "the band setting never reaches below the band");
	assert.equal(autoAuditDepth({ SAM_AUDIT_BAND_DEPTH: "full", SAM_AUDIT_CALM_DEPTH: "full" }, "watch"), "full", "full calm + full band");
	assert.equal(autoAuditDepth({ SAM_AUDIT_DEPTH: "light" }, "watch"), "light", "the depth dial still wins outright");
});

test("auditTimeoutMsForDepth: the per-depth dials (SAM_AUDIT_TIMEOUT_MEDIUM_MS / _FULL_MS) fall back to the SHARED dial (and its fail-safe); light keeps the shared budget", () => {
	assert.equal(auditTimeoutMsForDepth("medium", {}), SAM_AUDIT_TIMEOUT_DEFAULT_MS, "nothing set ⇒ the shared 8-min default");
	assert.equal(auditTimeoutMsForDepth("full", {}), SAM_AUDIT_TIMEOUT_DEFAULT_MS);
	assert.equal(auditTimeoutMsForDepth("light", { SAM_AUDIT_TIMEOUT_MEDIUM_MS: "60000" }), SAM_AUDIT_TIMEOUT_DEFAULT_MS, "the medium dial never reaches light");
	assert.equal(auditTimeoutMsForDepth("medium", { SAM_AUDIT_TIMEOUT_MEDIUM_MS: "300000" }), 300_000, "the medium dial sets medium");
	assert.equal(auditTimeoutMsForDepth("full", { SAM_AUDIT_TIMEOUT_FULL_MS: "1200000" }), 1_200_000, "the full dial sets full");
	assert.equal(auditTimeoutMsForDepth("full", { SAM_AUDIT_TIMEOUT_MEDIUM_MS: "300000", SAM_AUDIT_TIMEOUT_MS: "900000" }), 900_000, "no full dial ⇒ the shared (re-dialed) value");
	assert.equal(auditTimeoutMsForDepth("medium", { SAM_AUDIT_TIMEOUT_MEDIUM_MS: "garbage" }), SAM_AUDIT_TIMEOUT_DEFAULT_MS, "garbage ⇒ back to the shared value");
	assert.equal(auditTimeoutMsForDepth("medium", { SAM_AUDIT_TIMEOUT_MEDIUM_MS: "-5" }), SAM_AUDIT_TIMEOUT_DEFAULT_MS, "non-positive ⇒ back to the shared value");
	assert.equal(auditTimeoutMsForDepth("medium", { SAM_AUDIT_TIMEOUT_MEDIUM_MS: "999999999999" }), SAM_AUDIT_TIMEOUT_MAX_MS, "absurd values are capped, never infinite");
});

test("closeAuditResultLine: the (depth override: X) mark rides the line when the model set an explicit depth (request A, v0.0.14)", () => {
	assert.equal(
		closeAuditResultLine({ unitId: 9, form: "verified", retrievalId: "abcd1234ef56", stubLines: 2, stubChars: 90, overrideHint: "(depth override: full)" }),
		"Unit 9 closed (depth override: full) — audit VERIFIED (abcd1234ef56) — stub: 2 lines · 90 chars",
	);
	assert.equal(
		closeAuditResultLine({ unitId: 9, form: "plausible", note: "", retrievalId: "abcd1234ef56", stubLines: 2, stubChars: 90, overrideHint: "(depth override: light)" }),
		"Unit 9 closed (depth override: light) — audit PLAUSIBLE (abcd1234ef56). No contradiction observed on the quick check; cheaply checkable claims are verified, the rest stand plausibility-level (plausible: markers). To upgrade to a full audit, call close_unit again with the same stub and depth: 'full' (or run /sam reaudit 9). — stub: 2 lines · 90 chars",
	);
	assert.equal(
		closeAuditResultLine({ unitId: 9, form: "unverifiedAuditFailed", reason: "audit-timeout", why: "the audit child outlived its budget", stubLines: 1, stubChars: 12, overrideHint: "(depth override: full)" }),
		"Unit 9 closed (depth override: full) — audit UNVERIFIED (audit-failed: the audit child outlived its budget; audit-timeout). The close and its summary are committed — the summary is UNVERIFIED: verify its claims before acting. To re-audit, call close_unit again with the same stub — depth: 'full' (thorough), 'medium' (quick check), or 'light' (settle cheaply) (or run /sam reaudit 9). — stub: 1 line · 12 chars",
	);
	assert.ok(
		!closeAuditResultLine({ unitId: 9, form: "verified", retrievalId: "abcd1234ef56", stubLines: 2, stubChars: 90 }).includes("depth override"),
		"no mark when the model set no explicit depth",
	);
});

/* ── the D5 re-audit discriminator ───────────────────────────────────────── */

test("classifyReClose: no last close ⇒ new-unit", () => {
	assert.equal(classifyReClose({ lastCloseUnitId: null, lastCloseStub: "", lastCloseSettled: false, nextUnitId: 1 }, "stub"), "new-unit");
});

test("classifyReClose: committed-unsettled + SAME stub ⇒ re-audit (D5)", () => {
	assert.equal(
		classifyReClose({ lastCloseUnitId: 1, lastCloseStub: "the stub", lastCloseSettled: false, nextUnitId: 2 }, "  the stub "),
		"re-audit",
	);
});

test("classifyReClose: settled OR different stub ⇒ new-unit (the no-work guard then decides)", () => {
	assert.equal(classifyReClose({ lastCloseUnitId: 1, lastCloseStub: "a", lastCloseSettled: true, nextUnitId: 2 }, "a"), "new-unit");
	assert.equal(classifyReClose({ lastCloseUnitId: 1, lastCloseStub: "a", lastCloseSettled: false, nextUnitId: 2 }, "b"), "new-unit");
});

test("classifyReClose: MEDIUM AUDIT TIER (2026-10-17) — a settled WEAK or MEDIUM unit + SAME stub ⇒ re-audit (the upgrade lever); STRONG is final", () => {
	assert.equal(
		classifyReClose({ lastCloseUnitId: 1, lastCloseStub: "a", lastCloseSettled: true, lastSettlementStrength: "WEAK", nextUnitId: 2 }, "a"),
		"re-audit",
		"weak settlement (light / audit-failed) + same stub ⇒ the D5 upgrade lever");
	assert.equal(
		classifyReClose({ lastCloseUnitId: 1, lastCloseStub: "a", lastCloseSettled: true, lastSettlementStrength: "MEDIUM", nextUnitId: 2 }, "a"),
		"re-audit",
		"MEDIUM settlement (PLAUSIBLE) + same stub ⇒ the upgrade lever (2026-10-17)");
	assert.equal(
		classifyReClose({ lastCloseUnitId: 1, lastCloseStub: "a", lastCloseSettled: true, lastSettlementStrength: "STRONG", nextUnitId: 2 }, "a"),
		"new-unit",
		"STRONG settlement is final — the same stub opens a new unit");
});

/* ── MEDIUM AUDIT TIER (2026-10-17): the rung-ordered settlement upgrade guard ── */

test("settlementRung / strengthRung: the rung ordering (NYV=1 < PLAUSIBLE=2 < VERIFIED/CORRECTIONS=3)", () => {
	assert.equal(settlementRung("NOT-YET-VERIFIED"), 1);
	assert.equal(settlementRung("UNVERIFIED-AUDIT-FAILED"), 1, "audit-failed rides the weak rung");
	assert.equal(settlementRung("UNAUDITABLE"), 1, "the gate verdict rides the weak rung (lastSettlementStrengthFor parity)");
	assert.equal(settlementRung("PLAUSIBLE"), 2);
	assert.equal(settlementRung("VERIFIED"), 3);
	assert.equal(settlementRung("CORRECTIONS"), 3);
	assert.equal(strengthRung("WEAK"), 1);
	assert.equal(strengthRung("MEDIUM"), 2);
	assert.equal(strengthRung("STRONG"), 3);
});

test("canSupersede: commits iff no existing settlement or the existing rung is strictly lower (no downgrades, no re-sets)", () => {
	assert.equal(canSupersede(undefined, "VERIFIED"), true, "no existing settlement ⇒ first commit");
	assert.equal(canSupersede("WEAK", "VERIFIED"), true, "weak ⇒ strong");
	assert.equal(canSupersede("WEAK", "PLAUSIBLE"), true, "weak ⇒ medium (2026-10-17)");
	assert.equal(canSupersede("MEDIUM", "VERIFIED"), true, "medium ⇒ strong");
	assert.equal(canSupersede("MEDIUM", "CORRECTIONS"), true, "medium ⇒ strong (corrections)");
	assert.equal(canSupersede("WEAK", "NOT-YET-VERIFIED"), false, "weak-over-weak — the run-03 re-settle wave");
	assert.equal(canSupersede("MEDIUM", "NOT-YET-VERIFIED"), false, "no downgrade (medium ⇒ weak)");
	assert.equal(canSupersede("MEDIUM", "PLAUSIBLE"), false, "equal rung — never re-set");
	assert.equal(canSupersede("STRONG", "VERIFIED"), false, "strong is final");
	assert.equal(canSupersede("STRONG", "CORRECTIONS"), false, "strong is final (corrections)");
	assert.equal(canSupersede("STRONG", "NOT-YET-VERIFIED"), false, "strong is final (any new verdict)");
});

/* ── the one-line toolResults ────────────────────────────────────────────── */

test("the v4 one-liners (v4-plan §1/§3.7; D8/D9 2026-10-02): verified / corrections / NOT-YET-VERIFIED / UNVERIFIED (audit-failed) shapes — each carries the stub size (2026-10-05) + the char count (2026-10-06: line count near-constant in practice — measured 454/486 real stubs are 1 line — so chars are the varying metric)", () => {
	assert.equal(closeAuditResultLine({ unitId: 2, form: "verified", retrievalId: "abcd1234ef56", stubLines: 1, stubChars: 7 }), "Unit 2 closed — audit VERIFIED (abcd1234ef56) — stub: 1 line · 7 chars");
	assert.equal(
		closeAuditResultLine({ unitId: 3, form: "corrections", corrections: "fact X is 2, not 3", retrievalId: "abcd1234ef56", stubLines: 2, stubChars: 41 }),
		"Unit 3 closed — audit CORRECTIONS: fact X is 2, not 3 (abcd1234ef56) — stub: 2 lines · 41 chars",
	);
	// D8 (light): the non-verifying verdict is NAMED — the claims ride
	// "verify before acting" and the upgrade lever is stated.
	// v0.0.11 (2026-10-17, Paul): the line is DEPTH-AWARE — light offers both
	// upgrades, medium offers the full upgrade, full offers a plain re-audit
	// (its depth is the ceiling — the upgrade-only lever has nothing above it).
	assert.equal(
		closeAuditResultLine({ unitId: 4, form: "notYetVerified", note: "files: 3/3 present; statements: delivered", depth: "light", retrievalId: "abcd1234ef56", stubLines: 3, stubChars: 118 }),
		"Unit 4 closed — audit NOT-YET-VERIFIED: files: 3/3 present; statements: delivered (abcd1234ef56). Unmarked claims are not yet verified — verify them before acting. To upgrade, call close_unit again with the same stub and depth: 'medium' (quick check) or 'full' (thorough) (or run /sam reaudit 4). — stub: 3 lines · 118 chars",
	);
	assert.equal(
		closeAuditResultLine({ unitId: 7, form: "notYetVerified", note: "the span was compacted before the audit started", depth: "medium", retrievalId: "abcd1234ef56", stubLines: 2, stubChars: 90 }),
		"Unit 7 closed — audit NOT-YET-VERIFIED: the span was compacted before the audit started (abcd1234ef56). Unmarked claims are not yet verified — verify them before acting. To upgrade to a full audit, call close_unit again with the same stub and depth: 'full' (thorough); to settle cheaply, depth: 'light' (or run /sam reaudit 7). — stub: 2 lines · 90 chars",
	);
	assert.equal(
		closeAuditResultLine({ unitId: 8, form: "notYetVerified", note: "no tool call landed before the budget ran out", depth: "full", retrievalId: "abcd1234ef56", stubLines: 1, stubChars: 12 }),
		"Unit 8 closed — audit NOT-YET-VERIFIED: no tool call landed before the budget ran out (abcd1234ef56). Unmarked claims are not yet verified — verify them before acting. To re-audit, call close_unit again with the same stub — depth: 'medium' (quick check) or 'light' (settle cheaply), or 'full' again (or run /sam reaudit 8). — stub: 1 line · 12 chars",
	);
	// MEDIUM AUDIT TIER (2026-10-17): the PLAUSIBLE verdict line — the routine
	// close's own outcome (no contradiction observed on the quick check).
	assert.equal(
		closeAuditResultLine({ unitId: 6, form: "plausible", note: "the long-run claim stands plausibility-level", retrievalId: "abcd1234ef56", stubLines: 2, stubChars: 90 }),
		"Unit 6 closed — audit PLAUSIBLE: the long-run claim stands plausibility-level (abcd1234ef56). No contradiction observed on the quick check; cheaply checkable claims are verified, the rest stand plausibility-level (plausible: markers). To upgrade to a full audit, call close_unit again with the same stub and depth: 'full' (or run /sam reaudit 6). — stub: 2 lines · 90 chars",
	);
	// D9 (hatch): a total audit failure never leaves the close unsettled.
	assert.equal(
		closeAuditResultLine({ unitId: 5, form: "unverifiedAuditFailed", reason: "audit-timeout", why: "the audit child outlived its budget", stubLines: 1, stubChars: 12 }),
		"Unit 5 closed — audit UNVERIFIED (audit-failed: the audit child outlived its budget; audit-timeout). The close and its summary are committed — the summary is UNVERIFIED: verify its claims before acting. To re-audit, call close_unit again with the same stub — depth: 'full' (thorough), 'medium' (quick check), or 'light' (settle cheaply) (or run /sam reaudit 5). — stub: 1 line · 12 chars",
	);
});

test(
	"stubLineCount: the write-tool-style count (2026-10-05) — the split semantics + the total-safe fallback (never undefined in the rendered line)",
	() => {
		assert.equal(stubLineCount("one line"), 1, "a single line ⇒ 1");
		assert.equal(stubLineCount("a\nb"), 2, "two lines ⇒ 2 (split on the newline)");
		assert.equal(stubLineCount(undefined), 0, "no stub ⇒ 0 (total-safe)");
		assert.equal(stubLineCount(""), 0, "empty stub ⇒ 0");
	},
);

test(
	"stubCharCount: the char metric (2026-10-06) — the total-safe fallback + the point itself (a stub's chars vary where its lines hardly do)",
	() => {
		assert.equal(stubCharCount("abc"), 3, "length is the char count");
		assert.equal(stubCharCount("a\nb"), 3, "chars ≠ lines (the 1-line/507–6,188-char distribution the ack was blind to)");
		assert.equal(stubCharCount(undefined), 0, "no stub ⇒ 0 (total-safe — the rendered line can never say 'undefined')");
		assert.equal(stubCharCount(""), 0, "empty stub ⇒ 0");
	},
);

test("the deferred reason enum is stable (the fail-open matrix)", () => {
	assert.ok(CLOSE_AUDIT_DEFER_REASONS.includes("prepare-spawn-failed"));
	assert.ok(CLOSE_AUDIT_DEFER_REASONS.includes("span-unresolved"));
	assert.ok(CLOSE_AUDIT_DEFER_REASONS.includes("audit-timeout"));
	assert.ok(CLOSE_AUDIT_DEFER_REASONS.includes("reply-missing"));
	assert.ok(CLOSE_AUDIT_DEFER_REASONS.includes("audit-reply-truncated(length)"), "2026-10-04 (F-12 class): the budget-exhaustion class is a distinct reason (not reply-missing)");
	assert.ok(CLOSE_AUDIT_DEFER_REASONS.includes("reply-unparseable"));
	assert.ok(CLOSE_AUDIT_DEFER_REASONS.includes("pipeline-crashed"));
});

/* ── the missing-reply class split (2026-10-04, F-12 class — banked rep-12 u4 ×2) ── */

test("missingAuditReplyClass: stopReason 'length' ⇒ the budget class; everything else (incl. undefined) stays reply-missing (total, exact-value convention)", () => {
	assert.equal(missingAuditReplyClass("length"), "audit-reply-truncated(length)", "the measured F-12 token names the class");
	assert.equal(missingAuditReplyClass(undefined), "reply-missing", "no assistant turn at all (undefined) ⇒ the transport/pipe shape");
	for (const r of ["stop", "toolUse", "error", "aborted", "Length", "length ", "lengthy"]) {
		assert.equal(missingAuditReplyClass(r), "reply-missing", `${r}: exact-value match only (no case/trim/fuzzy)`);
	}
});

test("the F-12 class line (2026-10-04): the deferred one-liner names audit-reply-truncated(length) + the budget wording (wording = pin)", () => {
	assert.equal(
		closeAuditResultLine({
			unitId: 4,
			form: "unverifiedAuditFailed",
			reason: "audit-reply-truncated(length)",
			why: "the audit child's last turn ended stopReason=length with no reply text — the per-request output budget ran out on a thinking-only turn (a budget limit, not a transport/pipe defect)",
			stubLines: 1,
			stubChars: 5,
		}),
		"Unit 4 closed — audit UNVERIFIED (audit-failed: the audit child's last turn ended stopReason=length with no reply text — the per-request output budget ran out on a thinking-only turn (a budget limit, not a transport/pipe defect); audit-reply-truncated(length)). The close and its summary are committed — the summary is UNVERIFIED: verify its claims before acting. To re-audit, call close_unit again with the same stub — depth: 'full' (thorough), 'medium' (quick check), or 'light' (settle cheaply) (or run /sam reaudit 4). — stub: 1 line · 5 chars",
	);
	// the transport class keeps its existing line unchanged (the two stay distinguishable by the reason token)
	assert.equal(
		closeAuditResultLine({ unitId: 4, form: "unverifiedAuditFailed", reason: "reply-missing", why: "the fork file carries no clean audit reply for this unit (nothing settled)", stubLines: 1, stubChars: 9 }),
		"Unit 4 closed — audit UNVERIFIED (audit-failed: the fork file carries no clean audit reply for this unit (nothing settled); reply-missing). The close and its summary are committed — the summary is UNVERIFIED: verify its claims before acting. To re-audit, call close_unit again with the same stub — depth: 'full' (thorough), 'medium' (quick check), or 'light' (settle cheaply) (or run /sam reaudit 4). — stub: 1 line · 9 chars",
	);
});

/* ── entry-view helpers (plain + raw shapes) ─────────────────────────────── */

const E = {
	close: (unitId: number, toolCallId: string) => ({ kind: "custom", customType: "sam", data: { v: 1, kind: "close", unitId, stub: `stub ${unitId}`, toolCallId, ts: 1, mode: "manual" } }),
	closeRaw: (unitId: number, toolCallId: string) => ({ type: "custom", customType: "sam", data: { v: 1, kind: "close", unitId, stub: `stub ${unitId}`, toolCallId, ts: 1, mode: "manual" } }),
	auditUser: (unitId: number) => ({ kind: "message", message: { role: "user", content: `[sam-audit] Unit ${unitId} was just closed.` } }),
	stubUser: (unitId: number) => ({ kind: "message", message: { role: "user", content: `[sam-stub] Unit ${unitId} closes now.` } }), // v0.0.25: the stub-child instruction (the runner appends it to the fork)
	receipt: (unitId: number) => ({ kind: "custom", customType: "sam", data: { v: 1, kind: "resolve", unitId, basis: "close-audit", ts: 1 } }),
	otherUser: () => ({ kind: "message", message: { role: "user", content: "keep working" } }),
};

test("lastCloseRecord: the LAST close record (plain AND raw entry shapes)", () => {
	assert.deepEqual(lastCloseRecord([E.close(1, "tc1"), E.otherUser(), E.closeRaw(2, "tc2")]), { unitId: 2, stub: "stub 2", toolCallId: "tc2", index: 2 });
	assert.equal(lastCloseRecord([E.otherUser()]), undefined);
});

test("settledUnitIds: settlement and resolve records both settle a unit", () => {
	const entries = [
		E.close(1, "a"),
		{ kind: "custom", customType: "sam", data: { v: 1, kind: "settlement", unitId: 1, retrievalId: "x", verdict: "VERIFIED", line: "x VERIFIED", auditFile: "f", replyId: "r", parsedClean: true, ts: 1 } },
		E.close(2, "b"),
		E.receipt(2),
	];
	assert.deepEqual([...settledUnitIds(entries)].sort(), [1, 2]);
	assert.equal(settledUnitIds([E.close(9, "z")]).size, 0);
});

test("lineIsAuditFork: instruction AFTER the last close ⇒ the audit fork; instruction BEFORE (followUp history) or no close ⇒ not", () => {
	assert.equal(lineIsAuditFork([E.close(1, "a"), E.auditUser(1)]), true);
	assert.equal(lineIsAuditFork([E.auditUser(1), E.close(1, "a")]), false); // followUp-dial history shape: audit precedes the later close
	assert.equal(lineIsAuditFork([E.auditUser(1)]), false); // no close at all
	assert.equal(lineIsAuditFork([E.close(1, "a"), E.otherUser(), E.auditUser(2)]), true);
});

/* ── D10-A (2026-10-13): the never-fold audit child — the shared settings toggle ── */

test("D10-A: parseGlobalCompactionEnabled (pi's default is true; total — never throws)", () => {
	assert.equal(parseGlobalCompactionEnabled(null), true, "absent file ⇒ pi default (true)");
	assert.equal(parseGlobalCompactionEnabled(""), true, "empty ⇒ true");
	assert.equal(parseGlobalCompactionEnabled("   "), true, "whitespace ⇒ true");
	assert.equal(parseGlobalCompactionEnabled("{ not json"), true, "unparseable ⇒ true");
	assert.equal(parseGlobalCompactionEnabled("[]"), true, "array root ⇒ true");
	assert.equal(parseGlobalCompactionEnabled("{}"), true, "no compaction key ⇒ true");
	assert.equal(parseGlobalCompactionEnabled(JSON.stringify({ compaction: "nope" })), true, "non-object compaction ⇒ true");
	assert.equal(parseGlobalCompactionEnabled(JSON.stringify({ compaction: { reserveTokens: 12000 } })), true, "compaction without enabled ⇒ true");
	assert.equal(parseGlobalCompactionEnabled(JSON.stringify({ compaction: { enabled: "yes" } })), true, "non-boolean enabled ⇒ true");
	assert.equal(parseGlobalCompactionEnabled(JSON.stringify({ compaction: { enabled: true } })), true);
	assert.equal(parseGlobalCompactionEnabled(JSON.stringify({ compaction: { enabled: false } })), false, "explicit false ⇒ false");
});

test("D10-A: parseArmMarker (total — wrong shape ⇒ null)", () => {
	assert.equal(parseArmMarker(null), null);
	assert.equal(parseArmMarker(""), null);
	assert.equal(parseArmMarker("{ not json"), null);
	assert.equal(parseArmMarker("[]"), null);
	assert.equal(parseArmMarker(JSON.stringify({ prev: "true", unit: 1, at: 2 })), null, "prev must be a boolean");
	assert.equal(parseArmMarker(JSON.stringify({ prev: true, unit: "1", at: 2 })), null, "unit must be a number");
	assert.equal(parseArmMarker(JSON.stringify({ prev: true, at: 2 })), null, "unit missing");
	assert.deepEqual(parseArmMarker(JSON.stringify({ prev: true, unit: 7, at: 2, extra: 1 })), { prev: true, unit: 7, at: 2 }, "extra keys are kept out of the parsed shape");
	assert.deepEqual(parseArmMarker(JSON.stringify({ prev: true, unit: 7, at: 123 })), { prev: true, unit: 7, at: 123 });
});

test("D10-A: shouldRestoreCompaction (the backstop decision — idempotent, conservative)", () => {
	const m = { prev: true, unit: 7, at: 123 };
	assert.equal(shouldRestoreCompaction(m, false), true, "marker prev:true + file false ⇒ restore");
	assert.equal(shouldRestoreCompaction(m, true), false, "file already true ⇒ nothing to fix (idempotent)");
	assert.equal(shouldRestoreCompaction(null, false), false, "no marker ⇒ no restore (the caller's unparseable-marker path restores conservatively)");
	assert.equal(shouldRestoreCompaction({ ...m, prev: false }, false), false, "marker prev:false ⇒ never flip a user preference on");
});

/* ── v0.0.56 (2026-12-03, Paul): a LIVE arm must not be disarmed by the
     backstop — children skip it (SAM_CHILD), an alive owner pid stays ── */

import { backstopAction, ARM_MARKER_MAX_AGE_MS } from "../src/closeaudit.ts";

test("v0.0.56 parseArmMarker: the owner pid is kept when it is a positive integer, dropped otherwise", () => {
	assert.deepEqual(parseArmMarker(JSON.stringify({ prev: true, unit: 7, at: 123, pid: 4242 })), { prev: true, unit: 7, at: 123, pid: 4242 });
	assert.deepEqual(parseArmMarker(JSON.stringify({ prev: true, unit: 7, at: 123, pid: "4242" })), { prev: true, unit: 7, at: 123 });
	assert.deepEqual(parseArmMarker(JSON.stringify({ prev: true, unit: 7, at: 123, pid: 0 })), { prev: true, unit: 7, at: 123 });
});

test("v0.0.56 backstopAction: a SAM child never touches the arm (no restore, marker kept)", () => {
	const m = { prev: true, unit: 7, at: 1000, pid: 4242 };
	assert.deepEqual(backstopAction({ marker: m, markerPresent: true, currentEnabled: false, isChild: true, now: 2000, ownerAlive: () => false }), { restore: false, removeMarker: false });
	assert.deepEqual(backstopAction({ marker: null, markerPresent: true, currentEnabled: false, isChild: true, now: 2000, ownerAlive: () => false }), { restore: false, removeMarker: false }, "even an unparseable marker");
});

test("v0.0.56 backstopAction: a live owner keeps its arm; a dead owner is a crash (restore + remove)", () => {
	const m = { prev: true, unit: 7, at: 1000, pid: 4242 };
	const base = { marker: m, markerPresent: true, currentEnabled: false, isChild: false, now: 2000 };
	assert.deepEqual(backstopAction({ ...base, ownerAlive: (pid) => pid === 4242 }), { restore: false, removeMarker: false });
	assert.deepEqual(backstopAction({ ...base, ownerAlive: () => false }), { restore: true, removeMarker: true });
});

test("v0.0.56 backstopAction: a marker older than 8 h is stale even with a 'live' pid (pid reuse)", () => {
	assert.equal(ARM_MARKER_MAX_AGE_MS, 8 * 3600_000);
	const m = { prev: true, unit: 7, at: 1000, pid: 4242 };
	assert.deepEqual(
		backstopAction({ marker: m, markerPresent: true, currentEnabled: false, isChild: false, now: 1000 + ARM_MARKER_MAX_AGE_MS + 1, ownerAlive: () => true }),
		{ restore: true, removeMarker: true },
	);
});

test("v0.0.56 backstopAction: pre-0.0.56 behaviour for pid-less / unparseable / absent markers", () => {
	const old = { prev: true, unit: 7, at: 1000 };
	const b = { isChild: false, now: 2000, ownerAlive: () => true };
	assert.deepEqual(backstopAction({ ...b, marker: old, markerPresent: true, currentEnabled: false }), { restore: true, removeMarker: true }, "no pid ⇒ crash evidence as before");
	assert.deepEqual(backstopAction({ ...b, marker: old, markerPresent: true, currentEnabled: true }), { restore: false, removeMarker: true }, "already on ⇒ just clear the marker");
	assert.deepEqual(backstopAction({ ...b, marker: null, markerPresent: true, currentEnabled: false }), { restore: true, removeMarker: true }, "unparseable ⇒ conservative restore");
	assert.deepEqual(backstopAction({ ...b, marker: { ...old, prev: false }, markerPresent: true, currentEnabled: false }), { restore: false, removeMarker: true }, "prev:false ⇒ never flip a user preference on");
	assert.deepEqual(backstopAction({ ...b, marker: null, markerPresent: false, currentEnabled: false }), { restore: false, removeMarker: false }, "no marker ⇒ nothing");
});

test("D10-A pin: the arm-marker filename (under the session dir — the bank home)", () => {
	assert.equal(D10A_ARM_MARKER, "sam-audit-compaction-arm.json");
});

/* ══ context-pressure safenet (2026-10-16): the deployed-settings parser (Q5) ══ */

import { parseCompactionTokens } from "../src/closeaudit.ts";

test("SAFENET: parseCompactionTokens — pure + total over settings.json raw text", () => {
	// absent / unreadable / wrong shape ⇒ empty (the caller falls back to pi's built-ins)
	assert.deepEqual(parseCompactionTokens(null), {});
	assert.deepEqual(parseCompactionTokens(undefined), {});
	assert.deepEqual(parseCompactionTokens(""), {});
	assert.deepEqual(parseCompactionTokens("   "), {});
	assert.deepEqual(parseCompactionTokens("not json"), {});
	assert.deepEqual(parseCompactionTokens("[1,2,3]"), {}, "a JSON array is not a settings object");
	assert.deepEqual(parseCompactionTokens("{}"), {}, "no compaction block");
	assert.deepEqual(parseCompactionTokens('{"other": 1}'), {}, "no compaction block");
	assert.deepEqual(parseCompactionTokens('{"compaction": "nope"}'), {}, "compaction not an object");
	assert.deepEqual(parseCompactionTokens('{"compaction": null}'), {}, "compaction null");
});

test("SAFENET: parseCompactionTokens — positive finite integers only, floored", () => {
	assert.deepEqual(parseCompactionTokens('{"compaction": {"reserveTokens": 8000}}'), { reserveTokens: 8000 });
	assert.deepEqual(parseCompactionTokens('{"compaction": {"keepRecentTokens": 10000}}'), { keepRecentTokens: 10000 });
	assert.deepEqual(
		parseCompactionTokens('{"compaction": {"reserveTokens": 8000, "keepRecentTokens": 10000, "enabled": true}}'),
		{ reserveTokens: 8000, keepRecentTokens: 10000 },
		"other compaction fields are ignored",
	);
	assert.deepEqual(parseCompactionTokens('{"compaction": {"reserveTokens": 100.9}}'), { reserveTokens: 100 }, "fraction ⇒ floor");
});

test("SAFENET: parseCompactionTokens — junk fields are omitted (never zero, never NaN)", () => {
	assert.deepEqual(parseCompactionTokens('{"compaction": {"reserveTokens": 0}}'), {});
	assert.deepEqual(parseCompactionTokens('{"compaction": {"reserveTokens": -5}}'), {});
	assert.deepEqual(parseCompactionTokens('{"compaction": {"reserveTokens": "8000"}}'), {}, "a string is not a number");
	assert.deepEqual(parseCompactionTokens('{"compaction": {"keepRecentTokens": true}}'), {}, "a boolean is not a number");
	assert.deepEqual(
		parseCompactionTokens('{"compaction": {"reserveTokens": 8000, "keepRecentTokens": -1}}'),
		{ reserveTokens: 8000 },
		"one valid field survives a junk sibling",
	);
});

/* ── v0.0.14 D9-hatch diagnostic detail (Paul: bank the error in more
 *    detail, capped at 4 KB so a pathological stream cannot explode) ────── */

test("childDiagnosticDetail: empty streams ⇒ empty string", () => {
	assert.equal(childDiagnosticDetail("", ""), "");
	assert.equal(childDiagnosticDetail("   \n\t ", "\n"), "");
});

test("childDiagnosticDetail: labelled, whitespace-normalized streams", () => {
	assert.equal(childDiagnosticDetail("boot\nno handoff here\n", ""), "stdout: boot no handoff here");
	assert.equal(childDiagnosticDetail("", "cli failed"), "stderr: cli failed");
	assert.equal(childDiagnosticDetail("a\nb", "c d"), "stdout: a b | stderr: c d");
});

test("childDiagnosticDetail: the 4 KB cap keeps the TAIL of the combined detail", () => {
	assert.equal(AUDIT_DIAGNOSTIC_CAP_CHARS, 4096);
	const long = "x".repeat(5000);
	const d = childDiagnosticDetail(long, "boom");
	assert.ok(d.length <= 4096, `detail capped at 4 KB (got ${d.length})`);
	assert.ok(d.endsWith("| stderr: boom"), "the tail of the detail survives the cap");
	const d2 = childDiagnosticDetail("", long);
	assert.ok(d2.length <= 4096);
	assert.ok(d2.endsWith("xxx"), "a single huge stream keeps its tail");
	assert.equal(childDiagnosticDetail("abcdefgh", "", 6), "cdefgh", "a custom cap slices from the tail");
});

/* ── v0.0.25 fork mode (the summary child) — the pure core ─────────────── */

test("classifyReCloseStubless: the stubless D5 arm — unsettled or upgradeable ⇒ re-summary of the same unit; strong ⇒ new unit", () => {
	assert.equal(classifyReCloseStubless({ lastCloseUnitId: null, lastCloseStub: "", lastCloseSettled: false, nextUnitId: 1 }), "new-unit");
	assert.equal(classifyReCloseStubless({ lastCloseUnitId: 1, lastCloseStub: "a", lastCloseSettled: false, nextUnitId: 2 }), "re-audit", "unsettled last close ⇒ re-summary");
	assert.equal(classifyReCloseStubless({ lastCloseUnitId: 1, lastCloseStub: "a", lastCloseSettled: true, lastSettlementStrength: "WEAK", nextUnitId: 2 }), "re-audit");
	assert.equal(classifyReCloseStubless({ lastCloseUnitId: 1, lastCloseStub: "a", lastCloseSettled: true, lastSettlementStrength: "MEDIUM", nextUnitId: 2 }), "re-audit", "MEDIUM (PLAUSIBLE) counts as upgradeable (mirrors the stub-keyed D9 arm — my call, flagged for Paul)");
	assert.equal(classifyReCloseStubless({ lastCloseUnitId: 1, lastCloseStub: "a", lastCloseSettled: true, lastSettlementStrength: "STRONG", nextUnitId: 2 }), "new-unit", "strong ⇒ new unit (the no-work guard then decides)");
});

test("isStubInstructionEntry: the CHILD shape only (the P3 auto-stub injection never matches)", () => {
	assert.equal(isStubInstructionEntry(E.stubUser(3)), true);
	assert.equal(isStubInstructionEntry({ kind: "message", message: { role: "user", content: "[sam-stub] Context pressure is high and the work block between a and b has no stub." } }), false, "the P3 injection is the other [sam-stub] shape");
	assert.equal(isStubInstructionEntry({ kind: "message", message: { role: "assistant", content: "[sam-stub] Unit 3 closes now." } }), false, "user messages only");
});

test("lineIsStubFork: the stub child's identity — instruction after the last close, OR (fresh session) the instruction as the last user message with no close at all", () => {
	assert.equal(lineIsStubFork([E.close(1, "a"), E.stubUser(2)]), true);
	assert.equal(lineIsStubFork([E.stubUser(2), E.close(1, "a")]), false, "instruction BEFORE the last close ⇒ not the child");
	assert.equal(lineIsStubFork([E.stubUser(2)]), true, "the first close in a fresh session: no close record in the fork, the instruction IS the identity (the F1 fork predates the close-record commit)");
	assert.equal(lineIsStubFork([E.stubUser(2), E.otherUser()]), false, "a later user message ⇒ no longer the child");
	assert.equal(lineIsStubFork([E.otherUser()]), false);
	assert.equal(lineIsStubFork([]), false);
});

test("lineIsChildSession: audit first, then stub, then the main line (undefined)", () => {
	assert.equal(lineIsChildSession([E.close(1, "a"), E.auditUser(1)]), "audit");
	assert.equal(lineIsChildSession([E.close(1, "a"), E.auditUser(1), E.stubUser(2)]), "audit", "the audit fork wins (it is checked first)");
	assert.equal(lineIsChildSession([E.close(1, "a"), E.stubUser(2)]), "stub");
	assert.equal(lineIsChildSession([E.stubUser(2)]), "stub", "the fresh-session stub child");
	assert.equal(lineIsChildSession([E.close(1, "a"), E.otherUser()]), undefined);
	assert.equal(lineIsChildSession([]), undefined);
});

test("stubInstructionUnitId: the unit the child was instructed to close (update_unit's omission branch)", () => {
	assert.equal(stubInstructionUnitId([E.close(1, "a"), E.stubUser(2)]), 2);
	assert.equal(stubInstructionUnitId([E.stubUser(7)]), 7, "fresh session");
	assert.equal(stubInstructionUnitId([E.otherUser()]), undefined);
	assert.equal(stubInstructionUnitId([]), undefined);
});

test("resolvedStubFor: the latest kind:\"stub\" entry wins; fallback the close record's stub", () => {
	const stubEntry = (unitId: number, stub: string) => ({ kind: "custom", customType: "sam", data: { v: 1, kind: "stub", unitId, stub, ts: 1 } });
	assert.equal(resolvedStubFor([E.close(1, "a")], 1), "stub 1", "no stub entry ⇒ the close record's stub");
	assert.equal(resolvedStubFor([E.close(1, "a"), stubEntry(1, "v2")], 1), "v2");
	assert.equal(resolvedStubFor([E.close(1, "a"), stubEntry(1, "v2"), stubEntry(1, "v3")], 1), "v3", "latest-wins");
	assert.equal(resolvedStubFor([E.close(1, "a"), stubEntry(2, "other")], 1), "stub 1", "a stub entry for another unit does not resolve");
	assert.equal(resolvedStubFor([E.otherUser()], 1), undefined, "no close record either ⇒ undefined");
});

test("latestSettlementFor: the LATEST settlement in view (the placeholder supersede guard keys off auditPending, not the rung)", () => {
	const settlement = (unitId: number, extra: Record<string, unknown>) => ({ kind: "custom", customType: "sam", data: { v: 1, kind: "settlement", unitId, retrievalId: `r${unitId}`, ts: 1, ...extra } });
	assert.equal(latestSettlementFor([E.close(1, "a")], 1), undefined);
	assert.deepEqual(latestSettlementFor([settlement(1, { verdict: "VERIFIED", line: "x", auditFile: "f" })], 1), { retrievalId: "r1", verdict: "VERIFIED" });
	assert.deepEqual(latestSettlementFor([settlement(1, { verdict: "UNVERIFIED", auditPending: true }), settlement(1, { verdict: "NOT-YET-VERIFIED" })], 1), { retrievalId: "r1", verdict: "NOT-YET-VERIFIED" }, "the real settlement supersedes the placeholder — the auditPending flag is gone");
	assert.deepEqual(latestSettlementFor([settlement(1, { verdict: "NOT-YET-VERIFIED" }), settlement(1, { verdict: "UNVERIFIED", auditPending: true })], 1), { retrievalId: "r1", auditPending: true, verdict: "UNVERIFIED" });
});

test("stubStageRefusalText + STUB_STAGE_REASONS: the F4 refusal line (nothing recorded; the retry is a fresh close_unit)", () => {
	assert.equal(
		stubStageRefusalText("stub-reply-missing", "the child wrote no update_unit call"),
		"close_unit refused (summary child failed: stub-reply-missing) — the child wrote no update_unit call. Nothing was recorded; call close_unit again to retry.",
	);
	assert.equal(STUB_STAGE_REASONS.length, 10, "the 10 stub-stage reasons (v0.0.26: + stub-update-unavailable)");
	for (const r of STUB_STAGE_REASONS) assert.ok(r.startsWith("stub-"), `the reason '${r}' is stub-`);
});

// v0.0.54: the KV-cold fork fix — the parent tool-loadout pin.

test("v0.0.54 stripIncompatibleArgs: tool-selection flags drop (value flags consume their value, booleans drop alone — pi 1.7.0 cli/args.js grammar)", () => {
	assert.deepEqual(
		stripIncompatibleArgs(["--tools", "read,bash", "--model", "m"]),
		["--model", "m"],
		"--tools <csv> drops WITH its value",
	);
	assert.deepEqual(
		stripIncompatibleArgs(["-t", "read", "--exclude-tools", "x*", "--no-tools", "--no-builtin-tools", "-e", "pkg"]),
		["-e", "pkg"],
		"short -t consumes; -xt consumes; -nt/-nbt booleans drop alone",
	);
	assert.deepEqual(
		stripIncompatibleArgs(["--session", "s", "--tools", "a", "-t", "b", "-xt", "c", "-nt", "-nbt"]),
		[],
		"every variant strips, whatever else is present",
	);
});

test("v0.0.61 replayToolLoadout: exact mirror of pi's getCurrentTools — removed-first per message, Map move-to-tail on re-registration", () => {
	assert.deepEqual(replayToolLoadout([]), [], "no system messages ⇒ empty");
	assert.deepEqual(replayToolLoadout([{ toolsAdded: [{ name: "read" }, { name: "bash" }] }]), ["read", "bash"], "first-add order");
	assert.deepEqual(
		replayToolLoadout([
			{ toolsAdded: [{ name: "read" }, { name: "bash" }] },
			{ toolsAdded: [{ name: "close_unit" }] },
			{ toolsRemoved: [{ name: "bash" }] },
		]),
		["read", "close_unit"],
		"a removal drops the name in place; order of the rest is kept",
	);
	assert.deepEqual(
		replayToolLoadout([
			{ toolsAdded: [{ name: "read" }] },
			{ toolsRemoved: [{ name: "read" }] },
			{ toolsAdded: [{ name: "read" }] },
		]),
		["read"],
		"re-add after removal is allowed (once)",
	);
	// v0.0.61 regression (measured 2026-12-21): pi emits "+X -X" in ONE message when a
	// definition changes/re-registers (getToolStateChanges: "a removal followed by an
	// addition") — the tool STAYS active under pi's removed-first semantics. The pre-fix
	// added-first replay dropped it; on the live main session that lost 8 of 39 tools from
	// every audit pin (host_bash, qube_bash, 6 camoufox) → cold prefill per audit.
	assert.deepEqual(
		replayToolLoadout([
			{ toolsAdded: [{ name: "a" }, { name: "b" }, { name: "c" }] },
			{ toolsAdded: [{ name: "b" }], toolsRemoved: [{ name: "b" }] },
		]),
		["a", "c", "b"],
		"same-message re-registration (+X -X) keeps the tool and moves it to the tail (pi Map semantics)",
	);
	assert.deepEqual(
		replayToolLoadout([
			{ toolsAdded: [{ name: "a" }], toolsRemoved: [{ name: "a" }] },
		]),
		["a"],
		"remove-then-add in the first message still activates (the add wins)",
	);
	// Fixture: the real 2026-12-21 main-session system-message pattern (names only,
	// 26 non-empty delta messages of the live 70 MB session; expected order = pi's
	// getCurrentTools replay, measured — re-registrations host_bash/qube_bash/camoufox
	// land at the tail, exactly the 8 the pre-fix pin dropped).
	const FIXTURE: [string, string][] = [
		["read,bash,edit,write,close_unit,update_unit,retire_units,unretire,adjust_goal,read_goal,fold_now,sam_retrieve", ""],
		["bg_run,bg_status,bg_kill", ""],
		["host_bash", ""],
		["host_bash", ""],
		["qube_bash", ""],
		["ls,find,grep", ""],
		["mcp__camoufox__search,mcp__camoufox__open_link,mcp__camoufox__parse_page,list_mcp_resources,list_mcp_resource_templates,read_mcp_resource", ""],
		["mcp__camoufox__search,mcp__camoufox__open_link", "mcp__camoufox__search,mcp__camoufox__open_link"],
		["mcp__camoufox__go_back", ""],
		["mcp__camoufox__search,mcp__camoufox__open_link", "mcp__camoufox__search,mcp__camoufox__open_link"],
		["mcp__camoufox__search,mcp__camoufox__open_link,mcp__camoufox__go_back,mcp__camoufox__parse_page,mcp__camoufox__dom_inspect,mcp__camoufox__dom_check", "mcp__camoufox__parse_page,mcp__camoufox__go_back,mcp__camoufox__search,mcp__camoufox__open_link"],
		["mcp__camoufox__page_errors,mcp__camoufox__click,mcp__camoufox__screenshot", ""],
		["mcp__camoufox__open_link", "mcp__camoufox__open_link"],
		["mcp__camoufox__scroll", ""],
		["mcp__camoufox__history,mcp__camoufox__open_history", ""],
		["mcp__camoufox__history", "mcp__camoufox__history"],
		["mcp__camoufox__history", "mcp__camoufox__history"],
		["mcp__camoufox__history", "mcp__camoufox__history"],
		["mcp__camoufox__history", "mcp__camoufox__history"],
		["mcp__camoufox__search", "mcp__camoufox__search"],
		["host_bash", "host_bash"],
		["mcp__camoufox__search,mcp__camoufox__open_link,mcp__camoufox__parse_page,mcp__camoufox__click", "mcp__camoufox__parse_page,mcp__camoufox__click,mcp__camoufox__open_link,mcp__camoufox__search"],
		["mcp__camoufox__open_link,mcp__camoufox__click", "mcp__camoufox__open_link,mcp__camoufox__click"],
		["qube_bash", "qube_bash"],
		["mcp__camoufox__refresh_tab", ""],
		["mcp__camoufox__press_keys,mcp__camoufox__fill,mcp__camoufox__drag", ""],
	];
	assert.deepEqual(
		replayToolLoadout(FIXTURE.map(([add, rem]) => ({
			toolsAdded: add ? add.split(",").map((name) => ({ name })) : undefined,
			toolsRemoved: rem ? rem.split(",").map((name) => ({ name })) : undefined,
		}))),
		[
			"read", "bash", "edit", "write", "close_unit", "update_unit", "retire_units", "unretire",
			"adjust_goal", "read_goal", "fold_now", "sam_retrieve", "bg_run", "bg_status", "bg_kill",
			"ls", "find", "grep", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource",
			"mcp__camoufox__go_back", "mcp__camoufox__dom_inspect", "mcp__camoufox__dom_check",
			"mcp__camoufox__page_errors", "mcp__camoufox__screenshot", "mcp__camoufox__scroll",
			"mcp__camoufox__open_history", "mcp__camoufox__history", "host_bash", "mcp__camoufox__search",
			"mcp__camoufox__parse_page", "mcp__camoufox__open_link", "mcp__camoufox__click", "qube_bash",
			"mcp__camoufox__refresh_tab", "mcp__camoufox__press_keys", "mcp__camoufox__fill", "mcp__camoufox__drag",
		],
		"the real main-session pattern replays to pi's 39-tool order (the 8 re-registrations survive at the tail)",
	);
	assert.deepEqual(
		replayToolLoadout([
			{ toolsAdded: [{ name: "read" }, { name: "read" }] },
			{ toolsRemoved: [{ name: "nope" }] },
		]),
		["read"],
		"duplicate adds are ignored; removing an absent name is a no-op (TOTAL)",
	);
});

test("v0.0.54 auditChildArgs: toolsRef pins --tools <csv> (replacing any inherited tool flags); undefined/empty ⇒ no flag (fail-open)", () => {
	const pin = ["read", "bash", "close_unit"];
	const a = auditChildArgs("/cli", [], "/sessions/fork.jsonl", "INSTR", undefined, pin);
	assert.deepEqual(a, ["/cli", "--session", "/sessions/fork.jsonl", "--tools", "read,bash,close_unit", "-p", "INSTR"], "the pin appends --tools <csv> before -p");
	const b = auditChildArgs("/cli", ["--tools", "old,list", "--exclude-tools", "x", "--no-builtin-tools"], "/sessions/fork.jsonl", "INSTR", undefined, pin);
	assert.deepEqual(b, ["/cli", "--session", "/sessions/fork.jsonl", "--tools", "read,bash,close_unit", "-p", "INSTR"], "inherited tool-selection flags are stripped, even without a pin decision");
	const c = auditChildArgs("/cli", ["--model", "m"], "/sessions/fork.jsonl", "INSTR");
	assert.deepEqual(c, ["/cli", "--model", "m", "--session", "/sessions/fork.jsonl", "-p", "INSTR"], "toolsRef undefined ⇒ pre-0.0.54 argv (no --tools flag)");
	const d = auditChildArgs("/cli", [], "/sessions/fork.jsonl", "INSTR", undefined, []);
	assert.deepEqual(d, ["/cli", "--session", "/sessions/fork.jsonl", "-p", "INSTR"], "an EMPTY toolsRef ⇒ no flag (fail-open)");
	const e = auditChildArgs("/cli", ["--model", "m", "--tools", "old"], "/sessions/fork.jsonl", "INSTR", "prov/m", pin);
	assert.deepEqual(e, ["/cli", "--session", "/sessions/fork.jsonl", "--model", "prov/m", "--tools", "read,bash,close_unit", "-p", "INSTR"], "modelRef and toolsRef compose; inherited --model AND --tools are replaced");
});

test("json-stream--audit auditChildArgs: mode 'json' pins --mode json before -p; default stays print; an inherited --mode is stripped first (CHILD_STRIP_FLAGS)", () => {
	const a = auditChildArgs("/cli", [], "/sessions/fork.jsonl", "INSTR");
	assert.deepEqual(a, ["/cli", "--session", "/sessions/fork.jsonl", "-p", "INSTR"], "default mode ⇒ no --mode flag (print, the historical shape)");
	const b = auditChildArgs("/cli", [], "/sessions/fork.jsonl", "INSTR", undefined, undefined, "json");
	assert.deepEqual(b, ["/cli", "--session", "/sessions/fork.jsonl", "--mode", "json", "-p", "INSTR"], "json mode pins --mode json before -p");
	const c = auditChildArgs("/cli", ["--mode", "rpc", "--session", "x"], "/sessions/fork.jsonl", "INSTR", undefined, undefined, "json");
	assert.deepEqual(c, ["/cli", "--session", "/sessions/fork.jsonl", "--mode", "json", "-p", "INSTR"], "an inherited --mode is stripped, then re-pinned");
	const d = auditChildArgs("/cli", ["--model", "m"], "/sessions/fork.jsonl", "INSTR", "prov/m", ["read", "bash"], "json");
	assert.deepEqual(d, ["/cli", "--session", "/sessions/fork.jsonl", "--model", "prov/m", "--tools", "read,bash", "--mode", "json", "-p", "INSTR"], "composes with modelRef and toolsRef");
});

import { SAM_AUDIT_KV_CUSTOM_TYPE } from "../src/closeaudit.ts";

test("json-stream--audit: SAM_AUDIT_KV_CUSTOM_TYPE is the session customType for the live KV stamp", () => {
	assert.equal(SAM_AUDIT_KV_CUSTOM_TYPE, "sam/audit-kv");
});

test("json-stream--audit closeAuditResultLine: the KV warning rides the end of the line (cold only; absent stays clean)", () => {
	const base = { unitId: 42, form: "verified" as const, retrievalId: "abc123def456", stubLines: 3, stubChars: 210 };
	const cold = `COLD (cacheRead=0, input=76351) — full prefill`;
	const withWarn = closeAuditResultLine({ ...base, kvWarn: cold });
	assert.ok(withWarn.endsWith(` — audit KV: ${cold}`), `the cold stamp appends: ${withWarn}`);
	assert.equal(withWarn.split("\n").length, 1, "the one-line invariant holds");
	const plain = closeAuditResultLine(base);
	assert.ok(!plain.includes("audit KV"), "no stamp ⇒ no KV text");
	const failed = closeAuditResultLine({ unitId: 7, form: "unverifiedAuditFailed", reason: "audit-timeout" as const, why: "budget", stubLines: 1, stubChars: 10, kvWarn: cold });
	assert.ok(failed.endsWith(` — audit KV: ${cold}`), "the audit-failed line carries the cold stamp too");
});

import { unitRefLedgerLine } from "../src/closeaudit.ts";

test("v0.0.59 unitRefLedgerLine: a unit ref resolves from the ledger — settled (verdict + retrieval id), closed-not-settled, or unknown (undefined)", () => {
	const settlement = (unitId: number, extra: Record<string, unknown>) => ({ kind: "custom", customType: "sam", data: { v: 1, kind: "settlement", unitId, retrievalId: `r${unitId}`, ts: 1, ...extra } });
	assert.equal(unitRefLedgerLine([E.close(1, "a"), settlement(1, { verdict: "PLAUSIBLE" })], 1), "settled PLAUSIBLE (retrieval id r1)");
	assert.equal(unitRefLedgerLine([E.close(1, "a"), settlement(1, { verdict: "UNVERIFIED", auditPending: true })], 1), "closed, audit pending (retrieval id r1)");
	assert.equal(unitRefLedgerLine([E.close(2, "a")], 2), "closed, not yet settled");
	assert.equal(unitRefLedgerLine([E.close(1, "a")], 7), undefined, "an unknown unit renders nothing (positive-only)");
});
