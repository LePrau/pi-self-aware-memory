/**
 * P5 branch-audit — pure logic (no pi, no fs in the parse family; the file
 * reader is the single fs touchpoint and is total: unreadable ⇒ the settle
 * is refused, never throws into the session).
 *
 * Design: dev repo `2026-09-30-p5-branch-audit.md` (v2, decisions absorbed
 * 2026-09-30 night). Flow: close (main line) → `/sam audit <unit>` command
 * forks the session at the current leaf (position "at" — the FULL unit
 * context, incl. the last assistant line, is on the fork), delivers
 * `branchAuditInstruction` on the FORK, waits for the reply, switches back;
 * the main session's next settle captures the verdict FROM THE FORK FILE
 * (this module), appends the settlement record (retrievalId + digest) and
 * commits the terminal through the UNCHANGED R3 gate/proof machinery.
 *
 * Invariants this file protects:
 * - the main session file never contains the `[sam-audit]` instruction or
 *   the audit reply (the battery asserts exactly that);
 * - verdict parseability: line 1 stays the R2 contract (VERIFIED /
 *   CORRECTIONS: …) so parseVerdict-based consumers keep working;
 * - settlement idempotence (a second settle for the same unit is a no-op —
 *   the double-settle trap of a flaky switch-back);
 * - retrieval: the retrievalId is a stable content sha (12 hex) over
 *   (auditFile + verdict-leaf id + reply text) — resolvable from the
 *   settlement record alone (sam_retrieve / compaction-takeover summary).
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { parseVerdict, assistantText, type Verdict } from "./verdict.ts";
import { BRANCH_AUDIT_SECTION_NAMES, AUDIT_INSTRUCTION_PREFIX, AUDIT_DEADLINE_PREFIX, AUTO_STUB_PREFIX, settlementLine, autoRetireBlock, AUTO_RETIRE_HEADING_PREFIX } from "./protocol.ts";
import { SAM_LEDGER_CUSTOM_TYPE } from "./ledger.ts";
import { isSamInjected } from "./protocol.ts"; // v0.0.39: the span-gap preamble scan
import { messageText, type PlainContent, type PlainEntry } from "./projection.ts";
import { retiredStates, supersedesMap, isAutoRetireAction, type AutoRetireAction, type RetireLedgerEntry } from "./retire.ts"; // v5 RETIRE (2026-10-06) + context-pressure safenet (2026-10-16): the pure state + render helpers
import { goalBlock, softWrap, stripGoalBlock, type SamGoalRecord } from "./goal.ts";
import { samEffectiveRaw } from "./settings.ts"; // v0.0.20/21: the settings dial layer (cycle is call-time-only)

/* ── raw entry view (pi's session-file shape; total over unknown types) ── */
export interface RawEntry {
	id: string;
	parentId?: string | null;
	type: string;
	message?: { role?: string; content?: unknown; stopReason?: unknown } | undefined;
	customType?: string;
	data?: unknown;
	summary?: string;
	/** compaction entries only (v0.0.24 reduced fork, option B) */
	firstKeptEntryId?: string | null;
	/** header line only (type "session") — v0.0.24 reduced fork copies it */
	version?: number;
	cwd?: string;
	parentSession?: string;
}

/**
 * Lenient reader for a pi session file (NDJSON, as measured on the live
 * banks — one JSON entry per line; a JSON array is tolerated too).
 * Unreadable / unparseable ⇒ [] (total: the settle refuses on empty).
 */
export function readRawSessionFile(filePath: string): RawEntry[] {
	let text: string;
	try {
		text = fs.readFileSync(filePath, "utf8");
	} catch {
		return [];
	}
	const trimmed = text.trim();
	if (trimmed === "") return [];
	try {
		const arr = JSON.parse(trimmed);
		if (Array.isArray(arr)) return arr as RawEntry[];
	} catch {
		// not a JSON array ⇒ try NDJSON
	}
	const out: RawEntry[] = [];
	for (const line of trimmed.split("\n")) {
		const t = line.trim();
		if (t === "") continue;
		try {
			out.push(JSON.parse(t) as RawEntry);
		} catch {
			// skip the bad line (total)
		}
	}
	return out;
}

/**
 * The last path segment of a session file path, on any platform (v0.0.45).
 * Session file paths are platform-native: POSIX slashes, Windows
 * backslashes (and mixed). A forward-slash-only split returns the WHOLE
 * absolute Windows path — the exact defect that made the native-fork prepare
 * join the session dir onto its own absolute fork path (the doubled
 * `dir\dir\file` path of the audit child's `--session`, measured 2026-11-17
 * on a Windows install, pi 1.5.2).
 */
export function baseNameOf(p: string): string {
	const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
	return i === -1 ? p : p.slice(i + 1);
}

export function entryText(e: RawEntry): string {
	if (e.type === "message" && e.message) {
		return assistantText((e.message.content ?? "") as string | unknown[]);
	}
	if (e.type === "compaction") return e.summary ?? "";
	if (e.type === "custom" && e.data !== undefined) {
		try {
			return JSON.stringify(e.data);
		} catch {
			return "";
		}
	}
	return "";
}

export function isAssistantMessage(e: RawEntry): boolean {
	return e.type === "message" && e.message?.role === "assistant";
}

export function isUserMessage(e: RawEntry): boolean {
	return e.type === "message" && e.message?.role === "user";
}

/* ── audit-instruction text (a user message with the SAM audit prefix) ── */

export interface AuditTurn {
	unitId: number;
	instructionId: string;
	replyId: string | undefined;
	replyText: string;
	/** 2026-10-04 (F-12 class): the stopReason of the LAST assistant entry
	 * after the instruction (the turn the audit ended on — the child's own
	 * session file carries it; measured F-12 u4 ×2: "length"). Undefined
	 * when no assistant entry followed the instruction. Used ONLY for the
	 * missing-reply class split (closeaudit.ts `missingAuditReplyClass`);
	 * a present reply is graded on the verdict contract unchanged. */
	lastAssistantStopReason?: string;
}

/**
 * Finds the LAST `[sam-audit] Unit N` instruction on an entry list and the
 * first assistant message after it (the verdict reply). Returns undefined
 * when no instruction is present (the settle must then refuse — F1: no
 * capture from a branch that has no audited turn).
 */
/** The user-message text of an entry (string or text-block content). */
function userMessageText(e: RawEntry): string {
	const text = (e as { message?: { content?: unknown } }).message?.content;
	return typeof text === "string" ? text : Array.isArray(text) ? text.map((b) => (b && typeof b === "object" && "text" in (b as object) ? String((b as { text: unknown }).text) : "")).join("") : "";
}

export function findLastAuditTurn(entries: readonly RawEntry[]): AuditTurn | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		if (!isUserMessage(e)) continue;
		const t = userMessageText(e);
		if (!t.startsWith(AUDIT_INSTRUCTION_PREFIX)) continue;
		const m = t.slice(AUDIT_INSTRUCTION_PREFIX.length).match(/^\s*Unit\s*(\d+)/);
		if (!m) continue;
		let replyId: string | undefined;
		let replyText = "";
		let lastStopReason: string | undefined;
		// The reply is the LAST non-empty assistant entry after the instruction
		// (and before the next user turn). Live measurement (rep-1, banked): the
		// auditor legitimately works with tool calls between instruction and reply
		// (the instruction permits reading the raw span), so the first assistant
		// entry is often a thinking/toolCall step with no text — skipping empties
		// and keeping the last non-empty one is the correct final-reply semantics.
		// (Walk mocks answer in a single text assistant, where this is identical.)
		for (let j = i + 1; j < entries.length; j++) {
			if (isAssistantMessage(entries[j])) {
				// Last-turn observation (F-12 class, 2026-10-04): how the audit
			// ENDED — the child's own measured stopReason, for the no-reply
			// deferral site in the close pipeline (a reply, once present, is
			// graded on the verdict contract unchanged).
				const sr = (entries[j].message as { stopReason?: unknown })?.stopReason;
				if (typeof sr === "string") lastStopReason = sr;
				const content = (entries[j].message as { content?: unknown })?.content;
				const text = content !== undefined ? assistantText(content as string | unknown[]) : "";
				if (text.trim() !== "") {
					replyId = entries[j].id;
					replyText = text;
				}
				// empty assistant = tool-call step or a pi-banked empty message
				// (500-retry shape) — not a reply; keep scanning
				continue;
			}
			if (isUserMessage(entries[j])) {
				// v0.0.11 (2026-10-17, Paul — the deadline nudge): the nudge message is
				// TRANSPARENT, not a user-turn boundary. Measured pi 0.87.1: the print-
				// run loop continues with a further turn whenever a message is queued,
				// so the verdict may legitimately FOLLOW the nudge (the nudge asks the
				// auditor to re-emit its verdict — the reply of record is the last
				// non-empty assistant turn after the LAST nudge). Any other user turn
				// still breaks the scan (no clean reply).
				if (userMessageText(entries[j]).startsWith(AUDIT_DEADLINE_PREFIX)) continue;
				break;
			}
		}
		return { unitId: parseInt(m[1], 10), instructionId: e.id, replyId, replyText, ...(lastStopReason !== undefined ? { lastAssistantStopReason: lastStopReason } : {}) };
	}
	return undefined;
}

