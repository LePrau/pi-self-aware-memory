/**
 * Raw-span retrieval pure logic (v0.0.51, WISHLIST HIGH bug: "sam_retrieve
 * with unit-id can not retrieve raw span, just repeats the summary").
 * The three access modes on the SAME id: the per-entry map (like /tree),
 * the verbatim chunked entry fetch, and the anchor search over the FULL
 * raw entry text. Span boundaries = the settlement ledger entries v0.0.50
 * already writes (no new banking — old units resolve identically).
 *
 * Run: node --test test/*.test.ts
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
	SPAN_INDEX_MAX_LINES,
	SPAN_ENTRY_FETCH_CHARS,
	SPAN_ANCHOR_MAX_HITS,
	settlementSpanOf,
	spanItems,
	spanItemsFromPlain,
	spanFullText,
	spanKind,
	renderSpanIndex,
	spanAnchor,
	renderSpanAnchor,
	spanAnchorMissNote,
	renderSpanEntry,
	type SpanEntry,
} from "../src/spans.ts";
import type { PlainContent, PlainEntry } from "../src/projection.ts";

const userMsg = (id: string, content: string): PlainEntry => ({ id, kind: "message", message: { role: "user", content } });
const asstMsg = (id: string, content: unknown): PlainEntry => ({ id, kind: "message", message: { role: "assistant", content: content as PlainContent } });
const trMsg = (id: string, content: string, toolName: string, isError = false): PlainEntry => ({
	id,
	kind: "message",
	message: { role: "toolResult", content, toolCallId: id + "-tc", toolName, isError },
});
const settle = (id: string, unitId: number, retrievalId: string): PlainEntry => ({
	id,
	kind: "custom",
	customType: "sam",
	data: { kind: "settlement", unitId, retrievalId, line: `## u${unitId} — VERIFIED · ${retrievalId}`, verdict: "VERIFIED", auditFile: "", ts: 1 },
});

/* ── span boundaries (settlement ledger entries, branch order) ───────── */

test("settlementSpanOf: first unit spans from the branch head to its settlement; the second starts after the first", () => {
	const branch: PlainEntry[] = [
		userMsg("u1", "first input"),
		asstMsg("a1", "first reply"),
		settle("s1", 1, "rid-1"),
		userMsg("u2", "second input"),
		trMsg("t2", "tool output", "bash"),
		settle("s2", 2, "rid-2"),
		userMsg("u3", "open work"),
	];
	const s1 = settlementSpanOf(branch, "rid-1");
	assert.deepEqual(s1, { start: 0, end: 2, unitId: 1, retrievalId: "rid-1" }, "unit 1 = entries strictly before its settlement");
	const s2 = settlementSpanOf(branch, "rid-2");
	assert.deepEqual(s2, { start: 3, end: 5, unitId: 2, retrievalId: "rid-2" }, "unit 2 = between the settlements (the marker itself excluded)");
	// the unitId form resolves the same span (retrievalId form wins on shape)
	assert.deepEqual(settlementSpanOf(branch, "unit 2", 2), s2, "'unit N' resolves the same span");
	assert.equal(settlementSpanOf(branch, "rid-3"), undefined, "no settlement ⇒ undefined (total, never throws)");
	assert.equal(settlementSpanOf([], "rid-1"), undefined, "empty branch ⇒ undefined");
});

test("settlementSpanOf: a re-closed unitId keeps its FIRST span (first-match, same order as the pre-v0.0.51 audit resolution)", () => {
	const branch: PlainEntry[] = [
		userMsg("u1", "input 1"),
		settle("s1", 1, "rid-first"),
		userMsg("u2", "input 2"),
		settle("s2", 1, "rid-second"),
	];
	assert.deepEqual(settlementSpanOf(branch, "unit 1", 1), { start: 0, end: 1, unitId: 1, retrievalId: "rid-first" }, "first settlement wins for a re-closed unitId");
	assert.deepEqual(settlementSpanOf(branch, "rid-second"), { start: 2, end: 3, unitId: 1, retrievalId: "rid-second" }, "the retrievalId form is exact (unique per settlement)");
});

