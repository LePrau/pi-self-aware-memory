/**
 * Tests: the `/sam setup` dialog (v0.0.60, 2026-12-04 — Paul's draft).
 *
 * Pinned (per Paul: the VALUES, not the wording) —
 *  - the engine mapping (src/setup.ts): each question's option VALUE → the
 *    settings it sets (the audit trade; the low-context fit; the
 *    fold-after-close modes), incl. the fail-safe treatment of incomplete
 *    / invalid manual answers;
 *  - the question-(b) suggestion (setupSuggestion): the formula + clamps at
 *    representative windows (the 32k measured defect, the 64k boundary,
 *    the large-reserve edge);
 *  - the glue apply behaviour (extensions/self-aware-memory/index.ts): the
 *    agreement step is the ONLY apply point (cancel / "no" ⇒ nothing
 *    persisted), the persisted file after a full apply, the auditDepth
 *    in-session ledger entry, the manual-(b) editor inputs, the non-TUI
 *    degradation (no dialog, the facts + suggestion printed instead).
 * NOT pinned: the user-facing wording (question titles, option labels,
 * the notes) — deliberately tweakable without pin updates (Paul,
 * 2026-12-04). The tests assert the option VALUES, not the labels.
 *
 * Settings seam: SAM_SETTINGS_PATH (the writable path seam — persistSam
 * Setting needs a real file; the contents seam SAM_SETTINGS_JSON is
 * read-only and would make every persist fail).
 *
 * Run: node --test test/*.test.ts
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import factory from "../extensions/self-aware-memory/index.ts";
import {
	setupSuggestion,
	setupSettingsFromDecisions,
	SETUP_LOW_CONTEXT_WINDOW,
	type SetupDecisions,
} from "../src/setup.ts";
import { resetSamSettingsForTest, dialStatus } from "../src/settings.ts";

/* ── fakes (the P0 convention, modeled on test/extension.test.ts) ──────── */

type QResult = { kind: "cancel" } | { kind: "select"; value: string };

interface FakeSetupPi {
	commands: Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>;
	appended: { customType: string; data?: unknown }[];
	notifyCalls: { text: string; type?: string }[];
}

interface FakeSetup {
	pi: FakeSetupPi;
	ctx: Record<string, unknown>;
	/** The questions actually asked (the component the glue constructed) —
	 *  title (unpinned) + option VALUES (pinned). */
	questions: { title: string; values: string[] }[];
	editorCalls: { prompt: string; prefill?: string }[];
}

/** Build the fake harness for one /sam setup run: `window` on the fake
 *  model (the setupFactsOf ruler), `script` = the question results in
 *  ask order, `editorInputs` = the manual-(b) values in dial order. */
function makeFakeSetup(window: number | undefined, script: QResult[], editorInputs: string[] = []): FakeSetup {
	const pi: FakeSetupPi = { commands: new Map(), appended: [], notifyCalls: [] };
	const questions: FakeSetup["questions"] = [];
	const editorCalls: FakeSetup["editorCalls"] = [];
	let qi = 0;
	let ei = 0;
	const ui = {
		notify: (text: string, type?: string) => pi.notifyCalls.push({ text, type }),
		// The fake resolves the scripted answer at once and inspects the
		// component the glue's create closure builds (options + title).
		custom: (create: (t: unknown, th: unknown, kb: unknown, done: (r: unknown) => void) => unknown) => {
			const comp = create(null, null, { matches: () => false }, () => {});
			const c = comp as { title: string; options: { value: string }[] };
			questions.push({ title: c.title, values: c.options.map((o) => o.value) });
			return Promise.resolve(script[qi++] ?? { kind: "cancel" });
		},
		editor: (prompt: string, prefill?: string) => {
			editorCalls.push({ prompt, prefill });
			return Promise.resolve(editorInputs[ei++] ?? "");
		},
	};
	const ctx: Record<string, unknown> = {
		ui,
		mode: "tui",
		hasUI: true,
		cwd: "/tmp",
		model:
			window === undefined
				? { provider: "test", id: "model" }
				: { provider: "test", id: "model", contextWindow: window },
		sessionManager: { getBranch: () => [], getEntry: () => null },
		isIdle: () => true,
		hasPendingMessages: () => false,
		waitForIdle: () => Promise.resolve(),
		getContextUsage: () => undefined,
	};
	return { pi, ctx, questions, editorCalls };
}

/** factory + session_start on the fake, pointed at `settingsFile`
 *  (the SAM_SETTINGS_PATH seam — writable for the apply step). */