/**
 * v0.0.25 (2026-10-25, summary child): the STUB CHILD's reply turn — found
 * the same way as the audit turn (mirror of findLastAuditTurn, over the
 * SAME RawEntry shape, the child's FORK FILE), but the payload is not text:
 * the child commits the stub by CALLING update_unit, so the reply of record
 * is the LAST update_unit toolCall's arguments after the [sam-stub] Unit N
 * instruction (model-free extraction — the parent never re-derives the
 * stub from the child's prose). Same scan discipline: the deadline-nudge
 * user message is transparent, any other user turn breaks the scan, the
 * child's measured stopReason rides for the F-12 class split (truncated vs
 * missing). A text-only child reply (no update_unit call) ⇒ stubArgs
 * undefined ⇒ the parent classifies it (stopReason "length" ⇒
 * stub-reply-truncated(length), else stub-reply-missing).
 */
export interface StubTurn {
	unitId: number;
	instructionId: string;
	/** the LAST update_unit toolCall's args after the instruction (total-safe:
	 *  stub is always a string, "" when absent; unitId only when present). */
	stubArgs?: { stub: string; unitId?: number };
	/** how the child's LAST turn ended (the F-12 class split, as on the
	 *  audit side). Undefined when no assistant entry followed the
	 *  instruction. */
	lastAssistantStopReason?: string;
}

export function findLastStubTurn(entries: readonly RawEntry[]): StubTurn | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		if (!isUserMessage(e)) continue;
		const t = userMessageText(e);
		if (!t.startsWith(AUTO_STUB_PREFIX)) continue;
		const m = t.slice(AUTO_STUB_PREFIX.length).match(/^\s*Unit\s*(\d+)/);
		if (!m) continue;
		let stubArgs: StubTurn["stubArgs"];
		let lastStopReason: string | undefined;
		for (let j = i + 1; j < entries.length; j++) {
			if (isAssistantMessage(entries[j])) {
				const sr = (entries[j].message as { stopReason?: unknown })?.stopReason;
				if (typeof sr === "string") lastStopReason = sr;
				const content = (entries[j].message as { content?: unknown })?.content;
				if (Array.isArray(content)) {
					for (const b of content) {
						if (b && typeof b === "object" && (b as { type?: unknown }).type === "toolCall" && (b as { name?: unknown }).name === "update_unit") {
							const args = (b as { arguments?: unknown }).arguments;
							const ao = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : undefined;
							const stub = typeof ao?.["stub"] === "string" ? ao["stub"] : "";
							const uid = typeof ao?.["unitId"] === "number" ? ao["unitId"] : undefined;
							stubArgs = { stub, ...(uid !== undefined ? { unitId: uid } : {}) };
						}
					}
				}
				continue;
			}
			if (isUserMessage(entries[j])) {
				if (userMessageText(entries[j]).startsWith(AUDIT_DEADLINE_PREFIX)) continue;
				break;
			}
		}
		return { unitId: parseInt(m[1], 10), instructionId: e.id, ...(stubArgs !== undefined ? { stubArgs } : {}), ...(lastStopReason !== undefined ? { lastAssistantStopReason: lastStopReason } : {}) };
	}
	return undefined;
}

/* ── the structured reply (line 1 verdict + section lines) ── */

export interface BranchAuditParse {
	verdict: Verdict;
	sections: Record<string, string>;
	/** true when every line is accounted for (the verdict line + known sections).
	 *  v0.0.18: a filler preamble or filler between sections ⇒ false. */
	parsedClean: boolean;
}

/**
 * Staged capture of a completed branch audit (set by the /sam audit command
 * on the fork, and by the session_start backstop after a switch-back).
 * Consumed exactly once by the settle step-2 branch path.
 */
export interface BranchAuditStaged {
	unitId: number;
	auditFile: string;
	replyId: string;
	replyText: string;
}

/**
 * Parses the branch-audit reply. Line 1: the R2 verdict contract (so
 * VERIFIED / CORRECTIONS-classification is byte-identical to parseVerdict).
 * Remaining lines: `NAME: content` for the five known section names; a
 * section's content spans until the next known section name or EOF (EVIDENCE
 * may be long). Unknown lines do NOT fail the parse (tolerant — the verdict
 * is what gates; parsedClean reports whether anything unexplained showed up).
 *
 * v0.0.18 (2026-10-20, Paul — narrative-first audit failures, dev doc
 * `2026-10-19-narrative-first-audit-failures.md`): the audit INSTRUCTION
 * stays strict (line 1 IS the contract; wording untouched), but the PARSER
 * is lenient about filler. When line 1 is not a model verdict, the first
 * LATER line that parses as one anchors the parse — a couple of prose lines
 * before a contract-conform reply (or filler between sections) no longer
 * invalidate the audit. Direction (Paul): verdict first, details after —
 * the FIRST verdict line wins; a second model-verdict line is bad filler
 * (unexplained, never a re-anchor). A reply with no verdict line at all
 * stays UNAUDITABLE exactly as before (the D9 hatch).
 */
export function parseBranchAuditReply(reply: string): BranchAuditParse {
	const lines = (reply ?? "").replace(/\r\n/g, "\n").split("\n");
	// Anchor: line 1 comes first (R2 contract, case-insensitive, and since
	// v0.0.55 also tolerant of markdown/punctuation wrappers). Otherwise the
	// filler rescue: the first later line that reads as a model verdict
	// (first-wins — verdict first, details after). v0.0.55 (Paul, 2026-12-03):
	// a RESCUED anchor must carry the UPPERCASE token — the per-fact markers
	// ('plausible: <fact>', 'unverified: <fact>') are lowercase by contract
	// and can never stand in as the unit's verdict.
	let anchor = -1;
	let head = verdictLineOf(lines[0] ?? "", false);
	if (head !== null) anchor = 0;
	else {
		for (let i = 1; i < lines.length; i++) {
			head = verdictLineOf(lines[i] ?? "", true);
			if (head !== null) {
				anchor = i;
				break;
			}
		}
	}
	if (head === null || anchor === -1) {
		return { verdict: { class: "UNAUDITABLE" }, sections: {}, parsedClean: false };
	}
	let verdict: Verdict = head.verdict;
	const sections: Record<string, string> = {};
	const known = new Set<string>([...BRANCH_AUDIT_SECTION_NAMES, "CORRECTIONS"]);
	let current: string | null = null;
	// CORRECTIONS: the list starts on the verdict line (R2 shape) and, since
	// v0.0.55, keeps collecting on the following lines (an open section — a
	// bare 'CORRECTIONS:' line 1 takes its whole list from there).
	if (verdict.class === "CORRECTIONS") {
		sections["CORRECTIONS"] = verdict.corrections ?? "";
		current = "CORRECTIONS";
	}
	// A rescued anchor means the preamble is unexplained (parsedClean=false);
	// a line-1 anchor starts clean, as before.
	let parsedClean = anchor === 0;
	for (let i = anchor + 1; i < lines.length; i++) {
		const line = lines[i];
		if (line.trim() === "") continue;
		const m = line.match(/^([A-Za-z0-9_\-]+)\s*:\s?([\s\S]*)$/);
		const name = m ? m[1].toUpperCase() : null;
		if (name && known.has(name)) {
			current = name;
			const content = (m ? m[2] : "").trim();
			const prev = sections[current];
			// v0.0.55: a repeated header only re-initializes the section when
			// it RESTATES the section's first line (the duplicate-filler
			// shape); distinct content appends — an earlier list is never lost.
			if (prev === undefined || prev === "" || prev.split("\n")[0] === content) sections[current] = content;
			else if (content !== "") sections[current] = `${prev}\n${content}`;
		} else if (current !== null) {
			sections[current] = sections[current] === "" ? line.trim() : `${sections[current]}\n${line.trim()}`;
		} else if (parsedClean) {
			parsedClean = false; // filler / unexplained line outside a section
		}
	}
	const corrections = (sections["CORRECTIONS"] ?? "").trim();
	if (verdict.class === "CORRECTIONS") {
		// a CORRECTIONS verdict with no list is no verdict at all (parseVerdict parity)
		if (corrections === "") return { verdict: { class: "UNAUDITABLE" }, sections: {}, parsedClean: false };
		if ((verdict.corrections ?? "") === "") verdict = { class: "CORRECTIONS", corrections };
	} else if (corrections !== "" && !isEmptyCorrections(corrections)) {
		// v0.0.55 (Paul): refutation dominates — a non-empty CORRECTIONS
		// section anywhere beats a weaker anchor (the reply contradicts
		// itself; the correction is the information to keep).
		verdict = { class: "CORRECTIONS", corrections };
		parsedClean = false;
	}
	return { verdict, sections, parsedClean };
}

/** v0.0.55: the "no corrections" spellings a model drops into an otherwise
 *  passing reply — none of them is a refutation. */
function isEmptyCorrections(text: string): boolean {
	return /^(?:none|n\/?a|nothing|-+|—|no corrections?)\.?$/i.test(text.trim());
}

/**
 * v0.0.55: one candidate line → its verdict, tolerant of the wrappers
 * models put around the contract token — `**X**`, `` `X` ``, `# X`, `> X`,
 * `X.`, `Verdict: X`, and a dash separator (`X — note`) standing in for
 * the colon. A bare `CORRECTIONS:` comes back as CORRECTIONS with an empty
 * list (the caller collects it from the following lines). `upperOnly` (the
 * rescue path): the token must be written uppercase. null = no verdict line.
 */