/* ── kind labels + the full raw text ──────────────────────────────────── */

test("spanKind: the /tree-style labels (Paul's ask)", () => {
	assert.equal(spanKind({ id: "1", kind: "message", role: "user", content: "hi" }), "user input");
	assert.equal(spanKind({ id: "2", kind: "message", role: "assistant", content: "plain text" }), "assistant text");
	assert.equal(
		spanKind({ id: "3", kind: "message", role: "assistant", content: [{ type: "thinking", thinking: "hmm" }] }),
		"assistant reasoning",
	);
	assert.equal(
		spanKind({ id: "4", kind: "message", role: "assistant", content: [{ type: "text", text: "t" }, { type: "toolCall", name: "bash", arguments: {} }] }),
		"assistant toolCall bash",
	);
	assert.equal(
		spanKind({ id: "5", kind: "message", role: "assistant", content: [{ type: "toolCall", name: "read", arguments: {} }, { type: "toolCall", name: "bash", arguments: {} }] }),
		"assistant toolCall read, bash",
		"multiple toolCalls are named in order");
	assert.equal(spanKind({ id: "6", kind: "message", role: "assistant", content: "" }), "assistant (empty)");
	assert.equal(spanKind({ id: "7", kind: "message", role: "toolResult", content: "out", toolName: "bash" }), "toolResult bash");
	assert.equal(spanKind({ id: "8", kind: "message", role: "toolResult", content: "out", toolName: "bash", isError: true }), "toolResult bash (error)");
	assert.equal(spanKind({ id: "9", kind: "compaction", summary: "old" }), "compaction");
	assert.equal(
		spanKind({ id: "10", kind: "custom", customType: "sam", data: { kind: "settlement" } }),
		"custom sam (settlement)",
	);
	assert.equal(spanKind({ id: "11", kind: "custom", customType: "other", data: {} }), "custom other");
});

test("spanFullText: assistant = thinking + text + serialized toolCalls (the args are search corpus)", () => {
	const e: SpanEntry = {
		id: "a",
		kind: "message",
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "checking the gate" },
			{ type: "text", text: "running" },
			{ type: "toolCall", name: "bash", arguments: { command: "node --test test/*.ts" } },
		],
	};
	const t = spanFullText(e);
	assert.equal(t, `[thinking] checking the gate\nrunning\nbash(${JSON.stringify({ command: "node --test test/*.ts" })})`);
	// the args survive (searchable) — even a long file path:
	const long = { ...e, content: [{ type: "toolCall", name: "read", arguments: { path: "/very/long/path/that/continues/a/lot/" + "p".repeat(400) } }] };
	assert.ok(spanFullText(long).includes("…"), "very long args are capped (the corpus stays bounded)");
	// total: weird shapes degrade, never throw
	assert.equal(spanFullText({ id: "x", kind: "message", role: "user", content: 42 }), "");
	assert.equal(spanFullText({ id: "y", kind: "???" }), "");
});

test("spanFullText: user string / toolResult content / compaction summary / custom JSON", () => {
	assert.equal(spanFullText({ id: "1", kind: "message", role: "user", content: "run the gate" }), "run the gate");
	assert.equal(spanFullText({ id: "2", kind: "message", role: "toolResult", content: "tool out", toolName: "bash" }), "[toolResult bash]\ntool out", "the toolResult's verbatim text carries its provenance tag");
	assert.equal(spanFullText({ id: "3", kind: "compaction", summary: "the old context" }), "the old context");
	assert.equal(spanFullText({ id: "4", kind: "custom", customType: "sam", data: { kind: "settlement", unitId: 1 } }), '{"kind":"settlement","unitId":1}');
});

/* ── the index map ────────────────────────────────────────────────────── */