async function load(pi: FakeSetupPi, ctx: Record<string, unknown>, settingsFile: string): Promise<void> {
	resetSamSettingsForTest();
	delete process.env["SAM_SETTINGS_JSON"];
	process.env["SAM_SETTINGS_PATH"] = settingsFile;
	// The session_start D2 coexistence check reads the REAL agent-dir settings
	// (getAgentDir()/settings.json — homedir-based by default). On a machine
	// where pi actually runs, a live session can write that file while the test
	// reads it: the transient unreadable read flips D2 to its conservative
	// posture and emits an extra notify line (measured, Barricade gate
	// 2026-12-18: "settings unreadable — assuming a foreign folder" appeared
	// in one combo per run, on a different pi version each time). Pin the seam
	// to a fresh empty temp dir: ENOENT ⇒ no foreign folder ⇒ deterministic.
	process.env["PI_CODING_AGENT_DIR"] = fs.mkdtempSync(join(tmpdir(), "sam-setup-agentdir-"));
	const listeners = new Map<string, ((e: unknown, c: unknown) => unknown)[]>();
	const api = {
		registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => pi.commands.set(name, def),
		registerTool: (_def: unknown) => {},
		on: (event: string, handler: (e: unknown, c: unknown) => unknown) => {
			const list = listeners.get(event) ?? [];
			list.push(handler);
			listeners.set(event, list);
		},
		appendEntry: (customType: string, data?: unknown) => pi.appended.push({ customType, data }),
		sendUserMessage: (_text: string, _options?: unknown) => {},
	};
	factory(api as never);
	const starts = listeners.get("session_start") ?? [];
	assert.equal(starts.length, 1, "exactly one session_start listener");
	await starts[0]({ reason: "startup" }, ctx);
}

function samCmd(pi: FakeSetupPi, ctx: Record<string, unknown>): (args: string) => Promise<void> {
	const c = pi.commands.get("sam");
	assert.ok(c, "the /sam command must be registered");
	return (args: string) => c.handler(args, ctx);
}

function freshSettingsFile(contents: string): string {
	const file = join(tmpdir(), `sam-setup-test-${process.pid}-${Math.random().toString(16).slice(2)}.json`);
	fs.writeFileSync(file, contents);
	return file;
}

/** The SAM LEDGER entries (customType "sam") — the session_start also
 *  appends a "sam/version" marker, which is not part of the dialog's
 *  behaviour and is filtered out here. */
function ledgerEntries(pi: FakeSetupPi): { customType: string; data?: unknown }[] {
	return pi.appended.filter((e) => e.customType === "sam");
}

function readSection(file: string): Record<string, unknown> {
	const raw = fs.readFileSync(file, "utf8");
	const obj: { "self-aware-memory"?: Record<string, unknown> } = JSON.parse(raw);
	return obj["self-aware-memory"] ?? {};
}

const base: SetupDecisions = { a: "no-change", b: "skipped", c: "no-change" };

/* ── the engine: answers → settings (the pinned mapping) ───────────────── */

test("setup engine: (a) the audit trade — option values → settings", () => {
	const fast = setupSettingsFromDecisions({ ...base, a: "fast" });
	assert.deepEqual(fast, { auditDepth: "none", allowUpgrade: false }, "fast = no model audits");

	const self = setupSettingsFromDecisions({ ...base, a: "self-correcting" });
	assert.deepEqual(self, { auditDepth: "auto", calmAuditDepth: "medium", allowUpgrade: true }, "self-correcting = the default trio (the persist clears to defaults)");

	assert.deepEqual(setupSettingsFromDecisions(base), {}, "no-change across the board ⇒ nothing");
});

test("setup engine: (a) manual — each of the three audit settings", () => {
	assert.deepEqual(
		setupSettingsFromDecisions({ ...base, a: "manual", aDepth: "auto", aCalm: "light", aAllowUpgrade: false }),
		{ auditDepth: "auto", calmAuditDepth: "light", allowUpgrade: false },
	);
	// the calm depth applies ONLY when the depth is auto
	assert.deepEqual(
		setupSettingsFromDecisions({ ...base, a: "manual", aDepth: "none", aCalm: "full", aAllowUpgrade: true }),
		{ auditDepth: "none", allowUpgrade: true },
		"depth none ⇒ the calm answer is ignored",
	);
	// fail-safe: incomplete/invalid manual answers set NOTHING
	assert.deepEqual(setupSettingsFromDecisions({ ...base, a: "manual" }), {}, "no depth given ⇒ nothing");
	assert.deepEqual(setupSettingsFromDecisions({ ...base, a: "manual", aDepth: "banana" as never, aAllowUpgrade: true }), {}, "invalid depth ⇒ nothing");
	assert.deepEqual(setupSettingsFromDecisions({ ...base, a: "manual", aDepth: "auto", aAllowUpgrade: undefined }), {}, "no upgrade answer ⇒ nothing");
	assert.deepEqual(
		setupSettingsFromDecisions({ ...base, a: "manual", aDepth: "auto", aCalm: "banana" as never, aAllowUpgrade: true }),
		{ auditDepth: "auto", allowUpgrade: true },
		"invalid calm ⇒ depth + upgrade only",
	);
});

