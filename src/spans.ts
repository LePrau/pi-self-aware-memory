/**
 * Raw-span retrieval (v0.0.51, WISHLIST HIGH bug: "sam_retrieve with
 * unit-id can not retrieve raw span, just repeats the summary").
 *
 * The unit's RAW span — the exact entries the close audited — was banked
 * (main session branch, the audit fork, the fold tombstones) but the
 * retrieval surface only ever served the settlement line + audit text, or
 * the 400-char-capped tombstone rendering. This module adds the three
 * access modes Paul asked for (chunks + searchable), on the SAME id:
 *
 *   - span=index   the /tree-style per-entry map (kind + char count + head)
 *   - entry=<k>    verbatim fetch of one span entry (chunked via from=<n>)
 *   - anchor       search over the FULL raw entry text (±200-char windows,
 *                  several hits, case-sensitive then case-insensitive)
 *
 * Pure + total (house style): no pi, no fs, never throws; a miss is a
 * value, not an error. Backwards compatible by construction: the span
 * boundaries are the settlement ledger entries that v0.0.50 already writes
 * (no new banking — units closed BEFORE this update resolve identically).
 *
 * Design + decisions: dev repo notes/2026-11-25-retrieve-raw-span.md.
 */
import type { PlainEntry } from "./projection.ts";
import { SAM_LEDGER_CUSTOM_TYPE } from "./ledger.ts";

/** Retrieval-boundary constants (pinned by test/spans.test.ts). */
export const SPAN_INDEX_MAX_LINES = 120; // overview cap; entry/anchor still reach the full span
export const SPAN_ENTRY_FETCH_CHARS = 6_000; // one verbatim fetch
export const SPAN_ANCHOR_WINDOW = 200; // chars before + after each hit
export const SPAN_ANCHOR_MAX_HITS = 5;

/**
 * The minimal structural entry view the span logic needs. A PlainEntry
 * (live branch) and a raw session/tombstone entry both satisfy it — the
 * field names differ between the two worlds (kind vs type, message.* vs
 * flat), so index.ts adapts each into this shape before calling in.
 */
export interface SpanEntry {
	id: string;
	/** PlainEntry `kind` / raw entry `type` */
	kind: string;
	/** message only */
	role?: string;
	/** message only (string or content-block array) */
	content?: unknown;
	/** toolResult only */
	toolName?: string;
	/** toolResult only */
	isError?: boolean;
	/** custom / custom_message */
	customType?: string;
	/** custom (data-only ledger records) */
	data?: unknown;
	/** compaction */
	summary?: string;
}

/** One resolved span entry (the retrieval atom for all three modes). */
export interface SpanItem {
	/** 0-based position within the span */
	index: number;
	entryId: string;
	/** "user input" | "assistant reasoning" | "assistant text" | "assistant toolCall <names>" | "toolResult <name>" | "compaction" | "custom sam (<kind>)" | … */
	kind: string;
	/** total chars of the full raw text (the search corpus + fetch source) */
	chars: number;
	/** the full raw text (verbatim for entry fetches; the anchor corpus) */
	text: string;
	/** first 120 chars, one line (the index-map preview) */
	head: string;
}

const fmt = (n: number): string => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const oneLine = (s: string, cap = 120): string => {
	const t = s.replace(/\s+/g, " ").trim();
	return t.length > cap ? t.slice(0, cap) + "…" : t;
};

/** The compact toolCall rendering (name + capped JSON args) — part of the
 *  assistant entry's verbatim text AND its anchor corpus (a file path passed
 *  to read/edity must be findable in the raw span). */
function toolCallText(b: { type?: unknown; name?: unknown; arguments?: unknown }): string {
	if (b.type !== "toolCall" || typeof b.name !== "string") return "";
	let args = "";
	try {
		args = JSON.stringify(b.arguments ?? {});
	} catch {
		args = "(unserializable args)";
	}
	if (args.length > 300) args = args.slice(0, 300) + "…";
	return `${b.name}(${args})`;
}

/**
 * The FULL raw text of one span entry — the verbatim corpus for `entry=<k>`
 * fetches and the search corpus for `anchor`. assistant: thinking + text
 * blocks + serialized toolCalls; toolResult: the result text (with a
 * `[toolResult <name>]` tag); user: the input text; compaction: the summary;
 * custom: the record JSON. Total: unknown shapes degrade to "".
 */
