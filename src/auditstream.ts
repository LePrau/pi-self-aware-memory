/**
 * json-stream--audit branch: the audit child's LIVE event stream.
 *
 * The audit child runs with `--mode json` (pi's JSONL event stream on
 * stdout — docs/json.md at the pinned pi): each assistant response ends
 * in a `message_end` whose `message` is AUTHORITATIVE (provider usage
 * included), thinking blocks end in `thinking_end` (nested in
 * `message_update`'s `assistantMessageEvent`; the top-level shape is
 * tolerated for version drift), and each tool call ends in `toolcall_end`.
 *
 * This module folds that stream into the two things the parent wants
 * LIVE (no fork-file polling): (1) the FIRST assistant response's usage
 * — the cold/warm KV state of the audit's first request (the 2026-12-18
 * investigation measured cr=0 full prefills on Qube; this is the direct
 * signal), and (2) the first generated reasoning block (capped).
 *
 * Total and side-effect free: a non-JSON line is counted, never thrown;
 * an all-zero (or absent) usage is "no report" — `unknown`, never
 * `cold` (json.md: usage can stay zero until completion for some
 * providers — a zero report must not be read as a cache miss).
 */

/** The first assistant response's provider usage, plus the message-level
 *  extras that ride the message (not the usage). Duck-typed: pi's Usage
 *  fields plus `durationMs`/`model`/`provider` from the message. */
export interface AuditKvStamp {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	reasoning?: number;
	totalTokens?: number;
	durationMs?: number;
	model?: string;
	provider?: string;
}

export type KvState = "cold" | "warm" | "unknown";

/** The KV state of the child's FIRST request from its usage. All-zero or
 *  absent usage = the provider reported nothing ⇒ `unknown` (NOT a miss). */
export function kvStateOf(u: AuditKvStamp | undefined): KvState {
	if (u === undefined) return "unknown";
	const hasAny =
		(u.input !== undefined && u.input > 0) ||
		(u.output !== undefined && u.output > 0) ||
		(u.cacheRead !== undefined && u.cacheRead > 0) ||
		(u.cacheWrite !== undefined && u.cacheWrite > 0) ||
		(u.totalTokens !== undefined && u.totalTokens > 0);
	if (!hasAny) return "unknown";
	return (u.cacheRead ?? 0) === 0 ? "cold" : "warm";
}

/** The model-facing stamp for the close result line (cold only — warm and
 *  unknown ride the ledger, not the line). One line, short. */
export function kvColdText(kv: AuditKvStamp): string {
	return `COLD (cacheRead=0, input=${kv.input ?? "?"}) — full prefill`;
}

/** The 4 KB cap on the banked first-reasoning text (house cap family —
 *  the AUDIT_DIAGNOSTIC_CAP_CHARS convention). */
export const AUDIT_KV_THINKING_CAP_CHARS = 4096;

/** The child's current visible phase — the live ticker's input. `tool` is
 *  the last tool call's name (from `toolcall_start`/`toolcall_end`); the
 *  phase advances thinking → tool → text as the response unfolds. */
export interface AuditActivity {
	phase: "thinking" | "text" | "tool";
	toolName?: string;
	/** `toolcall_end` count at the moment of this activity */
	toolCalls: number;
}

export interface AuditStreamTelemetry {
	/** the first assistant `message_end`'s usage — the KV state */
	firstAssistantUsage?: AuditKvStamp;
	/** the first `thinking_end` content (capped at AUDIT_KV_THINKING_CAP_CHARS) */
	firstThinking?: string;
	/** `toolcall_end` count (the child's live tool activity) */
	toolCalls: number;
	/** `agent_end` count (low-level runs) */
	agentRuns: number;
	/** parsed event lines */
	eventsSeen: number;
	/** non-JSON / unparseable lines (a healthy json stream has none) */
	nonJsonLines: number;
	/** the child's last visible phase (live ticker — undefined until the
	 *  first block event) */
	activity?: AuditActivity;
}

export interface AuditStreamCallbacks {
	/** fires the moment the first assistant response's usage lands (live) */
	onFirstUsage?: (kv: AuditKvStamp) => void;
	/** fires on each `toolcall_end` (live progress) */
	onToolCall?: () => void;
	/** fires on each `agent_end` */
	onAgentEnd?: () => void;
	/** fires only when the visible phase (or the tool name / tool-call
	 *  count) changes — the live ticker's input (deltas do not refire) */
	onActivity?: (activity: AuditActivity) => void;
}