test("setup engine: (b) the low-context fit — the two dials", () => {
	assert.deepEqual(
		setupSettingsFromDecisions({ ...base, b: "apply-suggested", bHeadroom: 6016, bRetireChars: 16000 }),
		{ pressureHeadroom: 6016, retireChars: 16000 },
	);
	assert.deepEqual(
		setupSettingsFromDecisions({ ...base, b: "manual", bHeadroom: 10000, bRetireChars: 20000 }),
		{ pressureHeadroom: 10000, retireChars: 20000 },
	);
	assert.deepEqual(setupSettingsFromDecisions({ ...base, b: "no-change" }), {});
	assert.deepEqual(setupSettingsFromDecisions(base), {}, "skipped (not asked) ⇒ nothing");
	// fail-safe: invalid values are dropped
	assert.deepEqual(setupSettingsFromDecisions({ ...base, b: "manual", bHeadroom: 0, bRetireChars: 20000 }), { retireChars: 20000 }, "headroom 0 ⇒ dropped");
	assert.deepEqual(setupSettingsFromDecisions({ ...base, b: "manual", bHeadroom: -5, bRetireChars: NaN }), {}, "both invalid ⇒ nothing");
});

test("setup engine: (c) the auto context cleanup — the foldAfterClose dial", () => {
	assert.deepEqual(setupSettingsFromDecisions({ ...base, c: "auto" }), { foldAfterClose: "auto" });
	assert.deepEqual(setupSettingsFromDecisions({ ...base, c: "no-change" }), {});
	assert.deepEqual(setupSettingsFromDecisions({ ...base, c: "manual", cMode: "band" }), { foldAfterClose: "band" });
	assert.deepEqual(setupSettingsFromDecisions({ ...base, c: "manual" }), {}, "no mode given ⇒ nothing");
	assert.deepEqual(setupSettingsFromDecisions({ ...base, c: "manual", cMode: "banana" as never }), {}, "invalid mode ⇒ nothing");
	// the questions compose
	assert.deepEqual(
		setupSettingsFromDecisions({ ...base, a: "fast", b: "apply-suggested", bHeadroom: 6016, bRetireChars: 16000, c: "auto" }),
		{ auditDepth: "none", allowUpgrade: false, pressureHeadroom: 6016, retireChars: 16000, foldAfterClose: "auto" },
	);
});

/* ── the suggestion (question b's auto-calculated values) ───────────────── */

test("setup suggestion: the low-context boundary (64k)", () => {
	assert.equal(SETUP_LOW_CONTEXT_WINDOW, 64_000);
	assert.deepEqual(setupSuggestion({ window: 64_000, reserve: 16384 }), { lowContext: false, pressureHeadroom: null, retireChars: null }, "64k itself is NOT low");
	assert.equal(setupSuggestion({ window: 63_999, reserve: 16384 }).lowContext, true, "just below 64k IS low");
	assert.deepEqual(setupSuggestion({ window: null, reserve: 16384 }), { lowContext: false, pressureHeadroom: null, retireChars: null }, "unknown window ⇒ skip");
	assert.deepEqual(setupSuggestion({ window: 0, reserve: 16384 }), { lowContext: false, pressureHeadroom: null, retireChars: null });
	assert.deepEqual(setupSuggestion({ window: Number.NaN, reserve: 16384 }), { lowContext: false, pressureHeadroom: null, retireChars: null });
});

test("setup suggestion: the measured 32k defect + the formula", () => {
	// The default 20000 headroom puts the 32k pressure line BELOW ZERO
	// (32000 − 16384 − 20000 < 0) ⇒ the nudge fires after EVERY fold. The
	// suggestion aims the line at ~30% of the window: 32000 − 16384 − 9600.
	const s = setupSuggestion({ window: 32_000, reserve: 16_384 });
	assert.deepEqual(s, { lowContext: true, pressureHeadroom: 6_016, retireChars: 16_000 });
	// retire ≈ 10% of the window × 4 chars/token, floored at 16000
	// (12800 → 16000 floor)
});