export function spanFullText(e: SpanEntry): string {
	if (e.kind === "message") {
		const c = e.content;
		const parts: string[] = [];
		if (typeof c === "string") {
			if (c !== "") parts.push(c);
		} else if (Array.isArray(c)) {
			for (const b of c) {
				if (b === null || typeof b !== "object") continue;
				const o = b as { type?: unknown; text?: unknown; thinking?: unknown; name?: unknown; arguments?: unknown };
				if (o.type === "text" && typeof o.text === "string" && o.text !== "") parts.push(o.text);
				else if (o.type === "thinking" && typeof o.thinking === "string" && o.thinking !== "") parts.push(`[thinking] ${o.thinking}`);
				else {
					const t = toolCallText(o);
					if (t !== "") parts.push(t);
				}
			}
		}
		if (e.role === "toolResult") {
			return `[toolResult ${e.toolName ?? "result"}${e.isError ? " (error)" : ""}]\n` + parts.join("\n");
		}
		return parts.join("\n");
	}
	if (e.kind === "compaction") return e.summary ?? "";
	if (e.kind === "custom" || e.kind === "custom_message") {
		try {
			return JSON.stringify(e.data ?? {});
		} catch {
			return "";
		}
	}
	return "";
}

/** The tree-style kind label for the index map (Paul's /tree ask). */
export function spanKind(e: SpanEntry): string {
	if (e.kind === "message") {
		const role = e.role ?? "?";
		if (role === "user") return "user input";
		if (role === "assistant") {
			let hasThinking = false;
			let hasText = false;
			const calls: string[] = [];
			const c = e.content;
			if (typeof c === "string") {
				if (c !== "") hasText = true;
			} else if (Array.isArray(c)) {
				for (const b of c) {
					if (b === null || typeof b !== "object") continue;
					const o = b as { type?: unknown; name?: unknown };
					if (o.type === "thinking") hasThinking = true;
					else if (o.type === "text") hasText = true;
					else if (o.type === "toolCall" && typeof o.name === "string") calls.push(o.name);
				}
			}
			if (calls.length > 0) return `assistant toolCall ${calls.join(", ")}`;
			if (hasThinking) return "assistant reasoning";
			if (hasText) return "assistant text";
			return "assistant (empty)";
		}
		if (role === "toolResult") return `toolResult ${e.toolName ?? "result"}${e.isError ? " (error)" : ""}`;
		return role;
	}
	if (e.kind === "compaction") return "compaction";
	if (e.kind === "custom") {
		if (e.customType === SAM_LEDGER_CUSTOM_TYPE) {
			const k = (e.data as { kind?: unknown } | undefined)?.kind;
			return `custom sam (${typeof k === "string" ? k : "?"})`;
		}
		return `custom ${e.customType ?? "?"}`;
	}
	if (e.kind === "custom_message") return `custom_message ${e.customType ?? "?"}`;
	return e.kind !== "" ? e.kind : "?";
}

/** Resolve a list of structural span entries into SpanItems (index order). */
export function spanItems(entries: readonly SpanEntry[]): SpanItem[] {
	return entries.map((e, i) => {
		const text = spanFullText(e);
		return {
			index: i,
			entryId: e.id,
			kind: spanKind(e),
			chars: text.length,
			text,
			head: oneLine(text),
		};
	});
}

/**
 * The /tree-style per-entry map of a unit's raw span (Paul: "like /tree"):
 * kind + char count + a one-line head per entry, bounded to
 * SPAN_INDEX_MAX_LINES (deeper spans stay fully reachable via entry/anchor).
 */
export function renderSpanIndex(label: string, items: SpanItem[]): string {
	const total = items.reduce((n, i) => n + i.chars, 0);
	const l: string[] = [];
	l.push(`[span index — ${label} · ${items.length} entries · ${fmt(total)} raw chars]`);
	const shown = items.slice(0, SPAN_INDEX_MAX_LINES);
	for (const it of shown) {
		l.push(`#${it.index}  ${it.kind} — ${fmt(it.chars)} chars${it.head === "" ? "" : ` :: ${it.head}`}`);
	}
	if (items.length > shown.length) {
		l.push(`…+${items.length - shown.length} more entries (entry=<k> and anchor work over the FULL span)`);
	}
	l.push(`(fetch an entry: entry=<k> · search the full text: anchor "<phrase>")`);
	return l.join("\n");
}

interface SpanHit {
	item: SpanItem;
	off: number;
}

/** The span-anchor outcome: hit windows (tagged exact vs case-insensitive) or a total miss. */
export type SpanAnchorOutcome = { kind: "hits"; hits: SpanHit[]; ci: boolean } | { kind: "miss" };