const num = (v: unknown): number | undefined =>
	typeof v === "number" && Number.isFinite(v) ? v : undefined;
const str = (v: unknown): string | undefined =>
	typeof v === "string" && v !== "" ? v : undefined;

/** Duck-extract the KV stamp from a (completed) assistant message. */
function stampOf(message: Record<string, unknown>): AuditKvStamp {
	const u = (message.usage ?? {}) as Record<string, unknown>;
	return {
		input: num(u.input),
		output: num(u.output),
		cacheRead: num(u.cacheRead),
		cacheWrite: num(u.cacheWrite),
		reasoning: num(u.reasoning),
		totalTokens: num(u.totalTokens),
		durationMs: num(message.durationMs),
		model: str(message.model),
		provider: str(message.provider),
	};
}

/** One line of the child's `--mode json` stream → the telemetry. TOTAL:
 *  never throws; unknown event types are counted and ignored. */
export function createAuditStream(callbacks: AuditStreamCallbacks = {}): {
	handleLine: (line: string) => void;
	telemetry: AuditStreamTelemetry;
} {
	const telemetry: AuditStreamTelemetry = {
		toolCalls: 0,
		agentRuns: 0,
		eventsSeen: 0,
		nonJsonLines: 0,
	};
	/** Record the child's visible phase; fire `onActivity` only on a real
	 *  transition (phase, tool name, or tool-call count) — deltas and
	 *  repeated starts stay silent so the ticker does not spam. */
	const setActivity = (next: AuditActivity): void => {
		const prev = telemetry.activity;
		if (prev !== undefined && prev.phase === next.phase && prev.toolName === next.toolName && prev.toolCalls === next.toolCalls) return;
		telemetry.activity = next;
		try {
			callbacks.onActivity?.(next);
		} catch {
			/* fail-open */
		}
	};
	const handleLine = (raw: string): void => {
		const line = raw.trim();
		if (line === "") return;
		let ev: unknown;
		try {
			ev = JSON.parse(line);
		} catch {
			telemetry.nonJsonLines += 1;
			return;
		}
		if (typeof ev !== "object" || ev === null) {
			telemetry.nonJsonLines += 1;
			return;
		}
		const e = ev as Record<string, unknown>;
		telemetry.eventsSeen += 1;
		if (e.type === "message_end") {
			const m = e.message as Record<string, unknown> | undefined;
			if (m !== undefined && m.role === "assistant" && telemetry.firstAssistantUsage === undefined) {
				const kv = stampOf(m);
				telemetry.firstAssistantUsage = kv;
				try {
					callbacks.onFirstUsage?.(kv);
				} catch {
					/* fail-open: a callback error never breaks the stream */
				}
			}
			return;
		}
		if (e.type === "agent_end") {
			telemetry.agentRuns += 1;
			try {
				callbacks.onAgentEnd?.();
			} catch {
				/* fail-open */
			}
			return;
		}
		// thinking_end / toolcall_end ride nested in `message_update`
		// (assistantMessageEvent); the top-level shape is tolerated too.
		const nested: Record<string, unknown> | undefined =
			e.type === "message_update"
				? (e.assistantMessageEvent as Record<string, unknown> | undefined)
				: e.type === "thinking_end" || e.type === "toolcall_end"
					? e
					: undefined;
		if (nested === undefined) return;
		if (nested.type === "thinking_start") {
			setActivity({ phase: "thinking", toolCalls: telemetry.toolCalls });
			return;
		}
		if (nested.type === "thinking_end" && telemetry.firstThinking === undefined) {
			const content = typeof nested.content === "string" ? nested.content : "";
			telemetry.firstThinking = content.slice(0, AUDIT_KV_THINKING_CAP_CHARS);
			return;
		}
		if (nested.type === "text_start") {
			setActivity({ phase: "text", toolCalls: telemetry.toolCalls });
			return;
		}
		if (nested.type === "toolcall_start") {
			setActivity({ phase: "tool", toolName: str(nested.toolName), toolCalls: telemetry.toolCalls });
			return;
		}
		if (nested.type === "toolcall_end") {
			telemetry.toolCalls += 1;
			const toolCall = (nested.toolCall ?? {}) as Record<string, unknown>;
			setActivity({ phase: "tool", toolName: str(toolCall.name), toolCalls: telemetry.toolCalls });
			try {
				callbacks.onToolCall?.();
			} catch {
				/* fail-open */
			}
		}
	};
	return { handleLine, telemetry };
}
