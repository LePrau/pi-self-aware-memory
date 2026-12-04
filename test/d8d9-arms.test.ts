/**
 * D8/D9 owed arms (v4-plan §9; the batch that must be green before any
 * battery rep — the run-sam-small-units-02 incident is the spec input:
 * close committed + audit complete + settle pending (the close's turn
 * never ended) → the native fold preempted the settle and folded the span
 * lossy, and the nudge guard (pendingCloses) sat silent ~36 min with no
 * trace). The arms re-demonstrate the invariants the incident broke, in
 * the fake harness (the suite never spawns a real process — the live
 * probes do that; v3 convention).
 *
 * ARM-1 (DECISIVE): close ⇒ settle at VERDICT (the settle boundary never
 * comes — the incident state) ⇒ compaction mid-flight ⇒ the takeover
 * summary carries the settlement line verbatim. This is the shape that
 * would have saved unit 1 in run-02.
 *
 * ARM-2: light-audit rung — `SAM_AUDIT_DEPTH=light` ⇒ the audit child gets
 * the LIGHT instruction (one turn, no tools, delivery-check-only); a
 * `NOT-YET-VERIFIED` reply is its contract and rides the settlement line +
 * the takeover. At `full` depth the same reply is a CONTRACT VIOLATION ⇒
 * the D9 hatch (UNVERIFIED (audit-failed)).
 *
 * ARM-3: the hatch — planted audit timeout ⇒ `UNVERIFIED (audit-failed)`
 * one-liner + the weak settlement commits AT CLOSE (stub + claims "verify
 * before acting") and the takeover (NO settle boundary in between) carries
 * it. The same-stub re-close then UPGRADES: the strong settlement appends
 * (naming the weak one in `supersedes`) and the LATEST wins at takeover —
 * the folded view keeps the strong line, not the weak one.
 *
 * ARM-4: the nudge guard (D9) — post-close, settle boundary never arrives,
 * zone in-band at ≥ W−2R + gap ≥ 20k ⇒ the `band` nudge FIRES (the old
 * pendingCloses guard is gone); under cooldown / below the floor it
 * stays silent (the 96k/105k shape), and a would-have-fired decision
 * caught by an audit guard is logged (suppressed ledger entry) at the
 * core level.
 *
 * Run: node --test test/*.test.ts
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

process.env["SAM_SETTINGS_JSON"] = JSON.stringify({ extensions: ["pi-self-aware-memory"] });
process.env["SAM_SUMMARY_MODE"] = "main"; // v0.0.25: this suite pins MAIN mode (the control arm); fork mode has its own tests + probe Runs D/E/F
// The nudge is ON by default (Paul, 2026-10-02) — assert the default, not
// an explicit env, so ARM-4 pins the shipped default.
delete process.env["SAM_NUDGE"];

import factory, { __setCloseAuditRunner, type CloseAuditRunner } from "../extensions/self-aware-memory/index.ts";
import { AUDIT_INSTRUCTION_PREFIX } from "../src/protocol.ts";
import { NUDGE_LEDGER_CUSTOM_TYPE, NUDGE_DEFERRED_CUSTOM_TYPE, decideNudge, createNudgeRuntime, nudgeLedgerEntry } from "../src/nudge.ts";

/* ── fakes (the close-audit.test.ts shape) ─────────────────────────────── */

interface PiEntry {
	id: string;
	type: "message" | "custom" | "custom_message" | "context_edit" | "compaction";
	message?: { role: string; content: unknown; timestamp?: number; toolCallId?: string; toolName?: string; isError?: boolean };
	customType?: string;
	data?: unknown;
	// v0.0.33: compaction-entry fields (the gate's input) + custom_message
	// fields (LLM-bound — distinct from the data-only `custom` kind).
	summary?: string;
	firstKeptEntryId?: string;
	content?: unknown;
	display?: boolean;
}
interface ToolResult { content: { type: string; text: string }[]; details?: unknown }
interface FakeToolDef {
	name: string;
	description?: string;
	executionMode?: string;
	execute: (toolCallId: string, params: { stub: string }, signal: AbortSignal, onUpdate: unknown, ctx: unknown) => Promise<ToolResult>;
}
interface FakePi {
	commands: Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>;
	tools: Map<string, FakeToolDef>;
	listeners: Map<string, ((event: unknown, ctx: unknown) => unknown)[]>;
	appended: { customType: string; data?: unknown }[];
	sent: { text: string; options?: { deliverAs?: string } }[];
	/** 2026-11-06: the custom-message channel (pi.sendMessage — the
	 *  deferred-nudge and fold-ack channel). v0.0.33: options
	 *  { triggerTurn: false } = the deferred append (never a turn — the
	 *  no-options form takes the steer branch while streaming, measured pi
	 *  1.5.x); options undefined is no longer produced by the extension. */
	customMessages: { message: { customType?: string; content?: string; display?: boolean; details?: unknown }; options?: { deliverAs?: string; triggerTurn?: boolean } }[];
	notifyCalls: { text: string; type?: string }[];
	branch: PiEntry[];
	contextUsage?: { tokens: number | null; contextWindow: number };
	idle: boolean;
}
function makeFakePi(branch: PiEntry[] = []): FakePi {
	return { commands: new Map(), tools: new Map(), listeners: new Map(), appended: [], sent: [], customMessages: [], notifyCalls: [], branch, idle: true };
}
let seq = 0;
const nextId = () => `a${++seq}`;
const msg = (role: string, content: unknown, extra: Record<string, unknown> = {}): PiEntry => ({ id: nextId(), type: "message", message: { role, content, timestamp: Date.now(), ...extra } });
function makeApi(f: FakePi) {
	return {
		registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => f.commands.set(name, def),
		registerTool: (def: FakeToolDef) => f.tools.set(def.name, def),
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
			const list = f.listeners.get(event) ?? [];
			list.push(handler);
			f.listeners.set(event, list);
		},
		appendEntry: (customType: string, data?: unknown) => {
			f.appended.push({ customType, data });
			f.branch.push({ id: nextId(), type: "custom", customType, data });
		},
		sendUserMessage: (text: string, options?: { deliverAs?: string }) => { f.sent.push({ text, options }); f.idle = false; },
		sendMessage: (message: { customType?: string; content?: string; display?: boolean; details?: unknown }, options?: { deliverAs?: string; triggerTurn?: boolean }) => { f.customMessages.push({ message, options }); },
	};
}
function makeFakeCtx(f: FakePi, sessionFile: string): Record<string, unknown> {
	return {
		ui: { notify: (text: string, type?: string) => f.notifyCalls.push({ text, type }) },
		mode: "tui",
		hasUI: true,
		cwd: "/tmp",
		isIdle: () => f.idle,
		// v0.0.37: pi's ExtensionContext.hasPendingMessages (the fold-ack
		// channel reads it; the fixture carries no user-queued work).
		hasPendingMessages: () => false,
		waitForIdle: async () => { f.idle = true; },
		sessionManager: {
			getBranch: () => f.branch,
			getEntry: (id: string) => f.branch.find((e) => e.id === id) ?? null,
			getSessionFile: () => sessionFile,
			getSessionDir: () => path.dirname(sessionFile),
			getLeafId: () => (f.branch.length > 0 ? f.branch[f.branch.length - 1].id : null),
		},
		model: { provider: "qube", id: "test-model" },
		getContextUsage: () => f.contextUsage,
	};
}
async function load(pi: FakePi, ctx: Record<string, unknown>): Promise<void> {
	factory(makeApi(pi) as never);
	const starts = pi.listeners.get("session_start") ?? [];
	assert.equal(starts.length, 1, "exactly one session_start listener");
	await starts[0]({ reason: "startup" }, ctx);
}
async function closeUnit(pi: FakePi, ctx: Record<string, unknown>, stub: string, toolCallId: string): Promise<ToolResult> {
	const tool = pi.tools.get("close_unit");
	assert.ok(tool, "the close_unit tool must be registered");
	const result = await tool.execute(toolCallId, { stub }, new AbortController().signal, undefined, ctx);
	pi.branch.push(msg("toolResult", (result.content[0] as { text: string }).text, { toolCallId, toolName: "close_unit", isError: false }));
	return result;
}
async function messageEnd(pi: FakePi, ctx: Record<string, unknown>, content: unknown, stopReason?: string): Promise<void> {
	const ends = pi.listeners.get("message_end") ?? [];
	assert.equal(ends.length, 1, "exactly one message_end listener");
	const m = { role: "assistant", content, timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }, ...(stopReason !== undefined ? { stopReason } : {}) };
	pi.branch.push({ id: nextId(), type: "message", message: m });
	await ends[0]({ message: m }, ctx);
}
/** Fire the message_end for the close's toolResult message (the real event
 * stream after a successful tool call; re-arms the nudge stretch). */
async function toolResultEnd(pi: FakePi, ctx: Record<string, unknown>, toolCallId: string): Promise<void> {
	const ends = pi.listeners.get("message_end") ?? [];
	assert.equal(ends.length, 1);
	const m = { role: "toolResult", content: [{ type: "text", text: "Unit 1 closed — audit VERIFIED (x)" }], toolCallId, toolName: "close_unit", isError: false, timestamp: Date.now() };
	pi.branch.push({ id: nextId(), type: "message", message: m });
	await ends[0]({ message: m }, ctx);
}
/** Option 2 (WISHLIST 2026-11-20): fire the turn_start event (the held
 *  nudge's release point — pi's inner iteration emits it AFTER
 *  prepareNextTurn's compaction + the queued fold ack, BEFORE the drain of
 *  queued steers: a steer queued at turn_start lands strictly after the
 *  ack of the same iteration). */
async function turnStart(pi: FakePi, ctx: Record<string, unknown>): Promise<void> {
	const starts = pi.listeners.get("turn_start") ?? [];
	assert.equal(starts.length, 1, "exactly one turn_start listener");
	await starts[0]({}, ctx);
}

/** D8/D9: fire the compaction takeover (session_before_compact) directly. */
async function compact(pi: FakePi, ctx: Record<string, unknown>, firstKeptEntryId: string): Promise<{ summary: string; firstKeptEntryId?: string; details?: unknown }> {
	const hooks = pi.listeners.get("session_before_compact") ?? [];
	assert.equal(hooks.length, 1, "exactly one session_before_compact listener");
	const out = (await hooks[0]({ preparation: { firstKeptEntryId, tokensBefore: 120000, previousSummary: undefined }, branchEntries: pi.branch as never }, ctx)) as
		| { compaction: { summary: string; firstKeptEntryId?: string; details?: unknown } }
		| undefined;
	assert.ok(out, "the branch carries a settlement ⇒ the takeover owns the summary");
	return out.compaction;
}
const samRecords = (pi: FakePi) => pi.appended.filter((a) => a.customType === "sam").map((a) => a.data as { kind: string; unitId?: number });
const nudgeRecords = (pi: FakePi) => pi.appended.filter((a) => a.customType === NUDGE_LEDGER_CUSTOM_TYPE).map((a) => a.data as Record<string, unknown>);

/* ── the scripted children + fork bank ──────────────────────────────────── */