/**
 * Anchor search over the FULL raw entry text of the span (the WISHLIST ask:
 * "searchable" beyond the 400-char rendering): up to SPAN_ANCHOR_MAX_HITS
 * char-based windows of ±SPAN_ANCHOR_WINDOW, each tagged with its entry.
 * Case-sensitive first; a zero-hit exact pass retries case-insensitive
 * (labelled on the render). Total: a miss is a value, never a throw (the
 * caller falls back to the pre-existing anchor-over-audit-text behaviour —
 * or renders its own miss note when there is no fallback corpus).
 */
export function spanAnchor(items: readonly SpanItem[], anchor: string): SpanAnchorOutcome {
	const a = anchor.trim();
	if (a === "" || items.length === 0) return { kind: "miss" };
	const find = (fold: boolean): SpanHit[] => {
		const needle = fold ? a.toLowerCase() : a;
		const out: SpanHit[] = [];
		for (const it of items) {
			const hay = fold ? it.text.toLowerCase() : it.text;
			let off = hay.indexOf(needle);
			while (off !== -1 && out.length < SPAN_ANCHOR_MAX_HITS) {
				out.push({ item: it, off });
				off = hay.indexOf(needle, off + Math.max(1, needle.length));
			}
		}
		return out;
	};
	const hits = find(false);
	if (hits.length > 0) return { kind: "hits", hits, ci: false };
	const ciHits = find(true);
	if (ciHits.length > 0) return { kind: "hits", hits: ciHits, ci: true };
	return { kind: "miss" };
}

/** Render a span-anchor hit list. */
export function renderSpanAnchor(hits: SpanHit[], anchor: string, corpusLabel: string, ci: boolean): string {
	const l: string[] = [];
	l.push(`[span anchor — '${anchor}' · ${hits.length} hit(s) in ${corpusLabel}${ci ? " (case-insensitive match; exact case-sensitive pass found none)" : " (exact, case-sensitive)"}]`);
	for (const h of hits) {
		const from = Math.max(0, h.off - SPAN_ANCHOR_WINDOW);
		const to = Math.min(h.item.text.length, h.off + anchor.length + SPAN_ANCHOR_WINDOW);
		const before = from > 0 ? "…" : "";
		const after = to < h.item.text.length ? "…" : "";
		const window = h.item.text.slice(from, h.off) + "⦃" + h.item.text.slice(h.off, h.off + anchor.length) + "⦄" + h.item.text.slice(h.off + anchor.length, to);
		l.push(`#${h.item.index} ${h.item.kind} (${fmt(h.item.chars)} chars) hit@${h.off}:`);
		l.push(`  ${before}${oneLine(window, 500)}${after}`);
	}
	l.push(`(fetch the full entry: entry=<k>)`);
	return l.join("\n");
}

/** The actionable miss note (raw-span corpus only — no fallback corpus). */
export function spanAnchorMissNote(anchor: string, corpusLabel: string): string {
	return `ANCHOR NOT FOUND in the raw span (${corpusLabel}): '${anchor}' (exact, case-sensitive AND case-insensitive). Re-anchor with a shorter exact phrase, or orient with span=index and fetch an entry with entry=<k>.`;
}

/* ── adapters: the two entry worlds → SpanEntry ────────────────────────── */

/** Adapter: a live-branch entry (PlainEntry) → the structural span view. */
export function spanEntryOfPlain(e: PlainEntry): SpanEntry {
	switch (e.kind) {
		case "message": {
			const m = e.message;
			return { id: e.id, kind: "message", role: m.role, content: m.content, toolName: m.toolName, isError: m.isError };
		}
		case "compaction":
			return { id: e.id, kind: "compaction", summary: e.summary };
		case "custom":
			return { id: e.id, kind: "custom", customType: e.customType, data: e.data };
		case "custom_message":
			return { id: e.id, kind: "custom_message", customType: e.customType, content: e.content };
		case "context_edit":
			return { id: e.id, kind: "context_edit" };
	}
}

/** Adapter: a raw session / tombstone entry (RawEntry shape) → the structural span view. */
export function spanEntryOfRaw(e: { id: string; type?: string; parentId?: string | null; message?: { role?: string; content?: unknown; stopReason?: unknown; toolCallId?: string; toolName?: string; isError?: boolean } | undefined; customType?: string; data?: unknown; summary?: string }): SpanEntry {
	if (e.type === "message") {
		const m = e.message;
		return { id: e.id, kind: "message", role: m?.role, content: m?.content, toolName: m?.toolName, isError: m?.isError };
	}
	if (e.type === "compaction") return { id: e.id, kind: "compaction", summary: e.summary };
	return { id: e.id, kind: e.type ?? "?", customType: e.customType, data: e.data };
}

