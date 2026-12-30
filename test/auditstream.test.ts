/**
 * json-stream--audit branch: the live audit stream (src/auditstream.ts).
 * All functions are total and side-effect free; the spawn wiring is glue
 * (index.ts) covered by the live smoke test, not this suite.
 *
 * Run: node --test test/*.test.ts
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
	createAuditStream,
	kvStateOf,
	kvColdText,
	AUDIT_KV_THINKING_CAP_CHARS,
	type AuditKvStamp,
} from "../src/auditstream.ts";

const assistantEnd = (usage: Record<string, number>, extras: Record<string, unknown> = {}): string =>
	JSON.stringify({
		type: "message_end",
		message: { role: "assistant", model: "qwen4-35b-a3b-gsq-rco-iq3_xxs", provider: "barricade-strata", durationMs: 7335, usage, ...extras },
	});

test("cold: first assistant message_end with cacheRead=0 is captured as the KV stamp", () => {
	let first: AuditKvStamp | undefined;
	const stream = createAuditStream({ onFirstUsage: (kv) => (first = kv) });
	stream.handleLine(assistantEnd({ input: 76351, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 76351 }));
	assert.equal(stream.telemetry.firstAssistantUsage?.cacheRead, 0);
	assert.equal(stream.telemetry.firstAssistantUsage?.input, 76351);
	assert.equal(kvStateOf(stream.telemetry.firstAssistantUsage), "cold");
	assert.equal(first, stream.telemetry.firstAssistantUsage);
	assert.equal(stream.telemetry.eventsSeen, 1);
});

test("warm: cacheRead>0 is warm", () => {
	const stream = createAuditStream({});
	stream.handleLine(assistantEnd({ input: 0, output: 120, cacheRead: 79631, cacheWrite: 0, reasoning: 0, totalTokens: 79751 }));
	assert.equal(kvStateOf(stream.telemetry.firstAssistantUsage), "warm");
});

test("all-zero usage is `unknown` (the provider may report zero until completion — NOT a miss)", () => {
	assert.equal(kvStateOf(undefined), "unknown");
	assert.equal(kvStateOf({}), "unknown");
	assert.equal(kvStateOf({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }), "unknown");
	const stream = createAuditStream({});
	stream.handleLine(assistantEnd({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }));
	assert.equal(kvStateOf(stream.telemetry.firstAssistantUsage), "unknown");
});

test("kvColdText renders the one-line stamp", () => {
	assert.equal(kvColdText({ input: 76351 }), "COLD (cacheRead=0, input=76351) — full prefill");
	assert.equal(kvColdText({}), "COLD (cacheRead=0, input=?) — full prefill");
});

test("first thinking block is captured (nested in message_update) and capped", () => {
	const stream = createAuditStream({});
	const thinking = "x".repeat(AUDIT_KV_THINKING_CAP_CHARS + 500);
	stream.handleLine(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "thinking_start" } }));
	stream.handleLine(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", content: "partial" } }));
	stream.handleLine(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "thinking_end", content: thinking } }));
	assert.equal(stream.telemetry.firstThinking?.length, AUDIT_KV_THINKING_CAP_CHARS);
	assert.equal(stream.telemetry.firstThinking, thinking.slice(0, AUDIT_KV_THINKING_CAP_CHARS));
	// a second thinking block does not replace the first
	stream.handleLine(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "thinking_end", content: "second" } }));
	assert.equal(stream.telemetry.firstThinking?.length, AUDIT_KV_THINKING_CAP_CHARS);
});

test("thinking_end is also accepted top-level (version-drift tolerance)", () => {
	const stream = createAuditStream({});
	stream.handleLine(JSON.stringify({ type: "thinking_end", content: "top-level thinking" }));
	assert.equal(stream.telemetry.firstThinking, "top-level thinking");
});

test("toolcall_end counts (nested and top-level); agent_end counts runs", () => {
	const toolCalls: number[] = [];
	const agentEnds: number[] = [];
	const stream = createAuditStream({ onToolCall: () => toolCalls.push(stream.telemetry.toolCalls), onAgentEnd: () => agentEnds.push(stream.telemetry.agentRuns) });
	stream.handleLine(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "toolcall_end", toolCall: { name: "bash" } } }));
	stream.handleLine(JSON.stringify({ type: "toolcall_end", toolCall: { name: "read" } }));
	stream.handleLine(JSON.stringify({ type: "agent_end", messages: [] }));
	assert.deepEqual(toolCalls, [1, 2]);
	assert.deepEqual(agentEnds, [1]);
});

test("non-JSON lines are counted, never thrown; unknown event types are ignored", () => {
	const stream = createAuditStream({});
	stream.handleLine(""); // blank: not even a line
	stream.handleLine("plain text, not json");
	stream.handleLine("{broken json");
	stream.handleLine("42"); // parsed, but not an object
	stream.handleLine(JSON.stringify({ type: "queue_update" }));
	assert.equal(stream.telemetry.nonJsonLines, 3); // the three non-object/non-JSON lines; the blank is not a line
	assert.equal(stream.telemetry.eventsSeen, 1);
	assert.equal(stream.telemetry.firstAssistantUsage, undefined);
});

test("the FIRST assistant message_end wins (later responses never overwrite the stamp)", () => {
	const stream = createAuditStream({});
	stream.handleLine(assistantEnd({ input: 76351, cacheRead: 0, cacheWrite: 0, output: 1, totalTokens: 76352 }));
	stream.handleLine(assistantEnd({ input: 100, cacheRead: 50000, cacheWrite: 0, output: 1, totalTokens: 50101 }));
	assert.equal(stream.telemetry.firstAssistantUsage?.cacheRead, 0);
});

test("user/tool message_end events are not captured", () => {
	const stream = createAuditStream({});
	stream.handleLine(JSON.stringify({ type: "message_end", message: { role: "user", content: [] } }));
	stream.handleLine(JSON.stringify({ type: "message_end", message: { role: "toolResult", toolName: "bash" } }));
	assert.equal(stream.telemetry.firstAssistantUsage, undefined);
});

test("a throwing callback never breaks the stream (fail-open)", () => {
	const stream = createAuditStream({
		onFirstUsage: () => {
			throw new Error("boom");
		},
		onToolCall: () => {
			throw new Error("boom");
		},
	});
	assert.doesNotThrow(() => {
		stream.handleLine(assistantEnd({ input: 10, cacheRead: 0, output: 1 }));
		stream.handleLine(JSON.stringify({ type: "toolcall_end" }));
	});
	assert.equal(stream.telemetry.firstAssistantUsage?.input, 10);
	assert.equal(stream.telemetry.toolCalls, 1);
});

test("live ticker: activity fires only on phase/tool transitions (deltas stay silent)", () => {
	const seen: string[] = [];
	const stream = createAuditStream({
		onActivity: (a) => seen.push(`${a.phase}:${a.toolName ?? "-"}:${a.toolCalls}`),
	});
	const upd = (ev: Record<string, unknown>) =>
		stream.handleLine(JSON.stringify({ type: "message_update", assistantMessageEvent: ev }));
	upd({ type: "thinking_start" });
	upd({ type: "thinking_delta", delta: "more" });
	upd({ type: "thinking_delta", delta: "more" });
	upd({ type: "thinking_end", content: "done" });
	upd({ type: "toolcall_start", toolName: "bash" });
	upd({ type: "toolcall_end", toolCall: { name: "bash" } });
	upd({ type: "text_start" });
	assert.deepEqual(seen, ["thinking:-:0", "tool:bash:0", "tool:bash:1", "text:-:1"]);
	assert.deepEqual(stream.telemetry.activity, { phase: "text", toolCalls: 1 });
});

test("live ticker: toolcall_end without a start still ticks with the toolCall name", () => {
	const seen: string[] = [];
	const stream = createAuditStream({ onActivity: (a) => seen.push(`${a.phase}:${a.toolName ?? "-"}:${a.toolCalls}`) });
	stream.handleLine(JSON.stringify({ type: "toolcall_end", toolCall: { name: "read" } }));
	assert.deepEqual(seen, ["tool:read:1"]);
});