const WORKDIR = fs.mkdtempSync(path.join(os.tmpdir(), "sam-d8d9-arms-"));
const MAIN_FILE = path.join(WORKDIR, "main.jsonl");
function writeFork(unitId: number, reply: string, name: string): string {
	const f = path.join(WORKDIR, name);
	const lines = [
		{ type: "session", id: "forkroot", version: 3, timestamp: "2026-10-02T00:00:00.000Z", cwd: WORKDIR },
		{ id: "instr", parentId: "forkroot", type: "message", message: { role: "user", content: `${AUDIT_INSTRUCTION_PREFIX} Unit ${unitId} was just closed. Audit the stub below.` } },
		{ id: "reply", parentId: "instr", type: "message", message: { role: "assistant", content: reply } },
	];
	fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
	return f;
}
interface ChildScript {
	prepare?: { code: number | null; stdout?: string; stderr?: string; timedOut?: boolean };
	audit?: { code: number | null; stdout?: string; stderr?: string; timedOut?: boolean };
	throw?: string;
	forkFile?: string;
}
function makeRunner(script: ChildScript): CloseAuditRunner {
	return {
		run: async (args, opts) => {
			if (opts.label.startsWith("close-audit-prepare")) {
				const s = script.prepare ?? { code: 0 };
				const forkFile = script.forkFile ?? path.join(WORKDIR, "fork.jsonl");
				const unitId = (opts.label.match(/u(\d+)$/) ?? [])[1] ?? "1";
				const stdout = s.stdout !== undefined ? s.stdout : "boot\n" + JSON.stringify({
					"sam-branch-prepare": { unitId: Number(unitId), forkFile, forkSessionId: `fork-${unitId}`, instruction: "[sam-audit] Unit " + unitId + " ..." },
				}) + "\n";
				return { code: s.code, stdout, stderr: s.stderr ?? "", timedOut: s.timedOut ?? false };
			}
			const s = script.audit ?? { code: 0 };
			return { code: s.code, stdout: s.stdout ?? "", stderr: s.stderr ?? "", timedOut: s.timedOut ?? false };
		},
	};
}

/* ── ARM-1 (DECISIVE): settle-at-verdict wins the race the fold won in
   run-02: the settle boundary never comes, the fold does — and the summary
   still carries the settlement line ──────────────────────────────────────── */

test("ARM-1 (decisive, the run-02 shape): close → NO settle boundary → compaction mid-flight → the takeover carries the settlement line verbatim", async () => {
	seq = 0;
	const reply = "VERIFIED\nFACTS: data.txt was written with 42\nEVIDENCE: MARKER-1";
	const fork = writeFork(1, reply, "arm1-fork.jsonl");
	__setCloseAuditRunner(makeRunner({ forkFile: fork }));
	try {
		const pi = makeFakePi([msg("user", "write data.txt with the number 42")]);
		pi.contextUsage = { tokens: 30000, contextWindow: 131072 };
		const ctx = makeFakeCtx(pi, MAIN_FILE);
		await load(pi, ctx);

		const res = await closeUnit(pi, ctx, "wrote data.txt with 42", "tc1");
		assert.match(res.content[0].text as string, /^Unit 1 closed — audit VERIFIED \([0-9a-f]{12}\) — stub: 1 line · 22 chars$/, "the one-liner is the v4 verified form");

		// D9: settlement + resolve committed AT VERDICT — the settle
		// boundary NEVER comes (the close's turn never ended — run-02).
		const settlement = samRecords(pi).find((r) => r.kind === "settlement") as { line: string; retrievalId: string };
		assert.ok(settlement, "the settlement is on the branch (verdict commit) — before any settle");
		assert.equal(samRecords(pi).filter((r) => r.kind === "settlement").length, 1, "exactly one settlement (no double commit)");

		// THE RACE: the compaction now (mid-flight; no settle in between).
		const taken = await compact(pi, ctx, pi.branch[1].id);
		assert.equal(taken.firstKeptEntryId, pi.branch[1].id, "pi's cut point rides through (channel B untouched)");
		const sum = taken.summary as string;
		// D11 (2026-10-02): no adjust_goal was called in the arm — the takeover
		// FALLBACK captures the goal (user input, verbatim) and it rides the summary
		// FIRST; the settlement block follows it (goal-first is the D11 shape).
		assert.ok(sum.startsWith("Goal (takeover fallback"), "the fallback goal block rides FIRST (takeover-derived — no adjust_goal in the arm)");
		assert.ok(sum.includes("USER INPUT: write data.txt with the number 42"), "the goal-defining user input is captured verbatim (D11 fallback)");
		assert.ok(samRecords(pi).some((r) => r.kind === "goal"), "the fallback goal is COMMITTED as a ledger record (durable, append-only — the D9 hatch pattern)");
		assert.ok(sum.includes(`## u1 — VERIFIED · ${settlement.retrievalId}`), "unit-numbered settlement block follows the goal block (2026-10-05 markup)");
		assert.ok(sum.includes("**FACTS**\n- data.txt was written with 42"), "FACTS survives the fold VERBATIM (channel A) — the run-02 loss does not happen (2026-10-05 markup: heading + bullet)");
		assert.ok(sum.includes("**EVIDENCE**\n- MARKER-1"), "EVIDENCE survives the fold verbatim");
		assert.ok(Object.keys(taken.details ?? {}).length > 0, "the retrieval details slot is first-class");
	} finally {
		__setCloseAuditRunner(null);
	}
});

/* ── ARM-2: the light rung (D8) + the full-depth contract ───────────────── */

test("ARM-2a (light rung): SAM_AUDIT_DEPTH=light ⇒ LIGHT instruction (one turn, no tools); NOT-YET-VERIFIED is its contract and rides settlement + takeover", async () => {
	seq = 0;
	const reply = "NOT-YET-VERIFIED: files: 3/3 present; statements: delivered";
	const fork = writeFork(1, reply, "arm2a-fork.jsonl");
	const runner = makeRunner({ forkFile: fork });
	__setCloseAuditRunner(runner);
	const prompts: string[] = [];
	const wrapped: CloseAuditRunner = {
		run: async (args, opts) => {
			const p = args.indexOf("-p");
			if (p !== -1) prompts.push(args[p + 1]);
			return runner.run(args, opts);
		},
	};
	__setCloseAuditRunner(wrapped);
	try {
		process.env["SAM_AUDIT_DEPTH"] = "light";
		const pi = makeFakePi([msg("user", "write data.txt with the number 42")]);
		pi.contextUsage = { tokens: 30000, contextWindow: 131072 };
		const ctx = makeFakeCtx(pi, MAIN_FILE);
		await load(pi, ctx);

		const res = await closeUnit(pi, ctx, "wrote data.txt with 42", "tc1");
		const auditPrompt = prompts.find((p) => p.includes("Light AUDIT".toUpperCase()) || p.includes("LIGHT AUDIT")) ?? prompts.at(-1);
		assert.ok(auditPrompt, "an audit instruction reached the child");
		assert.ok(auditPrompt.includes("LIGHT AUDIT"), "the child got the LIGHT instruction (not the full audit)");
		assert.ok(auditPrompt.includes("NO tool calls"), "light contract: one turn, zero tool calls");

		assert.match(res.content[0].text as string, /^Unit 1 closed — audit NOT-YET-VERIFIED: files: 3\/3 present; statements: delivered \([0-9a-f]{12}\)\./);
		assert.match(res.content[0].text as string, /verify them before acting/);

		const settlement = samRecords(pi).find((r) => r.kind === "settlement") as unknown as { verdict: string; line: string };
		assert.equal(settlement.verdict, "NOT-YET-VERIFIED", "the settlement records the light verdict");
		assert.match(settlement.line, /NOT-YET-VERIFIED: wrote data\.txt with 42 · files: 3\/3 present; statements: delivered — unmarked claims: verify before acting/);

		const taken = await compact(pi, ctx, pi.branch[1].id);
		// D11 batch (2026-10-02): the weak block — STUB parity with the D9
		// hatch (Paul's content-survival contract) + the delivery note.
		const sumW = taken.summary as string;
		assert.ok(sumW.includes("**STUB**\n- wrote data.txt with 42"), "the stub is pinned into the weak block (D9-hatch parity) — the model's own claims survive (2026-10-05 markup: heading + bullet)");
		assert.ok(sumW.includes("**DELIVERY**\n- files: 3/3 present; statements: delivered — unmarked claims: verify before acting"), "the delivery note rides the weak block verbatim");
	} finally {
		delete process.env["SAM_AUDIT_DEPTH"];
		__setCloseAuditRunner(null);
	}
});

test("ARM-2b (full-depth contract, v0.0.11 — Paul: a completed full audit that verified nothing is NOT-YET-VERIFIED, not a contract violation): the honest weakest rung settles NOT-YET-VERIFIED (re-auditable); the D9 hatch stays reserved for audit-PROCESS failures (timeout / missing / truncated / unparseable reply)", async () => {
	seq = 0;
	const fork = writeFork(1, "NOT-YET-VERIFIED: files: 3/3 present; statements: delivered", "arm2b-fork.jsonl");
	__setCloseAuditRunner(makeRunner({ forkFile: fork }));
	try {
		process.env["SAM_AUDIT_DEPTH"] = "full";
		const pi = makeFakePi([msg("user", "write data.txt")]);
		pi.contextUsage = { tokens: 30000, contextWindow: 131072 };
		const ctx = makeFakeCtx(pi, MAIN_FILE);
		await load(pi, ctx);

		const res = await closeUnit(pi, ctx, "wrote data.txt", "tc1");
		assert.match(res.content[0].text as string, /^Unit 1 closed — audit NOT-YET-VERIFIED: files: 3\/3 present; statements: delivered \([0-9a-f]{12}\)\./);
		assert.match(res.content[0].text as string, /verify them before acting/);
		assert.match(res.content[0].text as string, /To re-audit, call close_unit again with the same stub — depth: 'medium' \(quick check\) or 'light' \(settle cheaply\), or 'full' again \(or run \/sam reaudit 1\)\./, "full-depth NYV offers re-audits at any rung (v0.0.14: downgrades included — a cheaper rung can settle the unit)");
		const settlement = samRecords(pi).find((r) => r.kind === "settlement") as unknown as { verdict: string; line: string };
		assert.equal(settlement.verdict, "NOT-YET-VERIFIED", "the honest weakest rung settled (not the process-failure hatch)");
		assert.match(settlement.line, /NOT-YET-VERIFIED: wrote data\.txt · files: 3\/3 present; statements: delivered — unmarked claims: verify before acting/);
	} finally {
		delete process.env["SAM_AUDIT_DEPTH"];
		__setCloseAuditRunner(null);
	}
});

/* ── ARM-3: the hatch + the weak→strong upgrade (append-only, latest wins) ─ */