function verdictLineOf(raw: string, upperOnly: boolean): { verdict: Verdict } | null {
	let s = (raw ?? "").trim();
	s = s.replace(/^#{1,6}\s+/, "").replace(/^>\s*/, "").replace(/^[*_`]+/, "");
	const lead = s.match(/^verdict\s*[*_`]*\s*[:\-–—]\s*[*_`]*\s*/i);
	if (lead) s = s.slice(lead[0].length);
	const tok = s.match(/^(NOT-YET-VERIFIED|VERIFIED|CORRECTIONS|PLAUSIBLE)\b/i);
	if (!tok) return null;
	const token = tok[1];
	if (upperOnly && token !== token.toUpperCase()) return null;
	const rest = s.slice(token.length).replace(/^[*_`]+/, "").trim();
	let canonical: string;
	if (rest === "" || /^[.!]+[*_`]*$/.test(rest)) canonical = token;
	else if (/^[:\-–—]/.test(rest)) {
		const note = rest.slice(1).replace(/^[\s*_`]+/, "").trim();
		if (note === "" && token.toUpperCase() === "CORRECTIONS") return { verdict: { class: "CORRECTIONS", corrections: "" } };
		canonical = `${token}: ${note}`;
	} else return null; // a verdict word with prose after it is no verdict
	const v = parseVerdict(canonical);
	return v.class === "UNAUDITABLE" ? null : { verdict: v };
}

/* ── retrieval id + settlement record ── */

/**
 * Stable retrieval id (12 hex): sha256 over auditFile + verdict-leaf id +
 * reply text (the exact bytes the model produced on the fork). Deterministic
 * ⇒ the settlement record is self-resolving (sam_retrieve needs nothing but
 * the record; the banked files carry the rest).
 */
export function retrievalIdOf(auditFile: string, replyId: string, replyText: string): string {
	const h = createHash("sha256");
	h.update(auditFile);
	h.update("\0");
	h.update(replyId ?? "");
	h.update("\0");
	h.update(replyText ?? "");
	return h.digest("hex").slice(0, 12);
}

/** The settlement ledger record (a `sam` custom entry, kind "settlement").
 * D8/D9 (2026-10-02): the verdict union gains the light rung
 * (`NOT-YET-VERIFIED`) and the audit-failure hatch (`UNVERIFIED-AUDIT-FAILED`);
 * `supersedes` names the retrieval id a later (upgrade) settlement replaces
 * — upgrades APPEND (the session journal is append-only), and the takeover
 * consumer keeps the latest-per-unit (latest-wins). */
export interface SamSettlementRecord {
	v: 1;
	kind: "settlement";
	unitId: number;
	retrievalId: string;
	/** D8/D9: + NOT-YET-VERIFIED (light) / UNVERIFIED-AUDIT-FAILED (hatch);
	 *  2026-10-16: + AUTO-RETIRE (the synthesized system settlement);
	 *  2026-10-17: + PLAUSIBLE (the medium-tier outcome — a thorough audit
	 *  that cannot fully verify says PLAUSIBLE instead of hiding the
	 *  unverified in markers) */
	verdict: "VERIFIED" | "CORRECTIONS" | "PLAUSIBLE" | "NOT-YET-VERIFIED" | "UNVERIFIED-AUDIT-FAILED" | "UNAUDITABLE" | "AUTO-RETIRE" | "PRE-CHECKED";
	sections: Record<string, string>;
	line: string;
	auditFile: string;
	replyId: string | null;
	parsedClean: boolean;
	/** D9 upgrade path: the retrieval id this settlement supersedes (if any) */
	supersedes?: string;
	ts: number;
	/** D11 batch (2026-10-02): the STUB for weak settlements (content survival —
	 *  "so the summary does not get lost"; the D9-hatch parity). Optional: pre-batch
	 *  records and the v3 dial never carry one (their line shape stays byte-stable). */
	stub?: string;
	/** v0.0.25 (2026-10-25, fork mode): true = the PLACEHOLDER settlement —
	 *  the summary child's stub landed but the audit has not run ("summary
	 *  child, audit pending"). Committed when the fork-mode close record
	 *  commits (F1/F6); the real audit settlement (or the D9-hatch failure
	 *  settlement) supersedes it — the commit guards key off the flag, not
	 *  the rung alone (any later settlement, even a same-rung light NYV,
	 *  supersedes the placeholder). Absent = a real audit settlement.
	 *  The takeover heading distinguishes it from a real light audit:
	 *  "(summary child, audit pending)" vs "(light)". */
	auditPending?: boolean;
}

/** 2026-11-18 (stub pre-checks, Phase D — summary carry): the settlement
 *  summary's deterministic pre-checks section (positives only —
 *  renderPrecheckPositives in precheck-run.ts). Section key + heading.
 *  Absent = the pre-check did not run (dial off, no ctx.executeTool, the
 *  circuit breaker, or no positives) — the section is omitted entirely
 *  (confirmed suggestion 3). */
export const PRECHECKS_SECTION = "PRE-CHECKS";
export const PRECHECKS_SECTION_HEADING = "PRE-CHECKS (deterministic — no model reasoning involved)";

export function buildSettlementRecord(
	unitId: number,
	auditFile: string,
	replyId: string | undefined,
	replyText: string,
	timestamp?: number,
	stub?: string,
	prechecks?: string, // 2026-11-18 (Phase D): the rendered positives block (empty/absent = omitted)
): SamSettlementRecord | undefined {
	if (replyId === undefined) return undefined; // no audited reply ⇒ no settlement (refuse)
	const parse = parseBranchAuditReply(replyText);
	const id = retrievalIdOf(auditFile, replyId, replyText);
	const sections: Record<string, string> = { ...parse.sections };
	// D8: the light rung's delivery note rides the record (sections map +
	// line), so retrieve/settlement-line/takeover all carry it.
	if (parse.verdict.class === "NOT-YET-VERIFIED" && parse.verdict.note !== undefined) {
		sections["NOT-YET-VERIFIED"] = parse.verdict.note;
	}
	// D11 batch (2026-10-02): the weak (light) settlement carries the STUB from
	// the close record (content survival — the model's summary must not be lost
	// in the post-compaction context).
	// 2026-11-19 (layout decision, Paul): ALL settlements carry the STUB — the
	// summary is reasoning-order: the stub's claims first, then the positively
	// checked pre-check facts, then the audit's own verdict (last entry wins for
	// reasoning, increasing in weight/importance). The audit loses information
	// that only the stub holds; keeping them together increases coherence.
	if (stub !== undefined && stub.trim() !== "") {
		sections["STUB"] = stub.trim();
	}
	// 2026-11-18 (Phase D): the deterministic pre-check positives ride EVERY
	// settlement (confirmed suggestion 1 — the facts are pre-audit close
	// data, independent of the audit outcome). The section is NOT part of
	// the one-line settlementLine (that shape stays byte-stable) — it
	// renders in the settlement block only.
	if (prechecks !== undefined && prechecks.trim() !== "") {
		sections[PRECHECKS_SECTION] = prechecks.trim();
	}
	return {
		v: 1,
		kind: "settlement",
		unitId,
		retrievalId: id,
		verdict: parse.verdict.class,
		sections,
		line: settlementLine(id, parse.verdict.class, sections),
		auditFile,
		replyId,
		parsedClean: parse.parsedClean,
		ts: timestamp ?? Date.now(),
		...(stub !== undefined && stub.trim() !== "" ? { stub: stub.trim() } : {}),
	};
}

/**
 * D9 (2026-10-02, the audit-failure hatch): the SYNTHESIZED settlement —
 * the audit failed completely (spawn/timeout/handoff/unparseable, whatever
 * the reason), so there is no auditor reply to settle. Paul's contract:
 * the model's summary is treated as UNVERIFIED, its claims as "must be
 * verified before acted upon", yet it SETTLES — "it would still hold the
 * filenames, dates, hashes and whatever the model summarized" (that is the
 * STUB + the RECORDED AT CLOSE file list, straight from the close record —
 * nothing re-derived). Deterministic retrieval id over the close identity
 * + failure reason (stable across retries of observation; the content is
 * the line's job). */
export function weakRetrievalIdOf(unitId: number, stub: string, reason: string): string {
	const h = createHash("sha256");
	h.update("sam-weak-settlement\0");
	h.update(String(unitId));
	h.update("\0");
	h.update(stub ?? "");
	h.update("\0");
	h.update(reason ?? "");
	return h.digest("hex").slice(0, 12);
}

export function weakSettlementRecord(
	unitId: number,
	stub: string,
	files: readonly string[],
	reason: string,
	timestamp?: number,
	prechecks?: string, // 2026-11-18 (Phase D): the rendered positives block (absent = omitted)
): SamSettlementRecord {
	const sections: Record<string, string> = {
		STUB: stub,
		FILES: (files ?? []).join(", "),
		REASON: reason,
	};
	if (prechecks !== undefined && prechecks.trim() !== "") {
		sections[PRECHECKS_SECTION] = prechecks.trim();
	}
	const id = weakRetrievalIdOf(unitId, stub, reason);
	return {
		v: 1,
		kind: "settlement",
		unitId,
		retrievalId: id,
		verdict: "UNVERIFIED-AUDIT-FAILED",
		sections,
		line: settlementLine(id, "UNVERIFIED-AUDIT-FAILED", sections),
		auditFile: "", // no auditor reply exists — the close record is the evidence
		replyId: null,
		parsedClean: false,
		ts: timestamp ?? Date.now(),
	};
}

/**
 * 2026-11-27 (pre-checks-only close, auditDepth=none): the DETERMINISTIC
 * settlement — no model audit ran, so there is no auditor reply; the stub +
 * the pre-check block (rendered positives, if any) are committed as
 * PRE-CHECKED (rung 0 — superseded by ANY model settlement; the claims
 * stand "verify before acting" exactly as NOT-YET-VERIFIED's do). Deterministic
 * retrieval id over the close identity + stub (stable across re-closes of the
 * same unit — idempotence).
 */
export function precheckedRetrievalIdOf(unitId: number, stub: string): string {
	const h = createHash("sha256");
	h.update("sam-prechecked\0");
	h.update(String(unitId));
	h.update("\0");
	h.update(stub ?? "");
	return h.digest("hex").slice(0, 12);
}

export function precheckedSettlementRecord(
	unitId: number,
	stub: string,
	prechecks?: string, // 2026-11-18 (Phase D) parity: the rendered positives block (absent = omitted)
	timestamp?: number,
): SamSettlementRecord {
	const sections: Record<string, string> = { STUB: stub };
	if (prechecks !== undefined && prechecks.trim() !== "") {
		sections[PRECHECKS_SECTION] = prechecks.trim();
	}
	const id = precheckedRetrievalIdOf(unitId, stub);
	return {
		v: 1,
		kind: "settlement",
		unitId,
		retrievalId: id,
		verdict: "PRE-CHECKED",
		sections,
		line: settlementLine(id, "PRE-CHECKED", sections),
		auditFile: "", // no auditor reply exists — the close record is the evidence
		replyId: null,
		parsedClean: true, // a deterministic settlement — no model reply to parse
		ts: timestamp ?? Date.now(),
	};
}

/**
 * v0.0.25 (2026-10-25, fork mode, F6): the WEAK PLACEHOLDER settlement
 * committed together with the fork-mode close record (BEFORE the audit
 * runs): verdict NOT-YET-VERIFIED (the summary is UNVERIFIED — the audit
 * has not run), auditPending marks it as the placeholder (any later
 * settlement supersedes it — the commit guards key off the flag). The
 * stub rides the record (D11-batch parity, content survival). auditFile =
 * the summary child's FORK FILE (the stub's own durable home — retrieve it
 * from there, not from a non-existent audit exchange). retrievalId = the
 * weak-retrieval form over the close identity + the pending marker (stable
 * across re-summary retries of the same unit).
 */
export function pendingSummarySettlementRecord(
	unitId: number,
	stub: string,
	auditFile: string,
	prechecks?: string, // 2026-11-18 (Phase D): the rendered positives block (absent = omitted)
	timestamp?: number,
): SamSettlementRecord {
	const sections: Record<string, string> = {
		STUB: stub,
		NOT_YET_VERIFIED_PLACEHOLDER: "the summary was written by the summary child (fork mode); the verification audit is pending",
	};
	if (prechecks !== undefined && prechecks.trim() !== "") {
		sections[PRECHECKS_SECTION] = prechecks.trim();
	}
	const id = weakRetrievalIdOf(unitId, stub, "summary-child-audit-pending");
	return {
		v: 1,
		kind: "settlement",
		unitId,
		retrievalId: id,
		verdict: "NOT-YET-VERIFIED",
		sections,
		line: settlementLine(id, "NOT-YET-VERIFIED", sections),
		auditFile,
		replyId: null,
		parsedClean: false,
		auditPending: true,
		ts: timestamp ?? Date.now(),
	};
}

/* ── compaction takeover (Q3: the digest rides the compaction) ── */

/**
 * True when the branch carries a settlement record — the D11-batch takeover
 * gate is STATE-LEVEL (goal on the branch OR settlement on the branch; D11(5),
 * Paul's ruling: the trigger is the branch state, not the summarized span —
 * this is what fixes the fold-2 corner while preserving the control arm:
 * a branch with NEITHER goal nor settlements goes through pi's own
 * summarization untouched, the arm-C shape unchanged).
 */
export function spanHasSettlement(entries: readonly RawEntry[]): boolean {
	for (const e of entries) {
		if (e.type !== "custom" || e.customType !== SAM_LEDGER_CUSTOM_TYPE) continue;
		const data = e.data as { kind?: unknown } | undefined;
		if (data?.kind === "settlement") return true;
	}
	return false;
}

/**
 * D11 batch (2026-10-02) — the re-formatted takeover summary: goal block
 * FIRST (D11, Paul: "the goal gets inserted before session content after
 * compaction"; latest version replaces earlier ones — the old goal block is
 * stripped from the carried previous summary via its pinned shape), then the
 * carried previous summary (pi convention), then one block per settlement
 * (unit-numbered, ALWAYS-LABELLED sections — the v1 flat comma-stream is
 * gone: the measured run-03 complaint "each settlement line = one unbroken
 * prose block; no lists/headers"), then the pointer (pinned).
 */

/** Pinned: the settlements-block header. */
export const SETTLEMENTS_HEADER = "SAM settlement record(s) for the compacted span(s), verbatim (original retrievable with sam_retrieve <id>):";

/** Pinned: the takeover pointer (tail of every takeover summary). */
export const TAKEOVER_POINTER =
	"(earlier context summarized by pi-self-aware-memory; the blocks above carry the stored goal and the audited facts — retrieve the originals with sam_retrieve <id>)";

/** Indented soft wrap (the section value under a 2-space label; no content change). */
function wrapIndented(value: string, indent = "  ", width = 96): string {
	const wrapped = softWrap(value, width - indent.length).split("\n");
	return wrapped.map((l, i) => (i === 0 || l === "" ? l : indent + l)).join("\n");
}

/**
 * Renders ONE settlement as its summary block. Labelled sections in
 * canonical order (the auditor's reply contract: omit empty sections),
 * verbatim content (soft-wrapped for display only). Weak (light)
 * settlements carry the STUB (D11 batch — content survival) + the delivery
 * note + the "verify before acting" mark; the D9 hatch carries STUB/FILES/
 * REASON. Wording = pins (house rule): reword = pin rewrite.
 */
/**
 * Bulletization (2026-10-05, Paul: "use headings for the different sections, and
 * lists for the facts / statements so each entry gets its own bullet point"), done in
 * CODE with zero additional LLM work — the sections are already extracted, only the
 * in-section items need a safe split. Rule (explicit markers ONLY — no heuristic
 * sentence-splitting, which would manufacture structure the record doesn't carry):
 *   1) newlines — one line = one item (future audits are instructed item-per-line);
 *   2) ≥ 2 "(n)" enumerations — split before each marker (a leading clause, if any,
 *      is its own item — the u5 CORRECTIONS shape: "(1) …; (2) …");
 *   3) " · " separators — the recorded proof-ledger shape ("A ✓ · B ✓ · C ✓");
 *   4) otherwise the item is the whole (wrapped) prose — ONE bullet, verbatim.
 * Pure/total (for the pins). */
export function bulletItems(value: string): string[] {
	const raw = value.trim();
	if (raw === "") return [];
	const out: string[] = [];
	for (const ln0 of raw.split(/\r?\n/)) {
		const ln = ln0.trim();
		if (ln === "") continue;
		const marks: number[] = [];
		const re = /\(\d+\)\s*/g;
		let m: RegExpExecArray | null;
		while ((m = re.exec(ln)) !== null) marks.push(m.index);
		if (marks.length >= 2) {
			if (marks[0] > 0) {
				const lead = ln.slice(0, marks[0]).trim();
				if (lead !== "") out.push(lead);
			}
			for (let i = 0; i < marks.length; i++) {
				const end = i + 1 < marks.length ? marks[i + 1] : ln.length;
				const item = ln.slice(marks[i], end).trim();
				if (item !== "") out.push(item);
			}
			continue;
		}
		if (/\s·\s/.test(ln)) {
			ln.split(/\s·\s/)
				.map((s) => s.trim())
				.filter((s) => s !== "")
				.forEach((s) => out.push(s));
			continue;
		}
		out.push(ln);
	}
	return out;
}

/** A section block: the **heading** + one bullet per item (wrapped at 96 cols,
 *  continuations aligned under the bullet text). */
function sectionBlock(name: string, value: string): string {
	const items = bulletItems(value);
	if (items.length === 0) return `**${name}**\n- (empty)`;
	return `**${name}**\n` + items.map((it) => `- ${wrapIndented(it, "   ", 96)}`).join("\n");
}

export function settlementBlock(r: SamSettlementRecord, superseded?: readonly number[]): string {
	const v = r.verdict;
	const head =
		v === "VERIFIED"
			? `## u${r.unitId} — VERIFIED · ${r.retrievalId}`
			: v === "CORRECTIONS"
				? `## u${r.unitId} — CORRECTIONS · ${r.retrievalId}`
				: v === "NOT-YET-VERIFIED"
					? r.auditPending === true
						? `## u${r.unitId} — NOT-YET-VERIFIED (summary child, audit pending) · ${r.retrievalId}`
						: `## u${r.unitId} — NOT-YET-VERIFIED (light) · ${r.retrievalId}`
					: v === "UNVERIFIED-AUDIT-FAILED"
						? `## u${r.unitId} — UNVERIFIED (audit-failed) · ${r.retrievalId}`
						: v === "PRE-CHECKED"
							? `## u${r.unitId} — PRE-CHECKED (pre-checks only) · ${r.retrievalId}`
							: `## u${r.unitId} — ${v} · ${r.retrievalId}`;
	const lines = [head];
	if (superseded !== undefined && superseded.length > 0) {
		lines.push(supersedesLine(r.unitId, superseded)); // v5 RETIRE: the carried content rides here
	}
	if (v === "NOT-YET-VERIFIED") {
		// D11 batch (2026-10-02): the STUB parity — the light weak line gains its
		// STUB exactly as the D9 hatch does (content survival). The stub rides
		// the record property (buildSettlementRecord) or sections (legacy).
		const stub = (r.stub ?? r.sections["STUB"]) ?? "";
		if (stub !== "") lines.push(sectionBlock("STUB", stub));
		// 2026-11-18 (Phase D): the deterministic pre-check positives ride the
		// settlement block regardless of the audit outcome (confirmed
		// suggestion 1) — after the stub, before the delivery note.
		if (r.sections[PRECHECKS_SECTION]) lines.push(sectionBlock(PRECHECKS_SECTION_HEADING, r.sections[PRECHECKS_SECTION]));
		const note = r.sections["NOT-YET-VERIFIED"] ?? "";
		lines.push(sectionBlock("DELIVERY", `${note === "" ? "(no delivery note)" : note} — unmarked claims: verify before acting`));
		return lines.join("\n\n");
	}
	if (v === "UNVERIFIED-AUDIT-FAILED") {
		if (r.sections["STUB"]) lines.push(sectionBlock("STUB", r.sections["STUB"]));
		if (r.sections["FILES"]) lines.push(sectionBlock("FILES", r.sections["FILES"]));
		if (r.sections["REASON"]) lines.push(sectionBlock("REASON", r.sections["REASON"]));
		if (r.sections[PRECHECKS_SECTION]) lines.push(sectionBlock(PRECHECKS_SECTION_HEADING, r.sections[PRECHECKS_SECTION]));
		lines.push("claims UNVERIFIED: verify before acting");
		return lines.join("\n\n");
	}
	if (v === "PRE-CHECKED") {
		// 2026-11-27 (pre-checks-only close): the stub leads (content survival),
		// the deterministic pre-check block follows (when it ran), and the
		// claims marker is the NOT-YET-VERIFIED one (Paul: "same as
		// not-yet-verified").
		const stub = (r.stub ?? r.sections["STUB"]) ?? "";
		if (stub !== "") lines.push(sectionBlock("STUB", stub));
		if (r.sections[PRECHECKS_SECTION]) lines.push(sectionBlock(PRECHECKS_SECTION_HEADING, r.sections[PRECHECKS_SECTION]));
		lines.push("claims: verify before acting");
		return lines.join("\n\n");
	}
	// 2026-11-19 (layout decision, Paul): for strong settlements the STUB LEADS
	// — reasoning order: the stub's claims, then the positively checked
	// pre-check facts, then the audit's own verdict (last entry wins for
	// reasoning, increasing in weight/importance). The layout is the same for
	// all strong verdicts.
	if (r.sections["STUB"]) lines.push(sectionBlock("STUB", r.sections["STUB"]));
	// 2026-11-18 (Phase D): the deterministic pre-check positives ride BEFORE
	// the audit's own sections ("summary = verdict + [stub] + deterministic
	// pre-checks + existing audit summary" — the settled Phase D order).
	if (r.sections[PRECHECKS_SECTION]) lines.push(sectionBlock(PRECHECKS_SECTION_HEADING, r.sections[PRECHECKS_SECTION]));
	const ordered: Array<[string, string]> = [];
	if (v === "CORRECTIONS" && r.sections["CORRECTIONS"]) ordered.push(["CORRECTIONS", r.sections["CORRECTIONS"]]);
	for (const name of BRANCH_AUDIT_SECTION_NAMES) {
		if (r.sections[name]) ordered.push([name, r.sections[name]]);
	}
	for (const [name, value] of ordered) lines.push(sectionBlock(name, value));
	return lines.join("\n\n");
}

/**
 * v5 RETIRE (2026-10-06, Paul): the LATEST settlement per unit in branch
 * order — the exact same semantics as the takeover's inline build
 * (latest-wins via the byUnit identity map; a D9 upgrade replaces the weak
 * one, so "last in branch order" is the unit's current state). Extracted
 * pure so BOTH the takeover and the retire offer's census measure the same
 * stack. Wording = pins (the takeover pins are the safety net).
 */
export function branchSettlementRecords(entries: readonly PlainEntry[]): SamSettlementRecord[] {
	const byUnit = new Map<number, Partial<SamSettlementRecord>>();
	for (const e of entries) {
		if (e.kind !== "custom" || e.customType !== SAM_LEDGER_CUSTOM_TYPE) continue;
		const data = e.data as Partial<SamSettlementRecord> | undefined;
		if (data === undefined || data.kind !== "settlement" || typeof data.line !== "string") continue;
		if (data.verdict === "AUTO-RETIRE") continue; // context-pressure safenet: the synthesized system settlement rides the AUTO-RETIRE block, never the stack (nor the retire offer's census)
		byUnit.set(data.unitId ?? 0, data); // later record wins
	}
	const records: SamSettlementRecord[] = [];
	for (const e of entries) {
		if (e.kind !== "custom" || e.customType !== SAM_LEDGER_CUSTOM_TYPE) continue;
		const data = e.data as Partial<SamSettlementRecord> | undefined;
		if (data === undefined || data.kind !== "settlement" || typeof data.line !== "string") continue;
		if (data.verdict === "AUTO-RETIRE") continue;
		if (byUnit.get(data.unitId ?? 0) !== data) continue; // superseded by a later record
		records.push(data as SamSettlementRecord);
	}
	return records;
}

/**
 * v5 RETIRE: the ONE-LINE render of a retired-superseded unit (Paul:
 * "closes the old unit with a link to the new, supersceding unit") — the
 * heading keeps the unit bookkeeping (verdict + retrieval id stay
 * auditable), the body rides the superseding unit. Wording = pins.
 */
export function retiredSupersededLine(r: SamSettlementRecord, supersededBy: number): string {
	const v = r.verdict;
	const head = `## u${r.unitId} — ${v} (superseded → u${supersededBy}) · ${r.retrievalId}`;
	return [
		head,
		`- content carried into u${supersededBy} (the superseding unit) · original: sam_retrieve ${r.retrievalId}`,
	].join("\n\n");
}

/** v5 RETIRE: the "supersedes" metadata line the superseding unit's block
 *  gains (Paul: "the new unit carries as meta data all ids of old units it
 *  retired") — DERIVED from the retire entries; the settlement records stay
 *  append-only, untouched. Wording = pins. */
export function supersedesLine(unitId: number, superseded: readonly number[]): string {
	void unitId;
	return `- supersedes: ${superseded.map((u) => `u${u}`).join(", ")} (retired — their content is carried in this unit; each original stays retrievable)`;
}

/**
 * v5 RETIRE fix (2026-10-06 — defect: retired entries still appeared FULLY in
 * the fold summary). The carried previous summary contains one settlement
 * stack layer per EARLIER fold (each = SETTLEMENTS_HEADER + `## uN — …`
 * blocks, joined "\n\n"). These layers are pure duplication: this render's
 * fresh stack (the caller's `records`) is the latest-per-unit stack over the
 * WHOLE ledger, redacted per retire state — every active unit's block is
 * re-emitted byte-identically (settlementBlock is deterministic over the
 * stored record — nothing re-derived), every dropped unit is gone, every
 * superseded unit is the one line. Stripping the old layers therefore makes
 * retired units GONE from the WHOLE summary (contract §3.4) and stops the
 * per-fold accumulation (measured: the 2026-10-04 big session's last fold —
 * 8 layers — 383,574 chars). Total/pure: text without the pinned header is
 * unchanged; a layer ends at the next ORPHANED heading, the pinned pointer
 * line, or EOF (settlement-section content never legitimately contains those
 * lines — the header sentence itself is pinned and unique).
 */
export function stripOldSettlementStacks(text: string): string {
	const lines = text.split("\n");
	const out: string[] = [];
	let i = 0;
	while (i < lines.length) {
		if (lines[i] === SETTLEMENTS_HEADER) {
			// drop the whole layer: header + its blocks, up to the next orphan
			// heading, the pinned pointer, or EOF (the separator blank that
			// followed the layer is consumed with it; the separator blank that
			// preceded the header stays — the surrounding sections keep exactly
			// one blank between them, as in the unstripped join)
			i++;
			while (i < lines.length && lines[i] !== TAKEOVER_POINTER && !lines[i].startsWith(ORPHAN_HEADING_PREFIX)) i++;
			continue;
		}
		out.push(lines[i]);
		i++;
	}
	return out.join("\n");
}

/**
 * 2026-10-15 fix (measured on session 01a13a33): the carried previous summary
 * accumulates one ORPHANED block per fold (13 blocks ≈ 30k chars at the last
 * fold, riding every later fold). Orphan records carry no unitId, so
 * retire_units cannot target them — the cap is the only bound. Keep only the
 * LAST `keep` carried orphan blocks (chronological order: oldest at top, the
 * newest just before the carried pointer); the dropped blocks' raw spans stay
 * banked (sam_retrieve). Applied to prev only — the CURRENT fold's own orphan
 * block (appended by takeoverSummary) is never capped, so a summary carries ≤
 * keep + 1 orphan blocks. Pure.
 */
export const ORPHAN_KEEP_DEFAULT = 2;

/** `SAM_ORPHAN_KEEP` override (same envInt discipline as the other dials:
 *  non-finite / negative ⇒ default). Pure. */
export function orphanKeepCount(env: Record<string, string | undefined>): number {
	// v0.0.20: the settings.json dial joins — env (if set) wins temporarily.
	const raw = samEffectiveRaw("SAM_ORPHAN_KEEP", env); // v0.0.21: in-session > env > settings > default
	if (raw === undefined || raw.trim() === "") return ORPHAN_KEEP_DEFAULT;
	const n = Number(raw);
	return Number.isFinite(n) && n >= 0 ? Math.floor(n) : ORPHAN_KEEP_DEFAULT;
}

/**
 * Strip the ORPHANED block(s) whose heading retrieval id is in `excludeIds`
 * (context-pressure safenet, 2026-10-16: a retired orphan unit is GONE from
 * the carried summary — the raw span stays banked). Runs BEFORE the cap, so
 * excluded blocks do not count against it. No excluded ids ⇒ unchanged
 * (byte-identical). A block ends at the next orphan heading, the pinned
 * pointer, or EOF (same boundaries as the cap pass). Pure/total.
 */
function stripOrphanBlocksByIds(text: string, excludeIds: ReadonlySet<string>): string {
	const lines = text.split("\n");
	const out: string[] = [];
	let i = 0;
	while (i < lines.length) {
		if (lines[i].startsWith(ORPHAN_HEADING_PREFIX)) {
			const id = lines[i].slice(ORPHAN_HEADING_PREFIX.length).trim();
			if (excludeIds.has(id)) {
				i++;
				while (i < lines.length && !lines[i].startsWith(ORPHAN_HEADING_PREFIX) && lines[i] !== TAKEOVER_POINTER) i++;
				if (i < lines.length && lines[i] === "") i++; // the separator blank after the block
				continue;
			}
		}
		out.push(lines[i]);
		i++;
	}
	return out.join("\n");
}

export function stripOldOrphanBlocks(text: string, keep: number, excludeIds?: ReadonlySet<string>): string {
	let lines = (excludeIds !== undefined && excludeIds.size > 0 ? stripOrphanBlocksByIds(text, excludeIds) : text).split("\n");
	const heads: number[] = [];
	for (let i = 0; i < lines.length; i++) if (lines[i].startsWith(ORPHAN_HEADING_PREFIX)) heads.push(i);
	const k = Math.max(keep, 0);
	if (heads.length > k) {
		// drop from the first orphan heading up to the first heading that stays:
		// lines[0..heads[0]) keeps its trailing blank separator and the kept
		// blocks keep their own — exactly one blank between sections, as in the
		// unstripped join.
		const cut = k > 0 ? heads[heads.length - k] : lines.length;
		lines = k > 0 ? [...lines.slice(0, heads[0]), ...lines.slice(cut)] : lines.slice(0, heads[0]);
		if (k === 0) {
			// the trailing blank(s) of the kept prefix were separators INTO the
			// dropped blocks — with nothing left after them, they are dangling
			while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
		}
	}
	// the carried pointer lines are stale (each old summary's tail marker — the
	// fresh render re-appends the pointer, and it pins a retrieval map that
	// the carried text no longer renders). Drop them; the surrounding blank
	// separator of a dropped line is consumed with it (one blank remains).
	const kept: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		if (lines[i] === TAKEOVER_POINTER) {
			if (kept.length > 0 && kept[kept.length - 1].trim() === "") kept.pop(); // consume the preceding blank
			continue;
		}
		kept.push(lines[i]);
	}
	return kept.join("\n");
}

/**
 * The takeover summary, D11-batch shape (deterministic, zero model calls):
 *   [goal block — latest version, replaces earlier ones] →
 *   [carried previous summary (pi convention; its old goal block stripped)] →
 *   [settlement blocks — latest-per-unit, verbatim] →
 *   [the pointer].
 * A goal-only branch renders goal + pointer; a settlements-only branch keeps
 * the v1 relative order (previous summary first, records after). Wording = pins.
 */
/* ── 2026-10-02 orphan hatch (GO 2026-10-02, Paul: "no llm call, bare
   skeleton of calls plus last model text marked as 'orphaned'" — the
   model may ignore, re-derive or check what's done) ────────────────────────
   At a takeover, the span that is (a) in the folded region, (b) NOT part of
   a settled unit, (c) NOT the goal capture — and (d) not in the kept raw
   tail (pi's cut, which pi owns) — is "orphaned": it leaves the live
   context with no settlement line and no stub. It is conserved WITHOUT any
   model call: a deterministic extraction (call skeleton + last model text +
   touched files) rides the takeover summary as a clearly-labelled
   ORPHANED section (weak material after the settlements; the goal keeps the
   head), a ledger record carries it for later folds (upgradable: a later
   proper close + audit supersedes it via latest-wins), and the raw span
   stays banked — the orphan's retrieval id points at the fold tombstone,
   readable in anchored windows below.
*/

export interface OrphanCall {
	name: string;
	/** first argument, head-truncated (deterministic) — e.g. the path or command */
	arg: string;
}

export interface OrphanZone {
	spanFirstId: string;
	spanLastId: string;
	entryIds: string[];
	calls: OrphanCall[];
	/** call count dropped by the cap (0 = none) */
	callsTrunc: number;
	/** paths touched by read/write/edit call arguments (sorted, deduped) */
	files: string[];
	/** the zone's LAST assistant text, verbatim (head+tail capped when long) */
	lastText?: string;
}

export const ORPHAN_CALLS_CAP = 40;
/** CALLS argument cap (v0.0.17, Paul 2026-10-20 — the 2026-10-20 session
 *  measured the old head-60 cut eating exactly the decisive half of
 *  workspace-relative bash commands, e.g. `cd <long path> && SA…`): keep
 *  short args whole; longer ones keep head + tail, because for a command the
 *  decisive parts are the prefix (cd / env) and the executed command — not
 *  the middle. */
export const ORPHAN_ARG_FULL_MAX = 120;
export const ORPHAN_ARG_HEAD = 40;
export const ORPHAN_ARG_TAIL = 80;
export const ORPHAN_TEXT_CAP = 900;
const ORPHAN_TEXT_KEEP = 320;

/** head-truncate (deterministic; mid-word cuts are fine for a skeleton) */
function headCap(s: string, n: number): string {
	return s.length > n ? s.slice(0, n) + "…" : s;
}

/** CALLS argument cap (deterministic): whole if ≤ ORPHAN_ARG_FULL_MAX, else
 *  head ORPHAN_ARG_HEAD + " […] " + tail ORPHAN_ARG_TAIL (same seam style as
 *  the lastText cap). */
function argCap(s: string): string {
	if (s.length <= ORPHAN_ARG_FULL_MAX) return s;
	return s.slice(0, ORPHAN_ARG_HEAD).trimEnd() + " […] " + s.slice(-ORPHAN_ARG_TAIL).trimStart();
}

/** first-argument extraction per tool (total over unknown args) */
function orphanArgOf(name: string, args: unknown): string {
	if (args === null || typeof args !== "object") return "";
	const a = args as Record<string, unknown>;
	const isPathTool = name === "read" || name === "write" || name === "edit" || name === "patch" || name === "move_file" || name === "delete_file";
	const isRunTool = name === "bash" || name === "shell" || name === "exec";
	const v = isPathTool
		? (typeof a.path === "string" ? a.path : undefined)
		: isRunTool
			? (typeof a.command === "string" ? a.command : undefined)
		: typeof a.path === "string" ? a.path : undefined;
	return v === undefined || v === null ? "" : argCap(v);
}

/** touched-file path (read/write/edit only — bash commands are not parsed;
 *  a bare skeleton, per the contract) */
function orphanPathOf(name: string, args: unknown): string | undefined {
	if ((name === "read" || name === "write" || name === "edit") && args !== null && typeof args === "object") {
		const p = (args as Record<string, unknown>).path;
		if (typeof p === "string" && p !== "") return p;
	}
	return undefined;
}

/**
 * The orphan zone: branch MESSAGES (model/user work — custom ledger records and
 * compaction headers are excluded: they ride elsewhere) minus the excluded ids
 * (settled spans + goal capture). Deterministic; total (no throws); `null` when
 * the zone is empty (nothing to conserve ⇒ the summary is unchanged).
 */
export function computeOrphanZone(entries: readonly RawEntry[], excludeIds: ReadonlySet<string>): OrphanZone | null {
	const zone = entries.filter((e) => e.type === "message" && typeof e.id === "string" && e.id !== "" && !excludeIds.has(e.id));
	if (zone.length === 0) return null;
	const calls: OrphanCall[] = [];
	const files = new Set<string>();
	let lastText: string | undefined;
	for (const e of zone) {
		if (e.message === undefined) continue;
		const isAssistant = (e.message as { role?: unknown }).role === "assistant";
		const content = (e.message as { content?: unknown }).content;
		if (typeof content === "string") {
			if (content.trim() !== "") lastText = content.trim();
			continue;
		}
		if (!Array.isArray(content)) continue;
		for (const block of content as Array<{ type?: string; name?: string; arguments?: unknown; text?: string }>) {
			if (block.type === "toolCall" && typeof block.name === "string" && isAssistant) {
				calls.push({ name: block.name, arg: orphanArgOf(block.name, block.arguments) });
				const p = orphanPathOf(block.name, block.arguments);
				if (p !== undefined) files.add(p);
			} else if (block.type === "text" && isAssistant && typeof block.text === "string" && block.text.trim() !== "") {
				// sam-06 (2026-10-04 run, measured): the label is "the last MODEL text" — a
				// toolResult/system line (extension output; sam-06 orphan c8c2ff4c8d4a had
				// captured the close_unit one-liner as LAST MODEL TEXT) is never the model's
				// words. Assistant-gated, symmetric to the toolCall captures above.
				lastText = block.text.trim();
			}
		}
	}
	const callsTrunc = calls.length > ORPHAN_CALLS_CAP ? calls.length - ORPHAN_CALLS_CAP : 0;
	let text = lastText;
	if (text !== undefined && text.length > ORPHAN_TEXT_CAP) {
		text = text.slice(0, ORPHAN_TEXT_KEEP).trimEnd() + " […] " + text.slice(-ORPHAN_TEXT_KEEP).trimStart();
	}
	return {
		spanFirstId: zone[0].id,
		spanLastId: zone[zone.length - 1].id,
		entryIds: zone.map((e) => e.id),
		calls: calls.slice(0, ORPHAN_CALLS_CAP),
		callsTrunc,
		files: [...files].sort(),
		lastText: text,
	};
}

/**
 * v0.0.36 (Paul 2026-11-15, option 2 — "orphaned units should only cover the context that
 * was actually lost, never the retention tail itself"): the ids of the KEPT raw tail of a
 * fold — from `firstKeptEntryId` (pi's cut) through the end of the branch, in branch order.
 * Those entries never leave the live context, so they must be excluded from the orphan zone:
 * a fold whose open span fits entirely in the kept tail (a SAFE fold) produces NO orphan
 * record at all, and a straddling fold orphans only the lost part (last close → cut).
 * The retained part is handled by the next close (whose span starts at the last close
 * boundary, as before). Empty set when the cut id is not on the branch (or empty) — the
 * caller then degrades to the pre-v0.0.36 behaviour (orphan the whole zone; never a data
 * loss, worst case the old over-inclusive record). Pure, total.
 */
export function keptTailIds(branchRaw: readonly RawEntry[], firstKeptEntryId: string | undefined): Set<string> {
	const out = new Set<string>();
	if (typeof firstKeptEntryId !== "string" || firstKeptEntryId === "") return out;
	let atCut = false;
	for (const e of branchRaw) {
		if (atCut || e.id === firstKeptEntryId) {
			atCut = true;
			if (typeof e.id === "string" && e.id !== "") out.add(e.id);
		}
	}
	return out;
}

/**
 * v0.0.39 (2026-11-16): the span-boundary GAP entries — messages that by
 * design belong to NO close span, so no resolve record ever covers them:
 * (a) each sam close record's OWN toolResult — it sits between close N's
 *     span (which ends AT the close record) and close N+1's span (which
 *     starts AFTER that toolResult — resolveCloseUnitSpan, F4 boundary);
 * (b) the session preamble — every entry before the first real
 *     (non-injected) user message; unit 1's span starts AT that user
 *     message, so the system entry (and any injected pre-user entries)
 *     are never span-covered.
 * These are bookkeeping (the system entry + the "Unit N closed — audit …"
 * one-liners), never work content. Without excluding them from the orphan
 * zone, every fold re-banks them: a fully SAFE fold then still mints an
 * artifact orphan whose zone is exactly these gap entries (measured
 * 2026-11-16: zones u162/u165 = 1 system entry + 96–97 close toolResults,
 * calls 0, no lastText — an empty-looking ORPHANED section). The fold's
 * tombstone banks the whole branch regardless, so nothing is lost.
 */
export function orphanZoneGapIds(branchRaw: readonly RawEntry[]): Set<string> {
	const out = new Set<string>();
	// (a) every close record's own toolResult (the F4 boundary message)
	for (let i = 0; i < branchRaw.length; i++) {
		const e = branchRaw[i];
		if (e.type !== "custom" || e.customType !== SAM_LEDGER_CUSTOM_TYPE) continue;
		const d = e.data as { kind?: unknown; toolCallId?: unknown } | undefined;
		if (d?.kind !== "close" || typeof d.toolCallId !== "string") continue;
		for (let j = i + 1; j < branchRaw.length; j++) {
			const m = branchRaw[j];
			const mm = m.message as { role?: unknown; toolCallId?: unknown } | undefined;
			if (m.type === "message" && mm?.role === "toolResult" && mm.toolCallId === d.toolCallId) {
				out.add(m.id);
				break;
			}
		}
	}
	// (b) the session preamble: everything before the first real user message
	for (const e of branchRaw) {
		if (e.type === "message" && e.message?.role === "user" && !isSamInjected(messageText(e.message.content as PlainContent))) break;
		out.add(e.id);
	}
	return out;
}

/** deterministic 12-hex retrieval id (same family as weakRetrievalIdOf) */
export function orphanRetrievalIdOf(foldId: string, lastText: string, entryCount: number): string {
	return createHash("sha256").update(`SAM-ORPHAN:${foldId}:${entryCount}:${lastText}`).digest("hex").slice(0, 12);
}

export interface SamOrphanRecord {
	v: 1;
	kind: "orphan";
	retrievalId: string;
	/** the fold's first-kept entry id — `sam-tombstones/tombstone-<foldId>.jsonl` holds the raw span */
	foldId: string;
	spanFirstId: string;
	spanLastId: string;
	entryIds: string[];
	calls: OrphanCall[];
	callsTrunc: number;
	files: string[];
	lastText?: string;
	line: string;
	ts: number;
	/**
	 * 2026-10-16 (context-pressure safenet, Paul Q3): the unit id minted at
	 * fold time — the orphan is a unit (retirable via retire_units, reviewable
	 * via sam_retrieve 'unit N', auto-retireable as an autoRetire candidate's
	 * neighbour). Optional: pre-unitId orphans (all existing records) stay
	 * valid and unretirable.
	 */
	unitId?: number;
}

export function orphanRecord(zone: OrphanZone, foldId: string, ts: number): SamOrphanRecord {
	const retrievalId = orphanRetrievalIdOf(foldId, zone.lastText ?? "", zone.entryIds.length);
	const tail = zone.lastText === undefined ? "(no model text — call skeleton only)" : headCap(zone.lastText.replace(/\s+/g, " ").trim(), 80);
	return {
		v: 1, kind: "orphan", retrievalId, foldId,
		spanFirstId: zone.spanFirstId, spanLastId: zone.spanLastId, entryIds: [...zone.entryIds],
		calls: zone.calls.map((c) => ({ name: c.name, arg: c.arg })), callsTrunc: zone.callsTrunc, files: [...zone.files],
		lastText: zone.lastText,
		line: `ORPHANED ${retrievalId} UNVERIFIED (unclosed-at-fold — system-extracted, NOT audited, not settled): ${tail} — raw span banked (sam_retrieve ${retrievalId})`,
		ts,
	};
}

/** The ORPHANED section heading prefix (orphanBlock renders it). */
export const ORPHAN_HEADING_PREFIX = "## ORPHANED AT FOLD · ";

/** One ORPHANED section (rendered after the settlements, before the pointer).
 *  2026-10-16 (context-pressure safenet): an orphan with a unitId renders it
 *  in the heading — the id the model uses for retire_units / sam_retrieve
 *  'unit N' (pre-unitId orphans keep the old heading byte-identically). */
export function orphanBlock(rec: SamOrphanRecord): string {
	const idPart = rec.unitId !== undefined ? `u${rec.unitId} · ${rec.retrievalId}` : rec.retrievalId;
	const l: string[] = [
		`${ORPHAN_HEADING_PREFIX}${idPart}`,
		"unclosed at fold time: NOT audited, NOT-YET-SETTLED (system-extracted skeleton; treat every claim as UNVERIFIED — it may have been corrected later; ignore, re-derive, or check what's done; raw span banked — sam_retrieve " + rec.retrievalId + "):",
	];
	if (rec.calls.length > 0) {
		// one bullet per call (the 2026-10-05 markup ruling): newline-joined items
		// are the explicit bullet markers of `bulletItems`.
		const items = rec.calls.map((c) => (c.arg === "" ? c.name : `${c.name}(${c.arg})`));
		if (rec.callsTrunc > 0) items.push(`…+${rec.callsTrunc} more`);
		l.push(sectionBlock("CALLS", items.join("\n")));
	}
	if (rec.files.length > 0) l.push(sectionBlock("FILES", rec.files.join("\n")));
	if (rec.lastText !== undefined && rec.lastText !== "") {
		l.push(`**LAST MODEL TEXT**\n${wrapIndented(rec.lastText)}`);
	}
	return l.join("\n\n");
}

/**
 * Exact-anchor window over a banked text (the "inspect part of your history
 * without loading it fully" ask, 2026-10-02): FIRST exact (case-sensitive)
 * occurrence of `anchor` in the line array, ±`context` lines, capped. Total:
 * a miss is a value, not a throw. No fuzzy, no ranking — deterministic.
 */
export interface AnchorWindow {
	found: boolean;
	/** total exact occurrences in the banked text */
	total: number;
	head: string[];
	hit: string;
	tail: string[];
	/** 1-based line number of the hit (0 when not found) */
	hitLine: number;
}
const ANCHOR_CONTEXT = 3;
const ANCHOR_WINDOW_CAP = 40;

export function anchorWindow(lines: readonly string[], anchor: string, context: number = ANCHOR_CONTEXT): AnchorWindow {
	const a = anchor.trim();
	if (a === "" || lines.length === 0) return { found: false, total: 0, head: [], hit: "", tail: [], hitLine: 0 };
	let total = 0;
	let idx = -1;
	for (let i = 0; i < lines.length; i++) {
		if (!lines[i].includes(a)) continue;
		total++;
		if (idx === -1) idx = i;
	}
	if (idx === -1) return { found: false, total: 0, head: [], hit: "", tail: [], hitLine: 0 };
	const from = Math.max(0, idx - context);
	const to = Math.min(lines.length, idx + context + 1);
	let head = lines.slice(from, idx);
	let tail = lines.slice(idx + 1, to);
	if (head.length + 1 + tail.length > ANCHOR_WINDOW_CAP) {
		const per = Math.floor((ANCHOR_WINDOW_CAP - 1) / 2);
		if (head.length > per) head = head.slice(head.length - per);
		if (tail.length > per) tail = tail.slice(0, per);
	}
	return { found: true, total, head, hit: lines[idx], tail, hitLine: idx + 1 };
}

/** Render an anchor window as retrieval output text (total: miss message). */
export function renderAnchorWindow(w: AnchorWindow, source: string, anchor: string): string {
	if (!w.found) {
		return `ANCHOR NOT FOUND (exact, case-sensitive) in ${source}: '${anchor}'. Re-anchor with a shorter exact phrase, or fetch the full content (omit the anchor).`;
	}
	const parts: string[] = [];
	parts.push(w.head.length > 0 ? `… ${w.head.length} earlier line(s):` : "(hit is the first line)");
	parts.push(...w.head, `[hit L${w.hitLine}] ${w.hit}`, ...w.tail);
	if (w.tail.length === 0) parts.push("(end of content)");
	parts.push(`\n(anchor: first exact match at line ${w.hitLine}; ${w.total} occurrence(s) in ${source})`);
	return parts.join("\n");
}

/**
 * Strip the AUTO-RETIRE block(s) from the carried previous summary (keep 0
 * — context-pressure safenet, 2026-10-16: the fresh render always re-emits
 * the newest auto-retire entry, which ABSORBED its predecessor (the matryoshka
 * `absorbed` line carries the id) — every carried block is pure duplication).
 * A block ends at the next "## " heading, the pinned pointer, or EOF.
 * Pure/total; text without an AUTO-RETIRE block is unchanged.
 */
export function stripOldAutoRetireBlocks(text: string): string {
	const lines = text.split("\n");
	const out: string[] = [];
	let i = 0;
	while (i < lines.length) {
		if (lines[i].startsWith(AUTO_RETIRE_HEADING_PREFIX)) {
			i++;
			while (i < lines.length && !lines[i].startsWith("## ") && lines[i] !== TAKEOVER_POINTER) i++;
			if (i < lines.length && lines[i] === "") i++; // the separator blank after the block
			continue;
		}
		out.push(lines[i]);
		i++;
	}
	return out.join("\n");
}

export function takeoverSummary(
	previousSummary: string | undefined,
	goal: SamGoalRecord | null | undefined,
	records: readonly SamSettlementRecord[],
	orphan?: SamOrphanRecord | null,
	retirements?: readonly RetireLedgerEntry[], // v5 RETIRE (2026-10-06, Paul): default undefined ⇒ byte-identical to the pre-retire shape (all existing pins)
	orphanKeep?: number, // 2026-10-15: carried-orphan cap (default ORPHAN_KEEP_DEFAULT)
	orphanRetiredIds?: ReadonlySet<string>, // context-pressure safenet (2026-10-16): retrieval ids of orphan units already retired (their carried blocks are dropped, before the cap)
): string {
	const keep = orphanKeep === undefined ? ORPHAN_KEEP_DEFAULT : orphanKeep;
	let prev =
		previousSummary === undefined || previousSummary.trim() === ""
			? undefined
			: stripGoalBlock(previousSummary.trim());
	// v5 RETIRE fix (2026-10-06) + 2026-10-15 fix: the carried previous summary's
	// OLD stack layers are duplicates of the fresh all-unit stack rendered
	// below (v5 doc: "pure duplication") — strip them ALWAYS, not only when
	// retirements exist: session 01a13a33 folded 10 times with zero retirements
	// ⇒ the layers accumulated O(N²) (summary 4,461 → 191,152 chars). The
	// carried ORPHANED blocks then get the keep+1 cap (2026-10-15 fix), minus
	// the retired orphan units' blocks (2026-10-16 — orphans ARE retireable
	// now, via their minted unitId).
	if (prev !== undefined) {
		prev = stripOldSettlementStacks(prev);
		prev = stripOldOrphanBlocks(prev, keep, orphanRetiredIds);
		prev = stripOldAutoRetireBlocks(prev);
	}
	const middle: string[] = [];
	if (goal !== null && goal !== undefined) middle.push(goalBlock(goal));
	if (prev !== undefined) middle.push(prev);
	if (records.length > 0) {
		middle.push(SETTLEMENTS_HEADER);
		if (retirements === undefined || retirements.length === 0) {
			// the pre-retire path — UNCHANGED (byte-identical)
			for (const r of records) middle.push(settlementBlock(r));
		} else {
			// v5 RETIRE render (soft): dropped → GONE from the summary;
			// superseded → one line + forward link; full → the block, and a
			// superseding unit gains its "supersedes" metadata line.
			const states = retiredStates(retirements);
			const supers = supersedesMap(retirements);
			for (const r of records) {
				const st = states.get(r.unitId);
				if (st?.shape === "dropped") continue; // complete retirement
				if (st?.shape === "superseded" && st.supersededBy !== undefined) {
					middle.push(retiredSupersededLine(r, st.supersededBy));
					continue;
				}
				const sup = supers.get(r.unitId);
				middle.push(settlementBlock(r, sup !== undefined ? sup : undefined));
			}
		}
	}
	// context-pressure safenet (2026-10-16): the ACTIVE auto-retire block —
	// the newest autoRetire entry (it absorbed its predecessor; the matryoshka
	// line keeps the chain retrievable). Rendered after the settlement stack,
	// before ORPHANED (its retired units are GONE from the stack above — this
	// block is their only trace in the summary).
	let autoRetire: AutoRetireAction | undefined;
	if (retirements !== undefined) {
		for (let i = retirements.length - 1; i >= 0; i--) {
			const e = retirements[i];
			if (isAutoRetireAction(e)) {
				autoRetire = e;
				break;
			}
		}
	}
	if (autoRetire !== undefined) middle.push(autoRetireBlock(autoRetire));
	if (orphan !== undefined && orphan !== null) middle.push(orphanBlock(orphan));
	const all = middle.length > 0 ? [...middle, TAKEOVER_POINTER] : [TAKEOVER_POINTER];
	return all.join("\n\n");
}

/**
 * The `details` slot content for the takeover compaction entry (verified
 * first-class: pi itself stores readFiles/modifiedFiles there — 2026-09-30,
 * banked B20 session file). Carries the retrieval map so a later
 * `sam_retrieve` works from the compaction entry alone.
 * D11 (2026-10-02): + the stored goal that rode this fold (auditability —
 * F1: the compaction entry stands alone as provenance).
 */
export interface TakeoverGoalMeta {
	text: string;
	basis: "adjust-goal" | "takeover-fallback";
	ts: number;
}

export interface TakeoverOrphanMeta {
	retrievalId: string;
	foldId: string;
	spanFirstId: string;
	spanLastId: string;
}

export function takeoverDetails(
	settlements: readonly Pick<SamSettlementRecord, "unitId" | "retrievalId" | "auditFile" | "replyId">[],
	goal?: TakeoverGoalMeta,
	orphan?: TakeoverOrphanMeta,
): { sam: { v: 1; kind: "branchAuditSettlements"; settlements: Array<Pick<SamSettlementRecord, "unitId" | "retrievalId" | "auditFile" | "replyId">>; goal?: TakeoverGoalMeta; orphan?: TakeoverOrphanMeta } } {
	return { sam: { v: 1, kind: "branchAuditSettlements", settlements: [...settlements], ...(goal !== undefined ? { goal } : {}), ...(orphan !== undefined ? { orphan } : {}) } };
}

/** Tombstone safety net: the raw summarized span as bankable JSONL (string). */
export function tombstoneJsonl(entries: readonly RawEntry[]): string {
	return entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
}