test("setup suggestion: the clamps (never increase the defaults)", () => {
	// large-ish window: the raw headroom exceeds the 20000 default ⇒ capped
	assert.equal(setupSuggestion({ window: 63_000, reserve: 16_384 }).pressureHeadroom, 20_000);
	assert.equal(setupSuggestion({ window: 63_000, reserve: 16_384 }).retireChars, 25_200); // 10% × 4 = 25200 (no clamp)
	// window − reserve nearly negative: the 2048 floor
	assert.equal(setupSuggestion({ window: 32_000, reserve: 30_000 }).pressureHeadroom, 2_048);
	assert.equal(setupSuggestion({ window: 1_000, reserve: 16_384 }).pressureHeadroom, 2_048);
	assert.equal(setupSuggestion({ window: 1_000, reserve: 16_384 }).retireChars, 16_000); // 400 → 16000 floor
	// a deployed reserve above the built-in default shifts the headroom down
	assert.equal(setupSuggestion({ window: 32_000, reserve: 20_000 }).pressureHeadroom, 2_400);
	// the built-in default reserve is used when the facts carry none usable
	assert.equal(setupSuggestion({ window: 32_000, reserve: Number.NaN }).pressureHeadroom, 6_016);
});

/* ── the glue: the dialog flow + the apply step (the fake harness) ─────── */

test("setup glue: full apply (fast + suggested fit + auto cleanup)", async () => {
	const file = freshSettingsFile("{}");
	const f = makeFakeSetup(32_000, [
		{ kind: "select", value: "fast" },
		{ kind: "select", value: "apply-suggested" },
		{ kind: "select", value: "auto" },
		{ kind: "select", value: "yes" },
	]);
	await load(f.pi, f.ctx, file);
	await samCmd(f.pi, f.ctx)("setup");

	// the question VALUES (the pinned contract — the wording is not pinned)
	assert.deepEqual(f.questions[0].values, ["fast", "self-correcting", "manual", "no-change"], "(a) the audit trade options");
	assert.deepEqual(f.questions[1].values, ["apply-suggested", "no-change", "manual"], "(b) the low-context fit options");
	assert.deepEqual(f.questions[2].values, ["auto", "no-change", "manual"], "(c) the auto context cleanup options");
	assert.deepEqual(f.questions[3].values, ["yes", "no"], "the agreement step");
	assert.equal(f.questions.length, 4);

	// the persisted file — exactly the five settings the decisions set
	assert.deepEqual(readSection(file), {
		auditDepth: "none",
		allowUpgrade: false,
		pressureHeadroom: 6_016,
		retireChars: 16_000,
		foldAfterClose: "auto",
	});

	// the auditDepth in-session switch rides a ledger entry (what /sam depth does)
	const ledger = ledgerEntries(f.pi);
	assert.equal(ledger.length, 1);
	assert.deepEqual(ledger[0].data, { v: 1, kind: "depth", depth: "none", ts: ledger[0].data?.ts });
	assert.equal(typeof (ledger[0].data as { ts: unknown }).ts, "number");

	// the in-session layer for the non-depth dials
	assert.equal(dialStatus("foldAfterClose", process.env).value, "auto");
	assert.equal(dialStatus("pressureHeadroom", process.env).value, 6016);

	const last = f.pi.notifyCalls[f.pi.notifyCalls.length - 1].text;
	assert.match(last, /5 setting\(s\) saved to settings\.json and applied in this session/);
});

test("setup glue: self-correcting resets to defaults (the clear-on-default persist)", async () => {
	// a user-modified audit setup gets reset by the self-correcting answer
	const file = freshSettingsFile(JSON.stringify({ "self-aware-memory": { auditDepth: "none", allowUpgrade: false } }));
	const f = makeFakeSetup(200_000, [
		{ kind: "select", value: "self-correcting" },
		{ kind: "select", value: "no-change" },
		{ kind: "select", value: "yes" },
	]);
	await load(f.pi, f.ctx, file);
	await samCmd(f.pi, f.ctx)("setup");

	// 200k window ⇒ question (b) is NEVER asked (3 questions total: a, c, agree)
	assert.equal(f.questions.length, 3);
	assert.deepEqual(f.questions[1].values, ["auto", "no-change", "manual"], "(c) is the second question asked");

	// all three answers are the defaults ⇒ the persist clears them on default
	assert.deepEqual(readSection(file), {}, "the user-modified keys are cleared (reset to defaults)");
	// the in-session audit depth rides the ledger entry (depth "auto" = release)
	const ledger = ledgerEntries(f.pi);
	assert.equal(ledger.length, 1);
	assert.deepEqual(ledger[0].data, { v: 1, kind: "depth", depth: "auto", ts: ledger[0].data?.ts });
});