test("renderSpanIndex: the /tree-style map (kind + chars + head), capped but never lossy", () => {
	const items = spanItems([
		{ id: "u1", kind: "message", role: "user", content: "first input" },
		{ id: "a1", kind: "message", role: "assistant", content: [{ type: "text", text: "reply" }] },
		{ id: "t1", kind: "message", role: "toolResult", content: "x".repeat(5000), toolName: "bash" },
	]);
	const out = renderSpanIndex("unit 1 (rid-1)", items);
	assert.equal(out.split("\n")[0], "[span index — unit 1 (rid-1) · 3 entries · 5,034 raw chars]");
	assert.ok(out.includes("#0  user input — 11 chars :: first input"));
	assert.ok(out.includes("#1  assistant text — 5 chars :: reply"));
	assert.ok(out.includes("#2  toolResult bash — 5,018 chars :: [toolResult bash] xxxx"));
	assert.ok(out.includes("entry=<k>"), "the fetch pointer is named");
	// the cap: SPAN_INDEX_MAX_LINES+1 entries ⇒ the map shortens, the data does not
	const many: SpanEntry[] = Array.from({ length: SPAN_INDEX_MAX_LINES + 1 }, (_, i) => ({ id: `m${i}`, kind: "message", role: "user", content: `input ${i}` }));
	const capped = renderSpanIndex("unit 9", spanItems(many));
	const lines = capped.split("\n");
	assert.equal(lines[SPAN_INDEX_MAX_LINES + 1], `…+1 more entries (entry=<k> and anchor work over the FULL span)`);
	assert.equal(lines.length, SPAN_INDEX_MAX_LINES + 3, "capped map = header + N lines + overflow note + footer");
	// empty span: total
	assert.ok(renderSpanIndex("unit 0", []).includes("0 entries · 0 raw chars"));
});

/* ── the anchor over the FULL raw text ────────────────────────────────── */

test("spanAnchor: char-based windows, several hits, offset-tagged; capped; case-insensitive fallback is labelled", () => {
	const big = "a".repeat(449) + " NEEDLE " + "b".repeat(449); // the needle sits past any 400-char cap
	const items = spanItems([
		{ id: "w1", kind: "message", role: "user", content: "before" },
		{ id: "w2", kind: "message", role: "toolResult", content: big, toolName: "bash" },
	]);
	const res = spanAnchor(items, "NEEDLE");
	assert.equal(res.kind, "hits");
	if (res.kind !== "hits") return;
	assert.equal(res.hits.length, 1);
	assert.equal(res.ci, false, "the exact pass wins (no CI label)");
	assert.equal(res.hits[0].item.index, 1);
	assert.equal(res.hits[0].off, 468, "the offset counts into the FULL entry text (the 18-char tag is part of it)");
	const rendered = renderSpanAnchor(res.hits, "NEEDLE", "the raw span of unit 1 (rid-1)", res.ci);
	assert.ok(rendered.startsWith("[span anchor — 'NEEDLE' · 1 hit(s) in the raw span of unit 1 (rid-1) (exact, case-sensitive)]"));
	assert.ok(rendered.includes("#1 toolResult bash (924 chars) hit@468:"));
	assert.ok(rendered.includes("⦃NEEDLE⦄"));
	// case-insensitive fallback: the exact pass finds none
	const ci = spanAnchor(items, "needle");
	assert.equal(ci.kind, "hits");
	if (ci.kind !== "hits") return;
	assert.equal(ci.ci, true, "the CI pass is labelled");
	// the hit cap: 6 occurrences ⇒ SPAN_ANCHOR_MAX_HITS
	const six = spanItems([{ id: "s", kind: "message", role: "user", content: "NEEDLE NEEDLE NEEDLE NEEDLE NEEDLE NEEDLE" }]);
	const capped = spanAnchor(six, "NEEDLE");
	assert.equal(capped.kind, "hits");
	if (capped.kind !== "hits") return;
	assert.equal(capped.hits.length, SPAN_ANCHOR_MAX_HITS);
	// misses are values
	assert.equal(spanAnchor(items, "nope").kind, "miss");
	assert.equal(spanAnchor(items, "  ").kind, "miss", "blank anchor ⇒ miss (total)");
	assert.equal(spanAnchor([], "NEEDLE").kind, "miss", "empty span ⇒ miss (total)");
	// the miss note is actionable
	assert.ok(spanAnchorMissNote("nope", "corpus").startsWith("ANCHOR NOT FOUND in the raw span (corpus)"));
});

