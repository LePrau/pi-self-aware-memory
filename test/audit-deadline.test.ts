/**
 * v0.0.11 (2026-10-17, Paul): the audit-child deadline nudge.
 *
 * The PARENT stamps SAM_AUDIT_STARTED_AT_MS (the spawn time) into the audit
 * child's env; the CHILD-side SAM arms one one-shot timer at 50 % of the
 * shared budget (SAM_AUDIT_TIMEOUT_MS — one dial, one default, R4) and
 * steers the pinned verdict reminder in. Measured pi 0.87.1: a queued steer
 * continues the print run with a further turn, so the nudge reaches the
 * model mid-audit; findLastAuditTurn treats the nudge message as
 * TRANSPARENT (pinned in branchaudit.test.ts). Deliberately UNGATED by
 * SAM_NUDGE (D7 keeps the pressure/goal nudges off in the child; this is
 * the audit's own deadline — separate mechanism, no new dial).
 *
 * Pure wiring pins — no pi, no live inference:
 *   1. no stamp (main session / prepare child) ⇒ no-op, ever;
 *   2. stamp present ⇒ exactly ONE steer, pinned text, at ~50 % of the budget;
 *   3. already past the halfway mark ⇒ no-op (the SIGKILL backstop still applies).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { armAuditDeadlineNudge, auditDeadlineObserve } from "../extensions/self-aware-memory/index.ts";
import { AUDIT_STARTED_AT_ENV } from "../src/nudge.ts";
import { auditDeadlineNudgeText } from "../src/protocol.ts";

type Sent = { text: string; options?: { deliverAs?: string } };

function fakePi(sent: Sent[]) {
	return {
		sendUserMessage: (text: string, options?: { deliverAs?: string }) => {
			sent.push({ text, options });
		},
	} as unknown as Parameters<typeof armAuditDeadlineNudge>[0];
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test("armAuditDeadlineNudge: no stamp (main session / prepare child) ⇒ no-op — no nudge is ever sent", async () => {
	delete process.env[AUDIT_STARTED_AT_ENV];
	delete process.env["SAM_AUDIT_TIMEOUT_MS"];
	const sent: Sent[] = [];
	armAuditDeadlineNudge(fakePi(sent));
	await sleep(150);
	assert.equal(sent.length, 0, "no message in a non-audit-child process");
});

test("armAuditDeadlineNudge: stamp present ⇒ exactly ONE steer with the pinned text at ~50 % of the budget (deliverAs: 'steer')", async () => {
	process.env[AUDIT_STARTED_AT_ENV] = String(Date.now());
	process.env["SAM_AUDIT_TIMEOUT_MS"] = "1400"; // 1.4 s budget → the nudge lands at ~0.7 s
	try {
		const sent: Sent[] = [];
		armAuditDeadlineNudge(fakePi(sent));
		await sleep(400);
		assert.equal(sent.length, 0, "nothing before the halfway mark");
		await sleep(500); // ~0.9 s > the 0.7 s mark
		assert.equal(sent.length, 1, "exactly one nudge (one-shot)");
		assert.equal(sent[0].text, auditDeadlineNudgeText(1400), "the pinned reminder text (budget-quoted)");
		assert.deepEqual(sent[0].options, { deliverAs: "steer" }, "queued as a steer (measured pi 0.87.1: continues the print run)");
		await sleep(500);
		assert.equal(sent.length, 1, "one-shot: no second nudge");
	} finally {
		delete process.env[AUDIT_STARTED_AT_ENV];
		delete process.env["SAM_AUDIT_TIMEOUT_MS"];
	}
});

test("armAuditDeadlineNudge: already past the halfway mark ⇒ no-op (nothing to save — the runner's SIGKILL timeout is the backstop)", async () => {
	process.env[AUDIT_STARTED_AT_ENV] = String(Date.now() - 60_000); // started a minute ago
	process.env["SAM_AUDIT_TIMEOUT_MS"] = "480000"; // default 8 min
	try {
		const sent: Sent[] = [];
		armAuditDeadlineNudge(fakePi(sent));
		await sleep(100);
		assert.equal(sent.length, 0, "past the halfway mark — the budget runs out without a nudge");
	} finally {
		delete process.env[AUDIT_STARTED_AT_ENV];
		delete process.env["SAM_AUDIT_TIMEOUT_MS"];
	}
});

/* ── v0.0.59 (Paul, 2026-12-04): no nudge after the verdict. Measured in the
     2026-12-03 audit forks (u13, u28): the timer fired WHILE the final
     verdict was streaming; the queued steer drained after it and cost an
     extra "re-emit" turn. Now: a fire during an assistant stream stays
     HELD until that message ends — no tool calls (the verdict) ⇒ dropped; tool
     calls ⇒ sent then (landing before the next LLM call); agent_end
     cancels everything. ─────────────────────────────────────────────── */