test("ARM-8 (decision-in-ledger, 2026-10-03 — Paul: 'use the totalTokens formula in both places; let us also transfer the decision into the ledger'): the close record carries depth + zone + the exact tokens + the ruler; the dispatched rung matches the recorded depth (agreement by construction, both auto-dial geometry points)", async () => {
	seq = 0;
	const prompts: string[] = [];
	const wrap = (r: CloseAuditRunner): CloseAuditRunner => ({ run: async (args, opts) => { const p = args.indexOf("-p"); if (p !== -1) prompts.push(args[p + 1]); return r.run(args, opts); } });

	// Arm A — calm close (30,000 < band 98,304 @ W=131,072), AUTO dial ⇒ depth medium (below band, 2026-10-17), and the child got the MEDIUM audit (not LIGHT)
	{
		const fork = writeFork(1, "VERIFIED\nFACTS: data.txt written with 42\nEVIDENCE: MARKER-1", "arm8a-fork.jsonl");
		__setCloseAuditRunner(wrap(makeRunner({ forkFile: fork })));
		const pi = makeFakePi([msg("user", "write data.txt with the number 42")]);
		pi.contextUsage = { tokens: 30_000, contextWindow: 131_072 };
		const ctx = makeFakeCtx(pi, MAIN_FILE);
		await load(pi, ctx);
		await closeUnit(pi, ctx, "wrote data.txt with 42", "tc1");
		const close = samRecords(pi).find((r) => r.kind === "close") as unknown as { depth?: string; depthZone?: string; ctxTokens?: number | null; depthRuler?: string };
		assert.equal(close.depth, "medium", "recorded: medium (below band, 2026-10-17)");
		assert.equal(close.depthZone, "calm", "recorded: calm");
		assert.equal(close.ctxTokens, 30_000, "recorded: the exact tokens the decision used");
		assert.match(String(close.depthRuler), /totalTokens \|\| input\+output\+cacheRead\+cacheWrite/, "recorded ruler names the formula (provenance for the battery)");
		const auditPrompt = prompts.at(-1) as string;
		assert.ok(auditPrompt.includes("MEDIUM AUDIT (the routine close)"), "dispatched: the MEDIUM audit (matches the recorded depth)");
	}

	// Arm B — watch close (100,000 ≥ band 98,304), AUTO dial ⇒ depth light, and the child got the LIGHT audit
	{
		const fork = writeFork(1, "NOT-YET-VERIFIED: files: 1/1 present; statements: delivered", "arm8b-fork.jsonl");
		prompts.length = 0;
		__setCloseAuditRunner(wrap(makeRunner({ forkFile: fork })));
		const pi = makeFakePi([msg("user", "write data.txt with the number 42")]);
		pi.contextUsage = { tokens: 100_000, contextWindow: 131_072 };
		const ctx = makeFakeCtx(pi, MAIN_FILE);
		await load(pi, ctx);
		await closeUnit(pi, ctx, "wrote data.txt with 42", "tc1");
		const close = samRecords(pi).find((r) => r.kind === "close") as unknown as { depth?: string; depthZone?: string; ctxTokens?: number | null; depthRuler?: string };
		assert.equal(close.depth, "light", "recorded: light");
		assert.equal(close.depthZone, "watch", "recorded: watch");
		assert.equal(close.ctxTokens, 100_000, "recorded: the exact tokens the decision used");
		const auditPrompt = prompts.at(-1) as string;
		assert.ok(auditPrompt.includes("LIGHT AUDIT"), "dispatched: the LIGHT audit (matches the recorded depth)");
	}
	__setCloseAuditRunner(null);
});

test("ARM-3 (hatch + upgrade): planted audit timeout ⇒ UNVERIFIED (audit-failed) commits AT CLOSE; the takeover (no settle) carries it; the same-stub re-close upgrades — latest wins at takeover", async () => {
	seq = 0;
	const goodReply = "VERIFIED\nFACTS: data.txt was written with 42\nEVIDENCE: MARKER-1";
	writeFork(1, goodReply, "arm3-fork.jsonl");
	const goodFork = path.join(WORKDIR, "arm3-fork.jsonl");

	// phase 1: the audit TIMES OUT ⇒ the hatch
	__setCloseAuditRunner(makeRunner({ audit: { code: null, timedOut: true } }));
	const pi = makeFakePi([msg("user", "write data.txt with the number 42")]);
	pi.contextUsage = { tokens: 30000, contextWindow: 131072 };
	const ctx = makeFakeCtx(pi, MAIN_FILE);
	await load(pi, ctx);

	const r1 = await closeUnit(pi, ctx, "wrote data.txt with 42", "tc1");
	assert.match(r1.content[0].text as string, /^Unit 1 closed — audit UNVERIFIED \(audit-failed: .+; audit-timeout\)\./);
	const weak = samRecords(pi).find((r) => r.kind === "settlement") as unknown as { verdict: string; line: string; retrievalId: string };
	assert.equal(weak?.verdict, "UNVERIFIED-AUDIT-FAILED", "the hatch settlement committed at close time");
	assert.match(weak?.line as string, /UNVERIFIED-AUDIT-FAILED: wrote data\.txt with 42/); // the stub's content survives verbatim
	assert.match(weak?.line as string, /claims UNVERIFIED: verify before acting/);

	// phase 2: the fold comes — NO settle boundary in between (the run-02
	// state): the weak settlement still rides channel A
	const taken1 = await compact(pi, ctx, pi.branch[1].id);
	const sumW = taken1.summary as string;
	assert.ok(sumW.includes("**STUB**\n- wrote data.txt with 42"), "the weak settlement's stub survives the fold (content survival — Paul's contract)");
	assert.ok(sumW.includes("claims UNVERIFIED: verify before acting"), "the hatch verdict rides the block (bold-claim-us-with-caution)");

	// phase 3: the D5/D9 upgrade lever — same-stub re-close; the audit now succeeds
	__setCloseAuditRunner(makeRunner({ forkFile: goodFork }));
	const r2 = await closeUnit(pi, ctx, "wrote data.txt with 42", "tc2");
	assert.match(r2.content[0].text as string, /^Unit 1 closed — audit VERIFIED \([0-9a-f]{12}\) — stub: 1 line · 22 chars$/, "still UNIT 1 — the upgrade did not mint unit 2");
	const settlements = (samRecords(pi).filter((r) => r.kind === "settlement") as { verdict: string; line: string; supersedes?: string; retrievalId: string }[]);
	assert.equal(settlements.length, 2, "append-only: the weak stays, the strong appends");
	assert.equal(settlements[0].verdict, "UNVERIFIED-AUDIT-FAILED");
	assert.equal(settlements[1].verdict, "VERIFIED");
	assert.equal(settlements[1].supersedes, settlements[0].retrievalId, "the strong settlement names the weak one it replaces");
	assert.equal(samRecords(pi).filter((r) => r.kind === "close").length, 1, "one close record (the upgrade reused the unit)");

	// phase 4: the next fold keeps the LATEST (strong) line — not the weak one
	const taken2 = await compact(pi, ctx, pi.branch[2].id);
	const sumS = taken2.summary as string;
	assert.ok(sumS.includes("**FACTS**\n- data.txt was written with 42"), "the strong settlement's content rides channel A");
	assert.ok(sumS.includes("— VERIFIED"), "the strong verdict rides the block");
	assert.ok(settlements[1].retrievalId !== undefined);
	assert.ok(!sumS.includes(settlements[0].retrievalId), "latest-per-unit: the weak BLOCK is superseded in the summary (the weak id is absent — the word may occur in other sections, incl. ORPHANED, but the weak settlement does not ride)");
	assert.ok(sumS.includes(settlements[1].retrievalId), "the strong block rides (its id is present)");
});

/* ── ARM-4: the nudge guard (D9) — the run-02 ~36-min blind window ───────── */