test("setup glue: cancel at the first question — nothing is applied", async () => {
	const file = freshSettingsFile("{}");
	const f = makeFakeSetup(32_000, [{ kind: "cancel" }]);
	await load(f.pi, f.ctx, file);
	await samCmd(f.pi, f.ctx)("setup");

	assert.equal(f.questions.length, 1);
	assert.equal(ledgerEntries(f.pi).length, 0);
	assert.deepEqual(readSection(file), {});
	// the session_start banner is the first notify — the dialog's line is the rest
	const dialog = f.pi.notifyCalls.slice(1).map((n) => n.text);
	assert.equal(dialog.length, 1);
	assert.match(dialog[0], /cancelled \(nothing changed/);
});

test("setup glue: 'no' at the agreement step — nothing is persisted", async () => {
	const file = freshSettingsFile("{}");
	const f = makeFakeSetup(32_000, [
		{ kind: "select", value: "fast" },
		{ kind: "select", value: "apply-suggested" },
		{ kind: "select", value: "no-change" },
		{ kind: "select", value: "no" },
	]);
	await load(f.pi, f.ctx, file);
	await samCmd(f.pi, f.ctx)("setup");

	assert.equal(f.questions.length, 4);
	assert.equal(ledgerEntries(f.pi).length, 0, "the ledger entry is only written at apply");
	assert.deepEqual(readSection(file), {}, "nothing persisted on disagreement");
	assert.match(f.pi.notifyCalls[f.pi.notifyCalls.length - 1].text, /not applied \(nothing changed\)/);
});

test("setup glue: manual (b) — the editor inputs (empty = no change for that dial)", async () => {
	const file = freshSettingsFile("{}");
	const f = makeFakeSetup(32_000, [
		{ kind: "select", value: "no-change" },
		{ kind: "select", value: "manual" },
		{ kind: "select", value: "no-change" },
		{ kind: "select", value: "yes" },
	], ["10000", ""]);
	await load(f.pi, f.ctx, file);
	await samCmd(f.pi, f.ctx)("setup");

	assert.equal(f.editorCalls.length, 2, "one editor per covered dial");
	assert.deepEqual(readSection(file), { pressureHeadroom: 10_000 }, "only the entered value");
	assert.equal(ledgerEntries(f.pi).length, 0);
	assert.match(f.pi.notifyCalls[f.pi.notifyCalls.length - 1].text, /1 setting\(s\) saved to settings\.json/);
});

test("setup glue: unknown window — question (b) is skipped (fail-safe)", async () => {
	const file = freshSettingsFile("{}");
	const f = makeFakeSetup(undefined, [
		{ kind: "select", value: "no-change" },
		{ kind: "select", value: "no-change" },
		{ kind: "select", value: "yes" },
	]);
	await load(f.pi, f.ctx, file);
	await samCmd(f.pi, f.ctx)("setup");

	// nothing to set ⇒ the agreement step is skipped (2 questions: a, c)
	assert.equal(f.questions.length, 2, "(a) and (c) — (b) never asked, no agree step");
	assert.deepEqual(readSection(file), {});
	assert.match(f.pi.notifyCalls[f.pi.notifyCalls.length - 1].text, /nothing to change/);
});

test("setup glue: non-TUI mode — no dialog, the facts + suggestion printed", async () => {
	const file = freshSettingsFile("{}");
	const f = makeFakeSetup(32_000, []);
	f.ctx["mode"] = "print"; // hasUI stays true ⇒ emit routes to the fake ui.notify
	await load(f.pi, f.ctx, file);
	await samCmd(f.pi, f.ctx)("setup");

	assert.equal(f.questions.length, 0, "no dialog outside the TUI");
	assert.equal(ledgerEntries(f.pi).length, 0);
	assert.deepEqual(readSection(file), {});
	// the session_start banner + exactly ONE dialog line
	const dialog = f.pi.notifyCalls.slice(1).map((n) => n.text);
	assert.equal(dialog.length, 1);
	assert.match(dialog[0], /the guided dialog needs the TUI/);
	assert.match(dialog[0], /32000 tokens/);
	assert.match(dialog[0], /pressureHeadroom = 6016/);
	assert.match(dialog[0], /retireChars = 16000/);
});