const assistantMsg = (content: unknown[]) => ({ role: "assistant", content });

async function withBudget(fn: () => Promise<void>): Promise<void> {
	process.env[AUDIT_STARTED_AT_ENV] = String(Date.now());
	process.env["SAM_AUDIT_TIMEOUT_MS"] = "600"; // the mark sits at ~0.3 s
	try {
		await fn();
	} finally {
		auditDeadlineObserve({ type: "agent_end" }); // never let a live timer leak into the next test
		delete process.env[AUDIT_STARTED_AT_ENV];
		delete process.env["SAM_AUDIT_TIMEOUT_MS"];
	}
}

test("v0.0.59 deadline: a fire during the streaming verdict is held — the verdict (no tool calls) ends it ⇒ no nudge at all", async () => {
	await withBudget(async () => {
		const sent: Sent[] = [];
		armAuditDeadlineNudge(fakePi(sent));
		auditDeadlineObserve({ type: "message_start", message: assistantMsg([]) });
		await sleep(450); // past the mark, still in the stream
		assert.equal(sent.length, 0, "held while the reply streams");
		auditDeadlineObserve({ type: "message_end", message: assistantMsg([{ type: "text", text: "PLAUSIBLE\nFACTS: x" }]) });
		await sleep(50);
		assert.equal(sent.length, 0, "the verdict is out — the nudge is dropped");
	});
});

test("v0.0.59 deadline: a fire held during a tool-calling reply is sent when that reply ends (lands before the next LLM call)", async () => {
	await withBudget(async () => {
		const sent: Sent[] = [];
		armAuditDeadlineNudge(fakePi(sent));
		auditDeadlineObserve({ type: "message_start", message: assistantMsg([]) });
		await sleep(450);
		assert.equal(sent.length, 0);
		auditDeadlineObserve({ type: "message_end", message: assistantMsg([{ type: "toolCall", name: "bash", id: "t1", arguments: {} }]) });
		assert.equal(sent.length, 1, "released at the tool-calling message's end");
		assert.deepEqual(sent[0].options, { deliverAs: "steer" });
		auditDeadlineObserve({ type: "message_start", message: assistantMsg([]) });
		auditDeadlineObserve({ type: "message_end", message: assistantMsg([{ type: "toolCall", name: "bash", id: "t2", arguments: {} }]) });
		assert.equal(sent.length, 1, "one-shot");
	});
});

test("v0.0.59 deadline: agent_end before the mark cancels the timer — nothing is sent afterwards", async () => {
	await withBudget(async () => {
		const sent: Sent[] = [];
		armAuditDeadlineNudge(fakePi(sent));
		auditDeadlineObserve({ type: "agent_end" });
		await sleep(450);
		assert.equal(sent.length, 0);
	});
});

test("v0.0.59 deadline: a fire between replies (a tool is executing) is sent right away, as before", async () => {
	await withBudget(async () => {
		const sent: Sent[] = [];
		armAuditDeadlineNudge(fakePi(sent));
		auditDeadlineObserve({ type: "message_start", message: assistantMsg([]) });
		auditDeadlineObserve({ type: "message_end", message: assistantMsg([{ type: "toolCall", name: "bash", id: "t1", arguments: {} }]) });
		await sleep(450);
		assert.equal(sent.length, 1);
	});
});