test("ARM-4 (nudge guard): post-close, settle boundary never arrived, zone in-band: the `band` nudge FIRES (the old pendingCloses guard is gone); v0.0.50: the fold offer is no longer a nudge — it rode the close RESULT (the close at 80k is beyond 50% of the 131k window — the `half` default), and at LOW pressure right after the close NOTHING fires (gap 0 < floor): the band fires only once the gap crosses the floor", async () => {
	seq = 0;
	const fork = writeFork(1, "VERIFIED\nFACTS: data.txt was written with 42", "arm4-fork.jsonl");
	__setCloseAuditRunner(makeRunner({ forkFile: fork }));
	try {
		const goalAnchor = { id: "goal-anchor", type: "custom", customType: "sam", data: { v: 1, kind: "goal", text: "the standing goal", ts: 1, basis: "adjust-goal" } }; // a stored goal ⇒ the 2026-10-04 close-time goal nudge retires — this test pins the band/zone guard, not the goal offer
		// The big assistant message (90k chars = 22.5k tokens) makes the
		// branch compactable (≥ PI_DEFAULT_KEEP_RECENT_TOKENS = 20k tokens
		// since the last compaction — below that, pi's manual fold throws
		// "Nothing to compact").
		const pi = makeFakePi([msg("user", "write data.txt with the number 42"), msg("assistant", "x".repeat(90_000)), goalAnchor]);
		pi.contextUsage = { tokens: 80000, contextWindow: 131072 };
		const ctx = makeFakeCtx(pi, MAIN_FILE);
		await load(pi, ctx);

		// The close (the run-02 state: settle boundary never arrives — under
		// the OLD guard, pendingCloses stayed non-empty and every nudge
		// decision after this was swallowed silently).
		const res = await closeUnit(pi, ctx, "wrote data.txt with 42", "tc1");
		assert.match(res.content[0].text as string, /^Unit 1 closed — audit VERIFIED/, "the close settled at verdict (so there is nothing pending to suppress)");
		// v0.0.50: the fold offer rides the close RESULT (the close is a
		// contract-fulfilling VERIFIED at 80k > 131072/2 = 65536 — beyond
		// 50% of the window, the `half` default): the offer joins the
		// result as a second line.
		assert.match(res.content[0].text as string, /a clean fold point: call fold_now/, "the fold offer rode the close result (v0.0.50)");
		assert.equal(pi.sent.length, 0, "no nudge before the close");

		// The close's toolResult message ends the turn segment — the real
		// event stream (it re-arms the nudge stretch; without it the stale
		// pre-close baseline would leak into this test).
		await toolResultEnd(pi, ctx, "tc1");

		// Fresh stretch (the close re-armed it): the first observation
		// re-stamps the baseline — gap 0 ⇒ below the floor ⇒ NOTHING fires
		// (v0.0.50: the v0.0.31 standalone FOLD OFFER is gone — it was
		// already delivered in the close result; the band needs the gap to
		// cross the floor first).
		pi.contextUsage = { tokens: 100000, contextWindow: 131072 }; // watch zone (≥ W−2R = 98304)
		await messageEnd(pi, ctx, "continuing the work"); // SETTLED (string content — no toolCall block)
		assert.equal(pi.sent.length, 0, "no sendUserMessage — a settled model must not trigger an SAM round");
		assert.equal(pi.customMessages.length, 0, "v0.0.50: LOW pressure right after the close ⇒ silence (the offer rode the close result)");
		assert.equal(nudgeRecords(pi).length, 0, "no ledger entry (silence is a decision not to act, not a suppression)");

		// The tail grows past the floor, still in-band (≥ W−2R): the `band`
		// urgency fires — THIS is the decision the run-02 guard swallowed
		// for ~36 minutes at 88–90%. The gap is measured from the close
		// baseline (100000): nudge fires never re-baseline (resetNudgeStretch
		// owns the re-stamp).
		pi.contextUsage = { tokens: 126000, contextWindow: 131072 }; // action zone (≥ W−R = 114688)
		await messageEnd(pi, ctx, "continuing the work"); // SETTLED (string content — no toolCall block)
		// 2026-11-06 (settled-model gate): the firing message settled ⇒ the
		// band nudge is DEFERRED (appended — never a turn); the FIRE decision
		// (this test's pin — post-close despite no settle boundary) stands.
		// The live channel has its own pin below (the two gate tests).
		assert.equal(pi.sent.length, 0, "no sendUserMessage — a settled model must not trigger an SAM round");
		assert.equal(pi.customMessages.length, 1, "the band nudge is APPENDED (the deferred channel)");
		assert.ok((pi.customMessages[0].message.content as string).startsWith("[sam-nudge]"), "the band nudge carries the provenance marker");
		assert.match(pi.customMessages[0].message.content as string, /climbing toward pi's compaction line/, "band wording: the imminent-fold warning");
		assert.deepEqual(pi.customMessages[0].options, { triggerTurn: false }, "v0.0.33: the explicit deferred channel — never a turn");
		assert.equal(nudgeRecords(pi).length, 1, "one ledger entry (the band — the fold offer is a close-result fact, not a nudge decision)");
		const rec = nudgeRecords(pi)[0] as { trigger: string; zone: string; gapTokens: number; deliverAs: string; suppressed?: boolean };
		assert.equal(rec.trigger, "band");
		assert.equal(rec.zone, "action");
		assert.equal(rec.gapTokens, 26000, "gap = observed ctx − the CLOSE baseline (126000 − 100000)");
		assert.equal(rec.deliverAs, "deferred", "the ledger records the deferred channel");
		assert.equal(rec.suppressed, undefined, "this entry is a fire, not a suppression");
	} finally {
		__setCloseAuditRunner(null);
	}
});

/* ── ARM-4c/4d: the fold offer's contract gate — the form decides (Paul 2026-11-21) ── */

test("ARM-4c (fold offer on a NOT-YET-VERIFIED close): a valid light verdict is a CONTRACT FULFILLMENT — the fold offer rides the close result just like a VERIFIED close (2026-11-21 ruling: only the audit-failed close offers nothing)", async () => {
	seq = 0;
	const fork = writeFork(1, "NOT-YET-VERIFIED: files: 1/1 present; statements: delivered", "arm4c-fork.jsonl");
	__setCloseAuditRunner(makeRunner({ forkFile: fork }));
	try {
		const goalAnchor = { id: "goal-anchor", type: "custom", customType: "sam", data: { v: 1, kind: "goal", text: "the standing goal", ts: 1, basis: "adjust-goal" } }; // a stored goal ⇒ the close-time goal nudge retires — this test pins the fold offer, not the goal
		// The big assistant message (90k chars = 22.5k tokens) makes the
		// branch compactable (≥ PI_DEFAULT_KEEP_RECENT_TOKENS = 20k tokens).
		const pi = makeFakePi([msg("user", "write data.txt with the number 42"), msg("assistant", "x".repeat(90_000)), goalAnchor]);
		pi.contextUsage = { tokens: 80000, contextWindow: 131072 };
		const ctx = makeFakeCtx(pi, MAIN_FILE);
		await load(pi, ctx);

		const res = await closeUnit(pi, ctx, "wrote data.txt with 42", "tc1");
		assert.match(res.content[0].text as string, /^Unit 1 closed — audit NOT-YET-VERIFIED: files: 1\/1 present; statements: delivered \([0-9a-f]{12}\)\./, "the close settled at the valid light verdict");
		// 2026-11-21 (Paul): NOT-YET-VERIFIED fulfills the contract — the offer
		// joins the result as a second line (80k > 131072/2 = 65536, compactable).
		assert.match(res.content[0].text as string, /a clean fold point: call fold_now/, "the fold offer rode the NYV close result (2026-11-21)");
	} finally {
		__setCloseAuditRunner(null);
	}
});

test("ARM-4d (fold offer on an UNVERIFIED audit-failed close): the only suppressed verdict — NO fold offer even in an offerable state (2026-11-21 ruling)", async () => {
	seq = 0;
	__setCloseAuditRunner(makeRunner({ audit: { code: null, timedOut: true } }));
	try {
		const goalAnchor = { id: "goal-anchor", type: "custom", customType: "sam", data: { v: 1, kind: "goal", text: "the standing goal", ts: 1, basis: "adjust-goal" } }; // a stored goal ⇒ the close-time goal nudge retires — this test pins the fold offer, not the goal
		const pi = makeFakePi([msg("user", "write data.txt with the number 42"), msg("assistant", "x".repeat(90_000)), goalAnchor]);
		pi.contextUsage = { tokens: 80000, contextWindow: 131072 };
		const ctx = makeFakeCtx(pi, MAIN_FILE);
		await load(pi, ctx);

		const res = await closeUnit(pi, ctx, "wrote data.txt with 42", "tc1");
		assert.match(res.content[0].text as string, /^Unit 1 closed — audit UNVERIFIED \(audit-failed: .+; audit-timeout\)\./, "the audit-failed close committed (the D9 hatch)");
		assert.ok(!res.content[0].text.includes("a clean fold point"), "NO fold offer on the audit-failed close (2026-11-21: the only suppressed verdict)");
	} finally {
		__setCloseAuditRunner(null);
	}
});

test("ARM-4b (suppression trace, core level): a would-have-fired decision caught by an audit guard leaves a `suppressed` ledger entry (F1 — the run-02 gap left none)", () => {
	/** D9: a suppressed decision's ledger shape (what the wiring records). */
	const base = {
		enabled: true,
		closeDial: true,
		zone: "action" as const,
		st: createNudgeRuntime(),
		contextTokens: 120000,
		gapFloorTokens: 20000,
		toolCallFloor: 15,
		thinkingFloor: 5000, // Paul's 2026-10-02 default (2–3 medium turns or one big turn)
	};
	const free = decideNudge({ ...base, auditInFlight: false, auditFork: false });
	assert.equal(free.fire, true, "without a guard, the in-band over-floor decision fires");
	const held = decideNudge({ ...base, auditInFlight: true, auditFork: false });
	assert.equal(held.fire, false);
	if (held.fire === false) assert.equal(held.why, "audit-in-flight");
	const heldFork = decideNudge({ ...base, auditInFlight: false, auditFork: true });
	assert.equal(heldFork.fire, false);
	if (heldFork.fire === false) assert.equal(heldFork.why, "audit-fork");

	// the suppressed decision's ledger shape (what the wiring records):
	const entry = nudgeLedgerEntry({
		trigger: "band",
		now: Date.now(),
		zone: "action",
		tokens: 120000,
		contextWindow: 131072,
		gapTokens: 40000,
		reasoningChars: 0,
		suppressed: true,
		suppressReason: "audit-in-flight",
		suppressDetail: "band-pressure (zone=action, gap=40000, floor=20000)",
	});
	assert.equal(entry.suppressed, true);
	assert.equal(entry.suppressReason, "audit-in-flight");
	assert.match(entry.suppressDetail as string, /band-pressure/);
	// and a fire entry carries NO suppression marker (the two stay
	// distinguishable in the readout — F1):
	const fire = nudgeLedgerEntry({ trigger: "band", now: Date.now(), zone: "action", tokens: 120000, contextWindow: 131072, gapTokens: 40000, reasoningChars: 0 });
	assert.equal(fire.suppressed, undefined);
});

/* ── ARM-2c: the settle-dispatch anomaly (run-03 [201]–[204] wave) ──────── */

/** Fire the settle boundary (the drain backstop for staged items). */
async function settle(pi: FakePi, ctx: Record<string, unknown>): Promise<unknown> {
	const settles = pi.listeners.get("agent_before_settle") ?? [];
	assert.equal(settles.length, 1, "exactly one agent_before_settle listener");
	return (settles[0] as (e: unknown, c: unknown) => unknown)({ turn: 1 }, ctx);
}

/* The run-03 anomaly (measured, main-221 [201]–[204], 03:19:37): after the D9
   weak verdict-commit SUCCEEDED, the staged item was never dequeued, so the
   settle-boundary drain re-committed it — a duplicate settlement with
   `supersedes === own id` (weak-over-weak — a wave that adds no information).
   Fix shipped in this batch (a: dequeue on success; b: weak items never
   re-commit over an existing settlement, both commit paths). This arm re-
   demonstrates the invariant end-to-end: weak verdict-commit at close ⇒ the
   settle boundary adds NOTHING (no second settlement, no new resolve, the
   weak line stays the one for the unit — still upgradable by a strong audit).
   */
test("ARM-2c (anomaly guard, run-03 [201]–[204] shape): a committed weak settlement is FINAL against weak — the settle backstop never emits a self-superseded wave (dequeue-on-success + weak-over-weak guard)", async () => {
	seq = 0;
	const fork = writeFork(1, "NOT-YET-VERIFIED: files: 3/3 present; statements: delivered", "arm2c-fork.jsonl");
	__setCloseAuditRunner(makeRunner({ forkFile: fork }));
	try {
		process.env["SAM_AUDIT_DEPTH"] = "light";
		const pi = makeFakePi([msg("user", "write data.txt with the number 42")]);
		pi.contextUsage = { tokens: 30000, contextWindow: 131072 };
		const ctx = makeFakeCtx(pi, MAIN_FILE);
		await load(pi, ctx);

		const res = await closeUnit(pi, ctx, "wrote data.txt with 42", "tc1");
		assert.match(res.content[0].text as string, /^Unit 1 closed — audit NOT-YET-VERIFIED/, "the weak verdict committed");
		const before = samRecords(pi);
		assert.equal(before.filter((r) => r.kind === "settlement").length, 1, "one weak settlement at verdict-commit");
		assert.equal(before.filter((r) => r.kind === "resolve").length, 1, "its resolve pair committed (canonical order)");

		// The close's toolResult ends the turn segment (the real event stream).
		await toolResultEnd(pi, ctx, "tc1");

		// THE BACKSTOP: the settle boundary fires (the run-03 shape — it came
		// right after the verdicts). It must not re-commit the unit.
		await settle(pi, ctx);

		const after = samRecords(pi);
		assert.equal(after.filter((r) => r.kind === "settlement").length, 1, "no second settlement — the self-superseded wave (run-03 [201]–[204]) does not happen");
		assert.equal(after.filter((r) => r.kind === "resolve").length, 1, "no duplicate resolve");
		const s = after.find((r) => r.kind === "settlement") as unknown as { supersedes?: string | null; retrievalId: string };
		assert.ok(s.supersedes === undefined || s.supersedes === null || (typeof s.supersedes === "string" && s.supersedes !== s.retrievalId), "never supersedes === own id (a weak-over-weak wave carries no meaning)");
	} finally {
		delete process.env["SAM_AUDIT_DEPTH"];
		__setCloseAuditRunner(null);
	}
});

/* ── ARM-5 (pre-TUI extension, Paul's GO 2026-10-02 — the battery rep-4 shape
   measured live): a fold BEFORE the first close (no settlement, no adjust_goal,
   but real user input present) used to fall through to pi's lossy native
   summary (fromHook=false, empty map; rep 4 folded at 32,984 tok 17 s before
   the model's first close). The unconditional goal fallback now engages the
   takeover on every content-bearing fold — goal at the HEAD, zero settlements,
   zero model calls. A truly empty branch (no user input) stays the control arm. ── */

test("ARM-5 (pre-TUI, rep-4 shape): fold before the first close is takeover-owned (fallback goal FIRST, zero settlements, committed goal record); a truly empty branch stays the control arm (undefined → pi's own path)", async () => {
	const pi = makeFakePi([
		msg("user", "verify the deployment and update the runbook"),
		msg("assistant", "Starting the verification of the deployment."),
	]);
	pi.contextUsage = { tokens: 32000, contextWindow: 49152 }; // rep-4 zone: past the 49k geometry's fold line
	const ctx = makeFakeCtx(pi, MAIN_FILE);
	await load(pi, ctx);

	const hooks = pi.listeners.get("session_before_compact") ?? [];
	assert.equal(hooks.length, 1);
	const out = (await hooks[0]({ preparation: { firstKeptEntryId: pi.branch[1].id, tokensBefore: 32984, previousSummary: undefined }, branchEntries: pi.branch as never }, ctx)) as
		| { compaction: { summary: string; firstKeptEntryId?: string; details?: unknown } }
		| undefined;
	assert.ok(out, "the takeover ENGAGES pre-first-close (pre-TUI extension — the pre-fix gate returned undefined here and the span went through pi's lossy native summary; measured battery rep 4)");
	const sum = out!.compaction.summary;
	assert.ok(sum.startsWith("Goal (takeover fallback"), "the fallback goal block rides FIRST");
	assert.ok(sum.includes("USER INPUT: verify the deployment and update the runbook"), "the goal-defining input is captured verbatim (D11 fallback)");
	assert.ok(sum.includes("AGENT TURN 1: Starting the verification of the deployment."), "the one agent turn is captured verbatim (n = 1)");
	assert.ok(!sum.includes("SAM settlement record"), "zero settlements: the goal-only summary carries no settlement section");
	const det = out!.compaction.details as { sam?: { settlements?: unknown[]; goal?: { basis?: string } } };
	assert.ok(det?.sam, "the details slot carries the sam meta (F1 provenance — the compaction entry stands alone)");
	assert.deepEqual(det.sam!.settlements, [], "the settlement map is empty (goal-only takeover)");
	assert.equal(det.sam!.goal?.basis, "takeover-fallback", "the goal meta basis is labelled");
	assert.ok(samRecords(pi).some((r) => r.kind === "goal"), "the fallback goal is COMMITTED as a ledger record (durable, append-only — the D9 hatch pattern)");

	// Control arm residual: a truly empty branch (no user input to derive a goal
	// from, no settlement) still passes through pi's own summarization untouched.
	const pi2 = makeFakePi([]);
	const ctx2 = makeFakeCtx(pi2, MAIN_FILE);
	await load(pi2, ctx2);
	const hooks2 = pi2.listeners.get("session_before_compact") ?? [];
	const out2 = (await hooks2[0]({ preparation: { firstKeptEntryId: "x", tokensBefore: 100, previousSummary: undefined }, branchEntries: pi2.branch as never }, ctx2)) as unknown;
	assert.equal(out2, undefined, "control arm: nothing preservable ⇒ pi's own path (the F1 fail-open safety net is unchanged)");
});

/* ── cleanup ─────────────────────────────────────────────────────────────── */

/* ── ARM-6 (orphan hatch, GO 2026-10-02): unclosed work at fold time is
   conserved deterministically (no LLM call) — skeleton + last model text
   ride the summary, the record commits, the raw span rides the tombstone,
   and the retrieval + exact-anchor slice work ─────────────────────────── */

test("ARM-6 (orphan hatch): close ⇒ unclosed follow-up work ⇒ fold ⇒ the ORPHANED zone rides the summary (goal-first unchanged), the raw span is banked + anchor-retrievable", async () => {
	seq = 0;
	const reply = "VERIFIED\nFACTS: data.txt was written with 42\nEVIDENCE: MARKER-1";
	const fork = writeFork(1, reply, "arm6-fork.jsonl");
	__setCloseAuditRunner(makeRunner({ forkFile: fork }));
	try {
		const pi = makeFakePi([msg("user", "write data.txt with the number 42, and later check audit/latency.md")]);
		pi.contextUsage = { tokens: 30000, contextWindow: 131072 };
		const ctx = makeFakeCtx(pi, MAIN_FILE);
		await load(pi, ctx);

		await closeUnit(pi, ctx, "wrote data.txt with 42", "tc1");
		// The turn the fallback goal captures (first assistant TEXT turn after
		// the goal-defining input — excluded from the orphan zone by design):
		pi.branch.push(msg("assistant", [{ type: "text", text: "Unit 1 done — data.txt written with 42." }]));
		// Unclosed follow-up work (zone material: not in any close span, not the goal turn):
		pi.branch.push(msg("assistant", [
			{ type: "toolCall", name: "read", arguments: { path: "audit/latency.md" } },
			{ type: "text", text: "the latency table says 4123 + 98356 — I have not closed this yet" },
		]));
		// v0.0.36 (Paul's option 2): a further user input lands AFTER the follow-up
		// work, and pi's cut is beyond it — the fold STRADDLES: the follow-up work
		// is before the cut (LOST ⇒ zone material), the last user input is inside
		// the kept tail (never claimed). The pre-v0.0.36 fixture cut at the follow-up
		// work itself, so the zone contained context that pi keeps in the live
		// context — exactly the over-inclusion v0.0.36 removes.
		const nextInput = msg("user", "and one more thing, please");
		pi.branch.push(nextInput);

		const taken = await compact(pi, ctx, nextInput.id);
		const sum = taken.summary as string;
		assert.ok(sum.startsWith("Goal (takeover fallback"), "the goal keeps the HEAD (D11 — the orphan block is weak material, after the settlements)");
		assert.ok(sum.includes("## ORPHANED AT FOLD"), "the ORPHANED section renders as a heading (labelled, per Paul's 'orphaned'); 2026-10-05 markup");
		assert.ok(sum.includes("NOT audited, NOT-YET-SETTLED"), "the disposition hint is there (UNVERIFIED — ignore, re-derive, or check)");
		assert.ok(sum.includes("**CALLS**\n- read(audit/latency.md)"), "the bare skeleton of the unclosed calls (one bullet per call)");
		assert.ok(sum.includes("**FILES**\n- audit/latency.md"), "the touched files (re-read index)");
		assert.ok(sum.includes("**LAST MODEL TEXT**\nthe latency table says 4123 + 98356 — I have not closed this yet"), "the zone's last model text, verbatim");
		const orphanRec = samRecords(pi).find((r) => r.kind === "orphan") as
			| { retrievalId: string; foldId: string; entryIds: string[]; lastText?: string }
			| undefined;
		assert.ok(orphanRec, "the orphan record committed (append-only; upgradable — a later close supersedes via latest-wins)");
		assert.ok(sum.includes(orphanRec.retrievalId), "the summary carries the retrieval id");
		const details = (taken.details ?? {}) as { sam?: { orphan?: { retrievalId: string } } };
		assert.equal(details.sam?.orphan?.retrievalId, orphanRec.retrievalId, "details carries the orphan meta (F1: the compaction entry stands alone)");

		// The raw span is banked in the tombstone (the handler wrote it this fold)
		assert.ok(fs.existsSync(path.join(WORKDIR, "sam-tombstones", `tombstone-${orphanRec.foldId}.jsonl`)), "the tombstone exists for the fold");

		// sam_retrieve: the orphan id resolves to the RAW zone (not a prose summary),
		// and the exact-anchor slice returns a window, not the whole bank.
		const tool = pi.tools.get("sam_retrieve");
		assert.ok(tool, "the sam_retrieve tool is registered");
		const sig = new AbortController().signal;
		const full = await tool.execute("t-arm6a", { id: orphanRec.retrievalId }, sig, undefined, ctx);
		const fullText = (full.content[0] as { text: string }).text;
		assert.ok(fullText.includes("the latency table says 4123 + 98356"), "the raw zone is retrievable by the orphan id");
		assert.ok(fullText.includes("NOT audited"), "the tombstone view stays labelled UNVERIFIED");
		assert.ok(!fullText.includes("MARKER-1"), "the settled unit's audit fork is NOT in the orphan zone (settled content stays on its own channel)");
		const win = await tool.execute("t-arm6b", { id: orphanRec.retrievalId, anchor: "latency table says" }, sig, undefined, ctx);
		const winText = (win.content[0] as { text: string }).text;
		assert.ok(winText.includes("[hit L"), "the exact-anchor window slices the banked content");
		assert.ok(winText.includes("first exact match"), "the match is labelled (deterministic, first occurrence)");
		const miss = await tool.execute("t-arm6c", { id: orphanRec.retrievalId, anchor: "definitely-absent-xyz" }, sig, undefined, ctx);
		assert.ok(((miss.content[0] as { text: string }).text).startsWith("ANCHOR NOT FOUND"), "anchor miss ⇒ the actionable message (no fuzzy, never an error)");
	} finally {
		__setCloseAuditRunner(null);
	}
});

/* ── ARM-6b (v0.0.36, Paul's option 2, 2026-11-15): the SAFE fold — pi's cut is
   at the close's own toolResult, so the whole open span (goal turn + follow-up
   work) sits inside the kept raw tail and nothing leaves the live context ⇒ NO
   orphan record at all (no record, no unitId bump, no ORPHANED section). The
   kept work is simply still there — the next close proceeds as if no fold had
   happened (no id gap). Measured driver: u143/u146 — 100% of safe folds used
   to mint such an artifact. ── */
test("ARM-6b (v0.0.36 safe fold): open span fully inside the kept tail ⇒ no orphan record, no ORPHANED section, no unitId gap", async () => {
	seq = 0;
	const fork = writeFork(1, "VERIFIED\nFACTS: data.txt was written with 42\nEVIDENCE: MARKER-1", "arm6b-fork.jsonl");
	__setCloseAuditRunner(makeRunner({ forkFile: fork }));
	try {
		const pi = makeFakePi([msg("user", "write data.txt with the number 42, and later check audit/latency.md")]);
		pi.contextUsage = { tokens: 30000, contextWindow: 131072 };
		const ctx = makeFakeCtx(pi, MAIN_FILE);
		await load(pi, ctx);

		await closeUnit(pi, ctx, "wrote data.txt with 42", "tc1");
		const closeToolResultId = pi.branch[pi.branch.length - 1].id; // the close's toolResult — the last close boundary
		// The open span (kept in the live context by the cut below):
		pi.branch.push(msg("assistant", [{ type: "text", text: "Unit 1 done — data.txt written with 42." }]));
		pi.branch.push(msg("assistant", [
			{ type: "toolCall", name: "read", arguments: { path: "audit/latency.md" } },
			{ type: "text", text: "the latency table says 4123 + 98356 — I have not closed this yet" },
		]));

		// SAFE fold: pi's cut AT the close's toolResult — everything from there on
		// (the whole open span) is inside the kept raw tail ⇒ nothing lost.
		const taken = await compact(pi, ctx, closeToolResultId);
		const sum = taken.summary as string;
		assert.ok(!sum.includes("## ORPHANED AT FOLD"), "no ORPHANED section — nothing left the live context");
		assert.equal(samRecords(pi).filter((r) => r.kind === "orphan").length, 0, "no orphan record minted (the u143/u146 bookkeeping artifact is gone)");
		assert.ok(samRecords(pi).every((r) => r.unitId !== 2), "no unitId consumed — no id gap for the next close");

		// The kept span is live context: the next close proceeds as if no fold had
		// happened (span from the last close boundary — take-over, verified in the
		// fold site: orphan units never block a close, and here there is none).
		pi.branch.push(msg("user", "and now the second task, done in full"));
		const fork2 = writeFork(2, "VERIFIED\nFACTS: the second fact holds\nEVIDENCE: MARKER-2", "arm6b-fork2.jsonl");
		__setCloseAuditRunner(makeRunner({ forkFile: fork2 }));
		const r2 = await closeUnit(pi, ctx, "checked audit/latency.md and did the second task", "tc2");
		assert.match(r2.content[0].text as string, /^Unit 2 closed — audit VERIFIED/, "Unit 2 — no id gap (the pre-v0.0.36 fold would have burned it on the artifact)");
	} finally {
		__setCloseAuditRunner(null);
	}
});

/* ── ARM-7 (fresh zone at close time — ruling (b), GO 2026-10-02 Paul:
   "the inheritance should be avoided — after a fold context SHOULD be safe,
   so (b) is the right choice") ─────────────────────────────────────────────
   The dispatch runs MID-TURN (inside the close tool's execute) — after a
   mid-turn fold and before the next message_end observation — so the stored
   governor zone (pre-fold watch/action) is exactly what the old dispatch
   read: LIGHT into a post-fold CALM close (measured 3×: rep-3 u2 @4,297 tok,
   rep-4 u1, rep-7 u4 — each fork carries the LIGHT instruction). The fix
   decides depth from the LIVE close-time ctx on the same ladder; the band
   itself is untouched — an in-band close still gets LIGHT. */

test("ARM-7 (fresh zone at close, ruling (b); re-rung 2026-10-17): the stored post-fold zone does not inherit into depth — post-fold CALM close ⇒ MEDIUM even while the stored zone is watch; in-band close ⇒ LIGHT (the band is not abolished)", async () => {
	seq = 0;
	const W = 131072;
	const R = 16384;
	// sub-case (a): post-fold close (live ctx low, stored zone stale-watch) ⇒ FULL
	const forkA = writeFork(1, "VERIFIED\nFACTS: data.txt was written with 42\nEVIDENCE: MARKER-1", "arm7a-fork.jsonl");
	const baseA = makeRunner({ forkFile: forkA });
	const promptsA: string[] = [];
	__setCloseAuditRunner({ run: async (args, opts) => { const p = args.indexOf("-p"); if (p !== -1) promptsA.push(args[p + 1]); return baseA.run(args, opts); } });
	{
		const pi = makeFakePi([msg("user", "write data.txt with the number 42")]);
		pi.contextUsage = { tokens: W - 2 * R + 1000, contextWindow: W }; // in-band ⇒ stored zone watch
		const ctx = makeFakeCtx(pi, MAIN_FILE);
		await load(pi, ctx);
		await messageEnd(pi, ctx, [{ type: "text", text: "working through the task" }]); // stored zone → watch (the stale state the old dispatch read)
		// "mid-turn fold" — the LIVE ctx drops and the close dispatches BEFORE the next observation:
		pi.contextUsage = { tokens: 5000, contextWindow: W };
		await closeUnit(pi, ctx, "wrote data.txt with 42", "tc-arm7a");
		const instr = promptsA[promptsA.length - 1] ?? "";
		assert.ok(instr.includes("[sam-audit] Unit 1"), "an audit instruction was delivered");
		assert.ok(instr.includes("MEDIUM AUDIT (the routine close)"), "post-fold close (live ctx 5,000 = calm): the audit is MEDIUM (below band, 2026-10-17) — the stale stored zone (watch) is NOT inherited (ruling (b))");
		assert.ok(instr.includes("cross-check the stub below"), "the MEDIUM instruction (the cheap cross-check of the stub)");
	}
	// sub-case (b): in-band close (live ctx ≥ W−2R) ⇒ LIGHT — the band is not abolished
	const forkB = writeFork(1, "NOT-YET-VERIFIED: files: 2/2 present; statements: delivered", "arm7b-fork.jsonl");
	const baseB = makeRunner({ forkFile: forkB });
	const promptsB: string[] = [];
	__setCloseAuditRunner({ run: async (args, opts) => { const p = args.indexOf("-p"); if (p !== -1) promptsB.push(args[p + 1]); return baseB.run(args, opts); } });
	{
		const pi = makeFakePi([msg("user", "write data.txt with the number 42, once more")]);
		pi.contextUsage = { tokens: W - 2 * R + 1000, contextWindow: W };
		const ctx = makeFakeCtx(pi, MAIN_FILE);
		await load(pi, ctx);
		await closeUnit(pi, ctx, "wrote data.txt with 42 again", "tc-arm7b");
		const instr = promptsB[promptsB.length - 1] ?? "";
		assert.ok(instr.includes("[sam-audit] Unit 1"), "an audit instruction was delivered");
		assert.ok(instr.includes("LIGHT AUDIT"), "in-band close (live ctx ≥ W−2R): LIGHT dispatch stands (the D8 band is untouched)");
	}
});

/* ── ARM-5: the model-switch ladder re-derive (sam-05 measured defect, 2026-10-05 —
   Paul's cancelled run: a 33k→131k switch with no intervening settle left the
   STARTUP ruler in place ⇒ band urgency fired at ~16% of the 131k session
   (21k ≥ 33k−16384 = action on the stale ruler; calm on the true one). pi 0.87.1
   has no model_change EXTENSION EVENT (governor.ts header, measured) — the
   signature-diff recompute is the rule; it now also runs at the nudge read,
   the three close-depth decisions and the /sam status view, not only at
   session-start/settle. The `recomputeGovernor` function + the settle/start
   call-sites are the pre-existing pins; these two pin the SWITCH at the nudge. ── */

test("ARM-5 (control, no switch): 21k tokens on a 33k window — the band urgency FIRES (the true-window urgency semantics are kept; 2026-11-06: the firing message settled ⇒ the nudge is DEFERRED — appended, never a turn)", async () => {
	seq = 0;
	const pi = makeFakePi([msg("user", "write data.txt with the number 42")]);
	pi.contextUsage = { tokens: 1_500, contextWindow: 33_000 };
	const ctx = makeFakeCtx(pi, MAIN_FILE);
	await load(pi, ctx);
	pi.contextUsage = { tokens: 21_000, contextWindow: 33_000 };
	await messageEnd(pi, ctx, "continuing the work"); // SETTLED (string content — no toolCall block)
	// 2026-11-06 (settled-model gate): the firing message settled ⇒ the band
	// nudge is DEFERRED (appended — never a turn); the fire decision stands.
	assert.equal(pi.sent.length, 0, "no sendUserMessage (the firing message settled ⇒ no SAM round)");
	assert.equal(pi.customMessages.length, 1, "one nudge for the stretch (appended — the deferred channel)");
	assert.ok((pi.customMessages[0].message.content as string).startsWith("[sam-nudge] "), "the nudge text carries the provenance marker");
	assert.match(pi.customMessages[0].message.content as string, /climbing toward pi's compaction line/, "band urgency: 21k ≥ 33k−16384 (the action zone of THIS window)");
	assert.equal((nudgeRecords(pi)[0] as { trigger?: string; deliverAs?: string }).trigger, "band", "the ledger grades the band class");
	assert.equal((nudgeRecords(pi)[0] as { deliverAs?: string }).deliverAs, "deferred", "the ledger records the deferred channel");
});

test("ARM-5 (sam-05 defect fixed): 33k→131k model switch, then 21k tokens — NO band urgency (the false-imminence of the stale 33k ruler is gone); and under the 2026-10-05 start-phase ruling the 21k zone-independent gap stays silent in the first stretch (below the 2× floor)", async () => {
	seq = 0;
	const pi = makeFakePi([msg("user", "write data.txt with the number 42")]);
	pi.contextUsage = { tokens: 1_500, contextWindow: 33_000 }; // session starts on the small model (sam-05: the ~33k default)
	const ctx = makeFakeCtx(pi, MAIN_FILE);
	await load(pi, ctx);
	// the model switch (pi 0.87.1 has no extension event for it — ctx.model changes):
	(ctx as { model: unknown }).model = { provider: "qube", id: "qwen-131k", contextWindow: 131_072 };
	pi.contextUsage = { tokens: 21_000, contextWindow: 131_072 };
	await messageEnd(pi, ctx, "continuing the work");
	const sent = pi.sent.map((s) => s.text as string);
	assert.ok(sent.every((t) => !/climbing toward pi's compaction line/.test(t)), "NO band urgency at ~16% of the 131k window (sam-05's false-imminence is gone)");
	const recs = nudgeRecords(pi) as Array<{ trigger: string; zone: string }>;
	assert.ok(recs.every((r) => r.zone === "calm"), "the zone reads from the CURRENT 131k ruler (21k < 131072−32768)");
	assert.ok(recs.every((r) => r.trigger !== "band"), "no band-class trace");
	assert.equal(sent.length, 0, "21k into the FIRST stretch: below the START-PHASE 2× floor (40k on the 131k window) — the 20k-class early nudge is the session-start noise retired by the 2026-10-05 ruling; the sam-05 pin stands (no urgency on the stale ruler, zone reads calm on the true one)");
});

/* ── 2026-11-06: the settled-model gate (design note 2026-11-06-no-sam-
 *    output-after-settled-model.md) ──────────────────────────────────────── */

/** The gate tests' shared pre-history: close (verified) →
 *  toolResultEnd re-arm → baseline stamp (v0.0.50: the v0.0.31 standalone
 *  fold offer is GONE — it rode the CLOSE RESULT, a close-result fact,
 *  not a nudge — so the first post-close observation at LOW pressure is
 *  silent) → growth past the floor. Returns the fake at the moment
 *  BEFORE the firing observation (no appended custom message). */
async function gatePrehistory(forkName: string): Promise<{ pi: FakePi; ctx: Record<string, unknown> }> {
	seq = 0;
	const fork = writeFork(1, "VERIFIED\nFACTS: data.txt was written with 42", forkName);
	__setCloseAuditRunner(makeRunner({ forkFile: fork }));
	const goalAnchor = { id: "goal-anchor", type: "custom" as const, customType: "sam", data: { v: 1, kind: "goal", text: "the standing goal", ts: 1, basis: "adjust-goal" } }; // a stored goal ⇒ the close-time goal nudge retires
	// v0.0.33: the fold offer's compactability gate — the big assistant
	// message (90k chars = 22.5k tokens) makes the branch compactable.
	const pi = makeFakePi([msg("user", "write data.txt with the number 42"), msg("assistant", "x".repeat(90_000)), goalAnchor]);
	pi.contextUsage = { tokens: 80000, contextWindow: 131072 };
	const ctx = makeFakeCtx(pi, MAIN_FILE);
	await load(pi, ctx);
	const res = await closeUnit(pi, ctx, "wrote data.txt with 42", "tc1");
	assert.match(res.content[0].text as string, /^Unit 1 closed — audit VERIFIED/);
	await toolResultEnd(pi, ctx, "tc1");
	// fresh stretch: the first observation re-stamps the baseline —
	// v0.0.50: the v0.0.31 standalone FOLD OFFER is gone (it rode the close
	// result — asserted in the ARM-4 pin) — LOW pressure (gap 0) ⇒ silence.
	pi.contextUsage = { tokens: 100000, contextWindow: 131072 };
	await messageEnd(pi, ctx, "continuing the work");
	assert.equal(pi.sent.length, 0, "no steer in the pre-history (the firing message settled)");
	assert.equal(pi.customMessages.length, 0, "v0.0.50: no appended message (the fold offer is a close-result fact, not a nudge)");
	assert.equal(nudgeRecords(pi).length, 0, "no ledger entry (silence is a decision not to act, not a suppression)");
	// the tail grows past the floor, in-band (the firing observation comes
	// next — with the content shape the test decides)
	pi.contextUsage = { tokens: 126000, contextWindow: 131072 };
	return { pi, ctx };
}

test("2026-11-06 (settled-model gate, DEFERRED): a `band` nudge whose firing message has NO toolCall is appended (sam-nudge-deferred, display, explicit triggerTurn:false) — NO sendUserMessage, ledger records deliverAs \"deferred\"", async () => {
	const { pi, ctx } = await gatePrehistory("gate-deferred-fork.jsonl");
	try {
		await messageEnd(pi, ctx, [{ type: "text", text: "continuing the work" }]); // SETTLED (a stop-style message)
		assert.equal(pi.sent.length, 0, "no sendUserMessage — a settled model must not trigger an SAM round");
		assert.equal(pi.customMessages.length, 1, "the band nudge is APPENDED (the deferred channel); v0.0.50: no fold offer in the pre-history (it rode the close result)");
		const deferred = pi.customMessages[0];
		assert.equal(deferred.message.customType, NUDGE_DEFERRED_CUSTOM_TYPE);
		assert.ok((deferred.message.content as string).startsWith("[sam-nudge] "), "the transcript provenance marker is kept");
		assert.ok(/climbing toward pi's compaction line/.test(deferred.message.content as string), "the band wording is unchanged");
		assert.equal(deferred.message.display, true, "TUI-visible");
		assert.deepEqual(deferred.options, { triggerTurn: false }, "v0.0.33: the explicit deferred channel — never a turn (the no-options form takes the steer branch while streaming, measured pi 1.5.x)");
		assert.equal((deferred.message.details as { deferredReason?: string }).deferredReason, "model-settled");
		assert.equal((deferred.message.details as { trigger?: string }).trigger, "band");
		const rec = nudgeRecords(pi)[0] as { trigger: string; deliverAs: string; suppressed?: boolean };
		assert.equal(rec.trigger, "band");
		assert.equal(rec.deliverAs, "deferred", "the ledger records the channel");
		assert.equal(rec.suppressed, undefined, "a fire, not a suppression");
	} finally {
		__setCloseAuditRunner(null);
	}
});

test("2026-11-06 (settled-model gate, LIVE): a `band` nudge whose firing message HAS a toolCall is the steer (mid-turn), no appended message", async () => {
	const { pi, ctx } = await gatePrehistory("gate-live-fork.jsonl");
	try {
		// Option 2 (WISHLIST 2026-11-20): the live ruler sits BELOW the imminent
		// line (181000 < 200000−16384 = 183616) — the pre-Option-2 channel shape
		// is unchanged (the steer rides the running loop). The zone is still
		// in-band (the session ladder's action line is 131072−16384 = 114688;
		// gap 81000 ≥ the 20k floor). The imminent-line HOLD has its own pin
		// right below.
		pi.contextUsage = { tokens: 181000, contextWindow: 200000 };
		await messageEnd(pi, ctx, [{ type: "text", text: "continuing" }, { type: "toolCall", name: "bash", id: "tc9", arguments: {} }]); // OPEN (a tool call rides out — the close-in-flight guard must NOT trip: only close_unit counts)
		assert.equal(pi.sent.length, 1, "the steer rides the running loop (the live channel)");
		assert.ok((pi.sent[0].text as string).startsWith("[sam-nudge] "), "the nudge text carries the provenance marker");
		assert.equal(pi.sent[0].options?.deliverAs, "steer");
		assert.equal(pi.customMessages.length, 0, "v0.0.50: no APPENDED message on the live channel (the band is the steer; the fold offer is a close-result fact, not an append)");
		const rec = nudgeRecords(pi)[0] as { trigger: string; deliverAs?: string; suppressed?: boolean };
		assert.equal(rec.trigger, "band");
		assert.equal(rec.deliverAs, "steer", "the ledger records the live channel");
		assert.equal(rec.suppressed, undefined, "the close-in-flight guard did not trip (bash ≠ close_unit)");
	} finally {
		__setCloseAuditRunner(null);
	}
});

test("v0.0.58: a `band` nudge whose firing message HAS a toolCall but was ABORTED (Esc mid tool call) takes the DEFERRED channel — no queued steer is left dangling in pi's Steering: list", async () => {
	const { pi, ctx } = await gatePrehistory("gate-aborted-fork.jsonl");
	try {
		pi.contextUsage = { tokens: 181000, contextWindow: 200000 };
		await messageEnd(pi, ctx, [{ type: "text", text: "continuing" }, { type: "toolCall", name: "bash", id: "tc10", arguments: {} }], "aborted");
		assert.equal(pi.sent.length, 0, "no sendUserMessage — the aborted run never drains a steer");
		assert.equal(pi.customMessages.length, 1, "the nudge is appended (deferred) and rides the next user turn");
		assert.deepEqual(pi.customMessages[0].options, { triggerTurn: false });
		const rec = nudgeRecords(pi)[0] as { trigger: string; deliverAs?: string };
		assert.equal(rec.deliverAs, "deferred");
	} finally {
		__setCloseAuditRunner(null);
	}
});

test("Option 2 (WISHLIST 2026-11-20, Paul's ack ruling): a `band` fire at the IMMINENT line (tokens > W−R, the session ladder's action line) is HELD — NO steer at the message_end, nothing appended; the ledger traces the hold; the stretch flags are consumed (no double fire); the release lands at the NEXT turn_start as the steer (measured pi agent loop: strictly after pi's fold ack of the same iteration, if any)", async () => {
	const { pi, ctx } = await gatePrehistory("gate-hold-fork.jsonl");
	try {
		// gatePrehistory leaves the ruler at 126000/131072 — exactly the
		// 2026-11-20 incident's shape (126000 > 131072−16384 = 114688 ⇒ pi's
		// auto-compaction runs at the next prepareNextTurn, before any steer
		// queued now can land; its fold ack would land AHEAD of that steer).
		await messageEnd(pi, ctx, [{ type: "text", text: "continuing" }, { type: "toolCall", name: "bash", id: "tc9", arguments: {} }]); // OPEN
		assert.equal(pi.sent.length, 0, "NO steer at the message_end — a steer queued now would land behind pi's fold ack (the 2026-11-20 incident)");
		assert.equal(pi.customMessages.length, 0, "nothing appended either (the hold is a deferral, not a delivery)");
		const rec = nudgeRecords(pi)[0] as { trigger: string; held?: boolean; heldReason?: string };
		assert.equal(rec.trigger, "band");
		assert.equal(rec.held, true, "the ledger traces the hold");
		assert.equal(rec.heldReason, "compaction-imminent");
		assert.equal(nudgeRecords(pi).length, 1, "one trace entry (the fire is consumed — no double fire at the release)");
		// the release: the next iteration's turn_start (the LLM call of that
		// iteration follows the drain — no extra round).
		await turnStart(pi, ctx);
		assert.equal(pi.sent.length, 1, "the hold releases as the steer at turn_start");
		assert.ok((pi.sent[0].text as string).startsWith("[sam-nudge] "), "the nudge text carries the provenance marker");
		assert.equal(pi.sent[0].options?.deliverAs, "steer");
		const rec2 = nudgeRecords(pi)[1] as { trigger: string; held?: boolean };
		assert.equal(rec2.trigger, "band");
		assert.equal(rec2.held, undefined, "the release is a normal fire entry (the hold entry above is the trace)");
	} finally {
		__setCloseAuditRunner(null);
	}
});

test("v0.0.32 (settled-model gate, FOLD-NOW-ONLY): a `band` nudge whose firing message carries ONLY a fold_now toolCall is DEFERRED (appended, explicit triggerTurn:false, never a steer) — the fold aborts the turn, so a live steer would degrade into a standalone SAM-initiated turn after the model settled", async () => {
	const { pi, ctx } = await gatePrehistory("gate-foldnow-deferred-fork.jsonl");
	try {
		await messageEnd(pi, ctx, [{ type: "text", text: "folding:" }, { type: "toolCall", name: "fold_now", id: "tc10", arguments: {} }]); // fold_now-only ⇒ SETTLED (the turn ends with the compaction)
		assert.equal(pi.sent.length, 0, "no sendUserMessage — a fold_now-only message ends the turn; the steer would surface as a standalone SAM turn after the fold");
		assert.equal(pi.customMessages.length, 1, "the band nudge is APPENDED (the deferred channel); v0.0.50: no fold offer in the pre-history (it rode the close result)");
		const deferred = pi.customMessages[0];
		assert.equal(deferred.message.customType, NUDGE_DEFERRED_CUSTOM_TYPE);
		assert.ok((deferred.message.content as string).startsWith("[sam-nudge] "), "the transcript provenance marker is kept");
		assert.ok(/climbing toward pi's compaction line/.test(deferred.message.content as string), "the band wording is unchanged");
		assert.equal(deferred.message.display, true, "TUI-visible");
		assert.deepEqual(deferred.options, { triggerTurn: false }, "v0.0.33: the explicit deferred channel — never a turn (the no-options form takes the steer branch while streaming, measured pi 1.5.x)");
		assert.equal((deferred.message.details as { deferredReason?: string }).deferredReason, "model-settled");
		assert.equal((deferred.message.details as { trigger?: string }).trigger, "band");
		const rec = nudgeRecords(pi)[0] as { trigger: string; deliverAs: string; suppressed?: boolean };
		assert.equal(rec.trigger, "band");
		assert.equal(rec.deliverAs, "deferred", "the ledger records the deferred channel");
		assert.equal(rec.suppressed, undefined, "a fire, not a suppression");
	} finally {
		__setCloseAuditRunner(null);
	}
});

/* ── v0.0.33: the compactability gate (2026-11-11, Paul: "the fold nudge
 *    should not appear if pi would reject the fold anyway") — v0.0.50: the
 *    gate now protects the close-RESULT fold offer (the offer is a fact of
 *    the result, not a nudge; foldOfferForClose enforces it for every mode
 *    — the offer is a promise, not a hope) ─────────────────────────────── */

test("v0.0.33 (compactability gate, v0.0.50 re-scoped): a SMALL branch (no 20k tokens since the last compaction) ⇒ NO fold offer IN THE CLOSE RESULT (the gate protects the offer's promise) — the band at the action zone still fires, DEFERRED with explicit triggerTurn:false (the close classes are unaffected by the gate)", async () => {
	seq = 0;
	const fork = writeFork(1, "VERIFIED\nFACTS: data.txt was written with 42", "arm4-small-branch-fork.jsonl");
	__setCloseAuditRunner(makeRunner({ forkFile: fork }));
	try {
		const goalAnchor = { id: "goal-anchor", type: "custom", customType: "sam", data: { v: 1, kind: "goal", text: "the standing goal", ts: 1, basis: "adjust-goal" } };
		// NO big message — the branch's LLM-bound content is far below pi's
		// 20k keepRecent budget: pi's manual fold would throw "Nothing to
		// compact (session too small)" (measured 2026-11-10), so the fold
		// offer (and the fold hint) must stay silent.
		const pi = makeFakePi([msg("user", "write data.txt with the number 42"), goalAnchor]);
		pi.contextUsage = { tokens: 80000, contextWindow: 131072 };
		const ctx = makeFakeCtx(pi, MAIN_FILE);
		await load(pi, ctx);
		const res = await closeUnit(pi, ctx, "wrote data.txt with 42", "tc1");
		assert.match(res.content[0].text as string, /^Unit 1 closed — audit VERIFIED/);
		// v0.0.50: the promise gate now protects the close-RESULT offer — the
		// branch is not compactable ⇒ no fold-offer line in the result (pi
		// would throw "Nothing to compact (session too small)").
		assert.ok(!res.content[0].text.includes("a clean fold point"), "NO fold offer in the small branch's close result (the v0.0.33 promise gate, now on the result offer)");
		await toolResultEnd(pi, ctx, "tc1");
		// Watch observation, gap 0 (the close baseline was re-stamped):
		// v0.0.50: the fold offer is a close-result fact (asserted above —
		// absent on the small branch), not a nudge ⇒ nothing else fires
		// (below the gap floor) ⇒ full silence, NO ledger entry.
		pi.contextUsage = { tokens: 100000, contextWindow: 131072 };
		await messageEnd(pi, ctx, "continuing the work");
		assert.equal(pi.sent.length, 0, "no sendUserMessage");
		assert.equal(pi.customMessages.length, 0, "v0.0.50: no live fold nudge (the offer is a close-result fact; absent above on the small branch)");
		assert.equal(nudgeRecords(pi).length, 0, "no ledger entry — not even a suppression (the gate is not a guard)");
		// Action observation, gap 26k ≥ floor: the band fires (the close
		// classes are unaffected by the gate), DEFERRED — the firing message
		// settled (string content).
		pi.contextUsage = { tokens: 126000, contextWindow: 131072 };
		await messageEnd(pi, ctx, "continuing the work");
		assert.equal(pi.sent.length, 0, "no sendUserMessage — a settled model must not trigger an SAM round");
		assert.equal(pi.customMessages.length, 1, "the band nudge is APPENDED (the deferred channel — no fold offer stands at [0])");
		assert.equal(pi.customMessages[0].message.customType, NUDGE_DEFERRED_CUSTOM_TYPE);
		assert.ok((pi.customMessages[0].message.content as string).startsWith("[sam-nudge] "), "the transcript provenance marker is kept");
		assert.deepEqual(pi.customMessages[0].options, { triggerTurn: false }, "v0.0.33: the explicit deferred channel — never a turn");
		const rec = nudgeRecords(pi)[0] as { trigger: string; zone: string; gapTokens: number; deliverAs: string };
		assert.equal(rec.trigger, "band");
		assert.equal(rec.zone, "action");
		assert.equal(rec.gapTokens, 26000, "gap = observed ctx − the CLOSE baseline (126000 − 100000)");
		assert.equal(rec.deliverAs, "deferred", "the ledger records the deferred channel");
	} finally {
		__setCloseAuditRunner(null);
	}
});

/* ── ARM-7 (v0.0.51, WISHLIST HIGH bug "sam_retrieve cannot retrieve raw span"):
   the unit's RAW span — the exact entries the close audited — is retrievable on the
   SAME id as the audit text: span=index (the /tree-style per-entry map),
   entry=<k> (verbatim, chunked via from=<n>), anchor (search over the FULL raw entry
   text — the decisive bug shape: a keyword PAST the old 400-char cap was unreachable
   to every anchor before v0.0.51, while the data sat untouched in the bank). ── */

test("ARM-7 (v0.0.51 WISHLIST HIGH bug): sam_retrieve raw-span modes — index / entry / anchor over the FULL raw text", async () => {
	seq = 0;
	const fork = writeFork(1, "VERIFIED\nFACTS: the gate passed\nEVIDENCE: AUDIT-MARKER-Q1", "arm7-fork.jsonl");
	// the decisive bug shape: a 7,000-char toolResult whose keyword sits at offset 450
	// — PAST the old 400-char tombstone/rendering cap the anchors could never see.
	const filler = "x".repeat(449) + " && width != 512)" + "y".repeat(7000 - 466);
	const pi = makeFakePi([
		msg("user", "run the gate"),
		msg("assistant", [
			{ type: "thinking", thinking: "thinking about the gate" },
			{ type: "text", text: "running now" },
			{ type: "toolCall", name: "bash", arguments: { command: "node --test test/*.ts" } },
		]),
		msg("toolResult", filler, { toolCallId: "tc1", toolName: "bash", isError: false }),
	]);
	// the settlement boundary — exactly the shape v0.0.50 already writes (no new fields).
	const RID = "abcd1234ef56";
	pi.branch.push({ id: nextId(), type: "custom", customType: "sam", data: {
		kind: "settlement", unitId: 1, retrievalId: RID, verdict: "VERIFIED",
		line: "## u1 — VERIFIED · abcd1234ef56\n**STUB** did the thing", auditFile: fork, ts: Date.now(),
	} });
	const ctx = makeFakeCtx(pi, MAIN_FILE);
	await load(pi, ctx);
	const tool = pi.tools.get("sam_retrieve");
	assert.ok(tool, "the sam_retrieve tool is registered");
	const sig = new AbortController().signal;
	const text = (p: Record<string, unknown>): Promise<string> => tool!.execute("t-arm7", p, sig, undefined, ctx).then((r) => (r.content[0] as { text: string }).text);

	// 0) the default view is UNCHANGED (audit text — the bug is exposure, not data)
	const def = await text({ id: RID });
	assert.match(def, /^\[audit retrieval abcd1234ef56 — unit 1 · verdict VERIFIED\]\nSETTLEMENT LINE \(main session, verbatim\):\n## u1 — VERIFIED/, "the default view is the pre-v0.0.51 audit text");
	assert.ok(def.includes("AUDIT-MARKER-Q1"), "the audit reply is served (unchanged)");
	assert.doesNotMatch(def, /width != 512/, "the old view never served the raw span content (the bug)");

	// 1) span=index — the /tree-style per-entry map
	const idx = await text({ id: RID, span: "index" });
	assert.match(idx, /^\[span index — unit 1 \(abcd1234ef56\) · 3 entries · 7,118 raw chars\]/, "the span map names the unit and counts entries + raw chars");
	assert.match(idx, /^#0  user input — 12 chars :: run the gate$/m, "the user entry is mapped first (head preview)");
	assert.match(idx, /#1  assistant toolCall bash — 88 chars :: \[thinking\] thinking about the gate/, "the assistant entry is mapped (thinking head + toolCall kind)");
	assert.match(idx, /^#2  toolResult bash — 7,018 chars :: \[toolResult bash\] xxx/m, "the toolResult is mapped with its FULL char count (tag included)");

	// 2) entry=2 — the verbatim fetch (chunked at 6,000 chars)
	const e2 = await text({ id: RID, entry: 2 });
	assert.match(e2, /^\[entry #2 — unit 1 \(abcd1234ef56\) · toolResult bash · 7,018 chars\]/, "the entry fetch is tagged");
	assert.ok(e2.includes("[toolResult bash]"), "the verbatim rendering keeps the toolResult provenance tag");
	assert.ok(e2.includes(" && width != 512)"), "the content PAST the old 400-char cap is served (the bug)");
	assert.match(e2, /…\[truncated: 0…6,000 of 7,018 chars shown — continue with entry=2 from=6000\]$/, "the truncated fetch carries the continuation pointer");
	const e2c = await text({ id: RID, entry: 2, from: 6000 });
	assert.match(e2c, /^\[entry #2 — unit 1 \(abcd1234ef56\) · toolResult bash · 7,018 chars — chars 6,000…7,018\]/, "the continuation fetch names its char range");
	assert.doesNotMatch(e2c, /width != 512/, "the continuation chunk is beyond the keyword (offset 450 < 6,000)");
	assert.doesNotMatch(e2c, /truncated/, "no further continuation (last chunk)");

	// 3) anchor over the FULL raw span (the decisive fix — pre-v0.0.51 this was
	//    "ANCHOR NOT FOUND": the keyword sat past the 400-char cap). The needle
	//    is trimmed (house convention), so the hit sits at 468 = 18 (tag) + 449 (x) + 1 (space).
	const an = await text({ id: RID, anchor: " && width != 512)" });
	assert.match(an, /^\[span anchor — '&& width != 512\)' · 1 hit\(s\) in the raw span of unit 1 \(abcd1234ef56\) \(exact, case-sensitive\)\]/, "the anchor finds the past-400-char content (the needle is trimmed");
	assert.match(an, /^#2 toolResult bash \(7,018 chars\) hit@468:/m, "the hit is tagged with its entry + offset (the 18-char tag shifts it");
	assert.ok(an.includes("⦃&& width != 512)⦄"), "the hit is marked inside its window");

	// 4) an anchor that hits ONLY the audit text falls back to the pre-v0.0.51 window
	const anA = await text({ id: RID, anchor: "AUDIT-MARKER-Q1" });
	assert.ok(anA.includes("[hit L"), "the audit-text fallback keeps the pinned window shape");

	// 5) a miss over BOTH the raw span and the audit text keeps the pinned miss note
	const anM = await text({ id: RID, anchor: "ghost-phrase-xyz" });
	assert.match(anM, /^ANCHOR NOT FOUND \(exact, case-sensitive\)/, "the miss note keeps the pinned shape");

	// 6) out-of-range entry — total (an actionable message, never an error)
	const oor = await text({ id: RID, entry: 99 });
	assert.match(oor, /^entry #99 not in this span \(unit 1 \(abcd1234ef56\)\) — the span has 3 entries \(#0…#2\)/, "out-of-range entries are total");

	// 7) the case-insensitive fallback is labelled (the exact pass finds none)
	const anCi = await text({ id: RID, anchor: "&& WIDTH != 512)" });
	assert.match(anCi, /^\[span anchor — '&& WIDTH != 512\)' · 1 hit\(s\) in the raw span of unit 1 \(abcd1234ef56\) \(case-insensitive match; exact case-sensitive pass found none\)\]/, "the CI hit is labelled (the exact pass found nothing)");
	assert.match(anCi, /#2 toolResult bash \(7,018 chars\) hit@468:/, "the hit sits at the exact-text offset (467 + the leading space)");
});

/* ── ARM-7b (v0.0.51): the orphan's RAW span — the same modes on the fold
   tombstone pool (the pre-v0.0.51 orphan view was the 400-char rendering). ── */

test("ARM-7b (v0.0.51 WISHLIST HIGH bug): the orphan's raw-span modes (tombstone pool, verbatim this time)", async () => {
	seq = 0;
	// the orphan's banked raw span: one assistant turn + one toolResult with a
	// keyword past 400 chars, plus the orphan record on the branch.
	const pool: Array<Record<string, unknown>> = [
		{ id: "o1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "working on the fold" }] } },
		{ id: "o2", type: "message", message: { role: "toolResult", toolName: "bash", isError: false, content: "z".repeat(999) + " ORPHAN-KEYWORD-401 " + "q".repeat(500) } },
	];
	const foldId = "arm7b-fold";
	const RID = "feedfacebeef";
	const pi = makeFakePi(pool.map((e) => e as unknown as PiEntry));
	pi.branch.push({ id: nextId(), type: "custom", customType: "sam", data: {
		kind: "orphan", retrievalId: RID, foldId, entryIds: ["o1", "o2"],
		calls: [], files: [], lastText: "working on the fold", ts: Date.now(),
	} });
	const tdir = path.join(WORKDIR, "sam-tombstones");
	fs.mkdirSync(tdir, { recursive: true });
	const tfile = path.join(tdir, `tombstone-${foldId}.jsonl`);
	fs.writeFileSync(tfile, pool.map((l) => JSON.stringify(l)).join("\n") + "\n");
	const ctx = makeFakeCtx(pi, MAIN_FILE);
	await load(pi, ctx);
	const tool = pi.tools.get("sam_retrieve");
	assert.ok(tool, "the sam_retrieve tool is registered");
	const sig = new AbortController().signal;
	const text = (p: Record<string, unknown>): Promise<string> => tool!.execute("t-arm7b", p, sig, undefined, ctx).then((r) => (r.content[0] as { text: string }).text);

	// 0) the default orphan view is UNCHANGED (the labelled tombstone rendering)
	const def = await text({ id: RID });
	assert.ok(def.includes("NOT audited"), "the tombstone view stays labelled UNVERIFIED");
	assert.doesNotMatch(def, /ORPHAN-KEYWORD-401/, "the old rendering caps the toolResult (the bug)");

	// 1) span=index over the raw pool
	const idx = await text({ id: RID, span: "index" });
	assert.match(idx, /^\[span index — orphan feedfacebeef \(fold arm7b-fold — NOT audited, UNVERIFIED\) · 2 entries · 1,556 raw chars\]/, "the orphan span map names the orphan");
	assert.match(idx, /^#0  assistant text — 19 chars :: working on the fold$/m, "the assistant entry is mapped");
	assert.match(idx, /^#1  toolResult bash — 1,537 chars :: \[toolResult bash\] zzz/m, "the toolResult is mapped with its FULL char count (tag included)");

	// 2) entry=1 — the verbatim pool fetch (below the 6k chunk ⇒ no continuation)
	const e1 = await text({ id: RID, entry: 1 });
	assert.match(e1, /^\[entry #1 — orphan feedfacebeef \(fold arm7b-fold — NOT audited, UNVERIFIED\) · toolResult bash · 1,537 chars\]/, "the orphan entry fetch is tagged");
	assert.ok(e1.includes("ORPHAN-KEYWORD-401"), "the content past the old 400-char cap is served (the bug)");
	assert.doesNotMatch(e1, /truncated/, "1,537 < 6,000 ⇒ no continuation pointer");

	// 3) anchor over the FULL raw pool (the pre-v0.0.51 rendering anchor missed it)
	const an = await text({ id: RID, anchor: "ORPHAN-KEYWORD-401" });
	assert.match(an, /^\[span anchor — 'ORPHAN-KEYWORD-401' · 1 hit\(s\) in the raw span of orphan feedfacebeef \(fold arm7b-fold\) \(exact, case-sensitive\)\]/, "the raw-pool anchor finds the past-400-char content");
	assert.match(an, /^#1 toolResult bash \(1,537 chars\) hit@1018:/m, "the hit is tagged with its entry + offset (the 18-char tag shifts it");

	// 4) a miss over both the rendering and the raw pool keeps the pinned shape
	const anM = await text({ id: RID, anchor: "orphan-ghost-xyz" });
	assert.match(anM, /^ANCHOR NOT FOUND/, "the miss note keeps the pinned shape (actionable, never an error)");

	// 5) out-of-range entry — total
	const oor = await text({ id: RID, entry: 7 });
	assert.match(oor, /^entry #7 not in this span \(orphan feedfacebeef \(fold arm7b-fold — NOT audited, UNVERIFIED\)\) — the span has 2 entries \(#0…#1\)/, "out-of-range entries are total");
});

test.after(() => {
	try { fs.rmSync(WORKDIR, { recursive: true, force: true }); } catch { /* best effort */ }
});