/** Resolve a live-branch slice into SpanItems. */
export function spanItemsFromPlain(entries: readonly PlainEntry[]): SpanItem[] {
	return spanItems(entries.map(spanEntryOfPlain));
}

/** Resolve raw session / tombstone entries into SpanItems. */
export function spanItemsFromRaw(entries: readonly { id: string; type?: string; parentId?: string | null; message?: { role?: string; content?: unknown; stopReason?: unknown; toolCallId?: string; toolName?: string; isError?: boolean } | undefined; customType?: string; data?: unknown; summary?: string }[]): SpanItem[] {
	return spanItems(entries.map(spanEntryOfRaw));
}

/**
 * Verbatim fetch of one span entry, chunked (the WISHLIST "in chunks"):
 * at most SPAN_ENTRY_FETCH_CHARS per call, with a continuation pointer
 * (`from=<n>`) when the entry is longer. Total: out-of-range k ⇒ an
 * actionable "not in this span" message, never an error.
 */
export function renderSpanEntry(label: string, items: readonly SpanItem[], k: number, from: number): string {
	if (!Number.isInteger(k) || k < 0 || k >= items.length) {
		return `entry #${k} not in this span (${label}) — the span has ${items.length} entries (#0…#${items.length - 1}). Use span=index to see the map.`;
	}
	const it = items[k];
	const f = Number.isInteger(from) && from > 0 ? from : 0;
	const end = Math.min(it.chars, f + SPAN_ENTRY_FETCH_CHARS);
	const body = it.text.slice(f, end);
	const l: string[] = [];
	l.push(`[entry #${k} — ${label} · ${it.kind} · ${fmt(it.chars)} chars${f > 0 ? ` — chars ${fmt(f)}…${fmt(end)}` : ""}]`);
	if (it.chars === 0) {
		l.push("(no text in this entry — e.g. a ledger record boundary or an empty message)");
	} else {
		l.push(body);
		if (end < it.chars) {
			l.push(`…[truncated: ${fmt(f)}…${fmt(end)} of ${fmt(it.chars)} chars shown — continue with entry=${k} from=${end}]`);
		}
	}
	return l.join("\n");
}

/* ── span boundaries (settlement ledger entries, branch order) ───────── */

/** The resolved raw span of a settlement unit (a branch slice). */
export interface SettlementSpan {
	/** branch.slice(start, end) is the unit's raw span (the settlement entry itself is excluded) */
	start: number;
	end: number;
	unitId: number;
	retrievalId: string;
}

/**
 * Unit N's raw span, delimited by the settlement ledger entries in branch
 * order: strictly between the PREVIOUS settlement entry (or the branch
 * head) and this unit's OWN settlement entry (excluded — it is the
 * boundary marker, already served as the settlement line). This is the
 * SAME boundary convention the audit itself uses (src/units.ts
 * resolveCloseUnitSpan) and the dots already count with
 * (closedSpanStats, index.ts) — no new banking, so units closed BEFORE
 * v0.0.51 resolve identically.
 *
 * First match wins (retrievalId is unique per settlement; a re-closed
 * unitId keeps its FIRST span — the same first-match order the pre-update
 * audit-text resolution used). Total: undefined when the id/unitId has no
 * settlement on the branch.
 */
export function settlementSpanOf(branch: readonly PlainEntry[], id: string, unitId?: number): SettlementSpan | undefined {
	const idxs: number[] = [];
	for (let i = 0; i < branch.length; i++) {
		const e = branch[i];
		if (e.kind !== "custom" || e.customType !== SAM_LEDGER_CUSTOM_TYPE) continue;
		const d = e.data as { kind?: unknown } | undefined;
		if (d?.kind !== "settlement") continue;
		idxs.push(i);
	}
	for (const end of idxs) {
		const d = (branch[end] as { data?: unknown }).data as
			| { unitId?: unknown; retrievalId?: unknown }
			| undefined;
		const uid = typeof d?.unitId === "number" ? d.unitId : undefined;
		const rid = typeof d?.retrievalId === "string" ? d.retrievalId : undefined;
		const byId = rid !== undefined && rid === id;
		const byUnit = unitId !== undefined && uid === unitId;
		if (!byId && !byUnit) continue;
		// the previous settlement on the branch (the open span before the
		// FIRST settlement starts at the branch head, preamble included —
		// raw is raw)
		let prev = -1;
		for (const s of idxs) {
			if (s < end) prev = s;
		}
		return { start: prev + 1, end, unitId: uid ?? -1, retrievalId: rid ?? "" };
	}
	return undefined;
}