/* ── the verbatim chunked entry fetch ─────────────────────────────────── */

test("renderSpanEntry: verbatim fetch, chunked with a continuation pointer; total on out-of-range / empty", () => {
	// a user message (no provenance tag ⇒ clean arithmetic for the chunking invariants)
	const long = "k".repeat(SPAN_ENTRY_FETCH_CHARS + 1500);
	const fullLen = long.length;
	const fmt = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
	const items = spanItems([
		{ id: "e0", kind: "message", role: "user", content: "hi" },
		{ id: "e1", kind: "message", role: "user", content: long },
	]);
	// first chunk
	const first = renderSpanEntry("unit 1 (rid-1)", items, 1, 0);
	assert.equal(first.split("\n")[0], `[entry #1 — unit 1 (rid-1) · user input · ${fmt(fullLen)} chars]`);
	assert.ok(first.endsWith(`…[truncated: 0…${fmt(SPAN_ENTRY_FETCH_CHARS)} of ${fmt(fullLen)} chars shown — continue with entry=1 from=${SPAN_ENTRY_FETCH_CHARS}]`));
	// the continuation chunk: exact remainder, no further pointer
	const rest = fullLen - SPAN_ENTRY_FETCH_CHARS;
	const second = renderSpanEntry("unit 1 (rid-1)", items, 1, SPAN_ENTRY_FETCH_CHARS);
	assert.ok(second.startsWith(`[entry #1 — unit 1 (rid-1) · user input · ${fmt(fullLen)} chars — chars ${fmt(SPAN_ENTRY_FETCH_CHARS)}…${fmt(fullLen)}]`));
	assert.ok(second.endsWith("k".repeat(rest)));
	assert.ok(!second.includes("truncated"), "last chunk carries no continuation");
	// chunk boundary: the two chunks tile the entry exactly
	const body1 = first.split("\n").slice(1, -1).join("\n");
	const body2 = second.split("\n").slice(1).join("\n");
	assert.equal(body1.length + body2.length, long.length, "no gap, no overlap");
	// out-of-range: actionable, never a throw
	assert.match(renderSpanEntry("unit 1 (rid-1)", items, 5, 0), /^entry #5 not in this span \(unit 1 \(rid-1\)\) — the span has 2 entries \(#0…#1\)/);
	assert.match(renderSpanEntry("unit 1 (rid-1)", items, -1, 0), /^entry #-1 not in this span/);
	// empty entry: total
	const empty = spanItems([{ id: "x", kind: "message", role: "assistant", content: "" }]);
	assert.ok(renderSpanEntry("unit 1 (rid-1)", empty, 0, 0).includes("(no text in this entry"));
	// from=0 / garbage from: the full entry from the start (total)
	assert.equal(renderSpanEntry("unit 1 (rid-1)", items, 1, -5).split("\n")[1], "k".repeat(SPAN_ENTRY_FETCH_CHARS));
});

/* ── the live-branch adapter end-to-end ───────────────────────────────── */

test("spanItemsFromPlain: the branch slice between settlements resolves to the exact audited entries", () => {
	const branch: PlainEntry[] = [
		userMsg("u1", "goal input"),
		asstMsg("a1", "thinking and calls"),
		trMsg("t1", "o".repeat(300), "bash"),
		settle("s1", 1, "rid-1"),
		userMsg("u2", "next"),
	];
	const ss = settlementSpanOf(branch, "rid-1");
	assert.ok(ss);
	const items = spanItemsFromPlain(branch.slice(ss.start, ss.end));
	assert.deepEqual(items.map((i) => i.entryId), ["u1", "a1", "t1"], "exactly the span entries (the settlement marker excluded)");
	assert.equal(items[2].chars, 318, "the verbatim text carries the 18-char [toolResult bash] tag");
	assert.equal(items[2].kind, "toolResult bash");
	assert.ok(items[2].text.startsWith("[toolResult bash]\n"));
});
