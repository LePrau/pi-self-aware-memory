/**
 * Stub pre-check — executor (implementation step 3).
 *
 * Takes the parsed stub facts (step 1, `precheck-parse.ts`) and the discovered
 * repos/files (step 2, `precheck-discovery.ts`) and runs the settled check
 * pipeline against an injected runner (in production: `ctx.executeTool("bash",
 * …)` — same validation/hooks/permissions as model-issued calls). Pure apart
 * from the injected runner + clock; no fs, no pi types.
 *
 * Settled design (dev repo, 2026-11-18):
 *  notes/2026-11-18-stub-precheck-repo-file-discovery.md  (the algorithm)
 *  notes/2026-11-18-stub-precheck-prompt-mockup.md        (the display spec)
 *  notes/2026-11-18-stub-precheck-summary-carry.md        (the positives)
 *
 * Display rules implemented verbatim (mockup, all rounds settled):
 *  - clock line carries BOTH formats (long `date -u` + `Y-M-D H:i:s`)
 *  - header `Git repos checked:` — reduced-noise rule: all commits found →
 *    only repos with hits; ANY commit not found → all valid repos listed
 *  - found commits: `- commit <h> exists in <repo>` + 4-space continuations
 *    (date + subject, one-line stat with totals `+A/−B`)
 *  - hash not found: `commit <h> not found in the named repos` (no per-hash
 *    repo enumeration — the header carries the context)
 *  - files: `file <claim> exists at <p> [and <p2>…]` (multiple matches: up
 *    to 3 listed + `(+N more)`, NO line extract) · v0.0.59: every miss —
 *    existence, line and range claims alike — folds into ONE line `N files
 *    could not cheaply be found (checked: …): a, b, c` (in stub order,
 *    first 3 names; v0.0.64: the rest as one sentence "M more files could
 *    not be cheaply found") · v0.0.64: relative claims are probed under
 *    every `cd <dir>` as well (plain directories included; the git file
 *    index stays repo-only)
 *  - v0.0.59 repos: ONE batched `rev-parse --show-toplevel` over all
 *    discovered candidates, deduped on the printed root; files the direct
 *    probe misses are looked up with ONE `git ls-files --cached --others
 *    --exclude-standard` per root (a bare name ⇒ any path with that basename;
 *    a path with directories ⇒ only a hit ending with that path)
 *  - file-line: `sed -n` ±5-line verbatim window in a code fence, capped at
 *    2000 bytes (oversize → the byte-count warning instead); ambiguous file →
 *    no window; file-range: size-only line `file <p>:<a>-<b> — contains N
 *    bytes`
 *  - one flat block, no group headers; v0.0.59: facts are filtered first
 *    (filterFacts — duplicates, owned `file X`, line refs read as test
 *    counts); claims that cannot be cheaply checked (versions, dates, exit
 *    codes, gates, sizes, test counts, session ids, approximate line refs)
 *    collapse into ONE `further candidates detected …` line carrying the
 *    values and a false-positive disclaimer; sam ids and unit refs are
 *    resolved from the SAM ledger, positive-only
 *  - NEVER rejects: every failure degrades to a no-result line (Paul: the
 *    expensive model reasoning then finds the rest, as before)
 *
 * Circuit-breaker signal (settled 2026-11-18, u299): `hardErrors` counts the
 * unexpected failures (runner-level `isError`, unclassifiable non-zero exits);
 * expected negatives (git unknown/bad revision, "not a git repository", ls /
 * sed no-such-file) are normal outcomes. The session-scoped disable flag is
 * the caller's (step 4); this module only reports.
 *
 * Run: node --test test/precheck-executor.test.ts
 */
import type { ParsedFact } from "./precheck-parse.ts";
import type { Discovery } from "./precheck-discovery.ts";

/* ── the injected runner contract ───────────────────────────────────────── */

export interface RunResult {
	/** Combined stdout+stderr of the command. */
	stdout: string;
	/** Tool-level failure (unknown tool, blocked, validation error, throw). */
	isError: boolean;
}

export type Runner = (command: string) => Promise<RunResult>;

/* ── results ────────────────────────────────────────────────────────────── */

export interface PrecheckPositives {
	/** Repos with at least one actual hit (commit or file) — summary label
	 *  "git repos used:"; may differ from the audit-prompt header. */
	reposUsed: string[];
	commitsFound: { hash: string; repo: string }[];
	filesFound: { claim: string; paths: string[] }[];
}

export interface PrecheckResult {
	/** The flat display block (headers + entries, no trailing newline). */
	block: string;
	positives: PrecheckPositives;
	commands: number;
	/** Runner-level / unclassifiable failures — feeds the circuit breaker. */
	hardErrors: number;
	/** 2026-11-27 (pre-checks-only close): the claims the checks REFUTED —
	 *  commits not found in the named repos + files that could not cheaply be
	 *  found (the existence checks that came back negative). The NO_CHEAP
	 *  variants (line/range windows, versions, dates, …) are NOT negatives —
	 *  they were never checked. Feeds the pre-checked close's failure test
	 *  (negatives > 0 ⇒ the close settles UNVERIFIED). */
	negatives: number;
}

export interface PrecheckClock {
	/** `date -u` as-is, e.g. "Wed Nov 18 17:26:29 UTC 2026". */
	long: string;
	/** `Y-M-D H:i:s`, e.g. "2026-11-18 17:26:29". */
	short: string;
}

export interface PrecheckOptions {
	/** Byte cap for the ±5-line window (settled: 2000). */
	windowCap: number;
	/** v0.0.57: the home dir for `~` paths — a `~/…` repo or file is checked
	 *  raw AND expanded (single quotes never expand `~` in the shell). Absent ⇒
	 *  raw only (the pre-0.0.57 behaviour). */
	home?: string;
	/** v0.0.57: the SAM ledger lookup for sam-id tokens (retrieval id → unit
	 *  id, undefined = unknown). A hit renders a positive line; a miss renders
	 *  none (sam ids are reported positive-only — Paul, 2026-12-03). Absent ⇒
	 *  the pre-0.0.57 no-cheap line for sam-id facts. */
	samIdLookup?: (id: string) => number | undefined;
	/** v0.0.59: the SAM ledger lookup for unit refs (`u6` → 6 → a short
	 *  description, e.g. "settled PLAUSIBLE (retrieval id …)"; undefined =
	 *  unknown). Positive-only: a hit renders `- unit u6: <desc> (SAM ledger)`,
	 *  a miss — like every unit ref without a lookup — renders nothing. */
	unitLookup?: (unit: number) => string | undefined;
}

const DEFAULT_WINDOW_CAP = 2000;

/* ── internals ──────────────────────────────────────────────────────────── */

interface Tally {
	commands: number;
	hardErrors: number;
}

type Outcome = "ok" | "expected-negative" | "hard-error";

/**
 * The runner sees the command with an exit-code trailer:
 *   <cmd> 2>&1; printf '\nEXIT:%s\n' "$?"
 * so expected negatives (non-zero exits with known markers) stay
 * distinguishable from unexpected ones without trusting the tool result's
 * error flag alone.
 */
function withExit(cmd: string): string {
	return `${cmd} 2>&1; printf '\\nEXIT:%s\\n' "$?"`;
}

function parseOutput(out: string): { body: string; exit: number | null } {
	const m = out.match(/\nEXIT:(-?\d+)\s*$/);
	if (!m) return { body: out, exit: null };
	return { body: out.slice(0, m.index ?? out.length).replace(/\n$/, ""), exit: Number(m[1]) };
}

function classify(out: RunResult, exit: number | null): Outcome {
	if (out.isError) return "hard-error";
	if (exit === 0) return "ok";
	if (exit === null) {
		// no trailer (runner quirk) — judge by content: known git negatives
		// stay expected; anything else is unexpected
		return /unknown revision|bad revision|not a (valid )?git repository|pathspec .* did not match|No such file or directory/i.test(out.stdout)
			? "expected-negative"
			: "hard-error";
	}
	return /unknown revision|bad revision|not a (valid )?git repository|ambiguous argument|pathspec .* did not match|No such file or directory/i.test(out.stdout)
		? "expected-negative"
		: "hard-error";
}

async function run(runner: Runner, tally: Tally, cmd: string): Promise<{ body: string; exit: number | null; outcome: Outcome }> {
	tally.commands += 1;
	const out = await runner(cmd);
	const { body, exit } = parseOutput(out.stdout);
	const outcome = classify(out, exit);
	if (outcome === "hard-error") tally.hardErrors += 1;
	return { body, exit, outcome };
}

/** shell-quote an argument (single quotes; escape embedded single quotes). */
function q(s: string): string {
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

interface CommitCheck {
	hash: string;
	repo: string | null; // null = not found in any valid repo
	date: string;
	subject: string;
	fileStat: string; // "(1 file: X +4/−2)" or "(N files, +A/−B)" style
}

/** Parse `git log -1 --stat --format='%ad%x09%s' --date=short <h>` output. */
function parseCommitLog(body: string): { date: string; subject: string; fileStat: string } | null {
	const lines = body.split("\n");
	const head = lines[0]?.split("\t");
	if (!head || head.length < 2) return null;
	const date = head[0];
	const subject = head.slice(1).join("\t");
	// summary line: "N file(s) changed, A insertion(s)(+), B deletion(s)(-)"
	let fileStat = "";
	for (const line of lines) {
		const m = line.match(/(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/);
		if (m) {
			const n = m[1];
			const ins = m[2] ?? "0";
			const del = m[3] ?? "0";
			fileStat = n === "1" ? `(1 file: ${firstStatFile(lines)} +${ins}/−${del})` : `(${n} files, +${ins}/−${del})`;
			break;
		}
	}
	if (fileStat === "") fileStat = "(stat unavailable)";
	return { date, subject, fileStat };
}

/** The single file name from a one-file `--stat` block (for the 1-file form). */
function firstStatFile(lines: string[]): string {
	for (let i = lines.length - 1; i >= 0; i--) {
		const m = lines[i].match(/^\s{0,3}(\S[^|]*?)\s*\|\s*\d+/);
		if (m) return m[1];
	}
	return "1 file";
}

/** v0.0.57: the probe variants of a path — raw first, then the `~`-expanded
 *  form once a home is known (only `~` and `~/…`; `~user` stays raw). */
function tildeVariants(p: string, home: string | undefined): string[] {
	if (home === undefined || home === "") return [p];
	if (p === "~") return [p, home];
	if (p.startsWith("~/")) return [p, `${home.replace(/\/+$/, "")}/${p.slice(2)}`];
	return [p];
}

function groupLines(claims: string[]): string[] {
	return claims.map((c, i) => (i === 0 ? c : `    ${c}`));
}

const NO_CHEAP = "— no cheap result";

/** v0.0.59: the most paths shown per multi-hit file line. */
const MAX_HITS_SHOWN = 3;
/** v0.0.64: the most names shown in the folded misses line (was 10 —
 *  shortened; the overflow reads as one sentence, "N more files could not
 *  be cheaply found"). */
const MAX_MISSES_SHOWN = 3;
/** v0.0.59: the most values shown per category in the candidates line. */
const MAX_CANDIDATES_SHOWN = 5;

function showHits(hits: string[]): string {
	const shown = hits.slice(0, MAX_HITS_SHOWN).join(" and ");
	return hits.length > MAX_HITS_SHOWN ? `${shown} (+${hits.length - MAX_HITS_SHOWN} more)` : shown;
}

function capped(values: string[], max: number): string {
	const shown = values.slice(0, max).join(", ");
	return values.length > max ? `${shown} +${values.length - max} more` : shown;
}

function basename(p: string): string {
	const i = p.lastIndexOf("/");
	return i === -1 ? p : p.slice(i + 1);
}

/** The path portion of a file-line (`p:N`) or file-range (`p:A-B`) value. */
function linePathOf(f: ParsedFact): string | undefined {
	if (f.type === "file-line") return f.value.match(/^(.*):\d+$/)?.[1];
	if (f.type === "file-range") return f.value.match(/^(.*):\d+-\d+$/)?.[1];
	return undefined;
}

/**
 * v0.0.59 (Paul, 2026-12-04): the fact filter — after parsing, before
 * searching; the parser stays the pinned port. In order:
 *  1. a test count at a line-ref position is no test count: one that starts
 *     inside a file-line/file-range fact's span (`x.cpp:89/90` — the line
 *     fact covers `89`), or chains on such a dropped one (`/126/132`);
 *  2. a real test count can only be checked against a gate log — none named
 *     (no `*.log` file claim) ⇒ dropped;
 *  3. exact duplicates (same type + value) collapse to the first;
 *  4. the more detailed fact owns the less detailed one: `file X` is dropped
 *     when `file X:N` / `file X:A-B` exists (its window implies existence).
 */
export function filterFacts(facts: ParsedFact[]): ParsedFact[] {
	const spans = facts.filter((f) => f.type === "file-line" || f.type === "file-range").map((f) => [f.at, f.at + f.value.length] as const);
	const lineRefEnds = new Set<number>();
	const sorted = [...facts].sort((a, b) => a.at - b.at);
	const dropped = new Set<ParsedFact>();
	for (const f of sorted) {
		if (f.type !== "testcount") continue;
		const inside = spans.some(([a, b]) => f.at >= a && f.at < b);
		if (inside || lineRefEnds.has(f.at - 1)) {
			dropped.add(f);
			lineRefEnds.add(f.at + f.value.length);
		}
	}
	const logNamed = facts.some((f) => /\.log$/.test(f.type === "file" ? f.value : (linePathOf(f) ?? "")));
	const seen = new Set<string>();
	const linePaths = new Set(facts.map(linePathOf).filter((p): p is string => p !== undefined));
	const out: ParsedFact[] = [];
	for (const f of facts) {
		if (dropped.has(f)) continue;
		if (f.type === "testcount" && !logNamed) continue;
		const key = `${f.type}\u0000${f.value}`;
		if (seen.has(key)) continue;
		seen.add(key);
		if (f.type === "file" && linePaths.has(f.value)) continue;
		out.push(f);
	}
	return out;
}

/* ── the pipeline ───────────────────────────────────────────────────────── */

export async function runPrechecks(
	facts: ParsedFact[],
	discovery: Discovery,
	runner: Runner,
	clock?: PrecheckClock,
	opts: Partial<PrecheckOptions> = {},
): Promise<PrecheckResult> {
	facts = filterFacts(facts); // v0.0.59: filter right after parsing, before any search
	const cap = opts.windowCap ?? DEFAULT_WINDOW_CAP;
	const tally: Tally = { commands: 0, hardErrors: 0 };
	const entries: string[] = [];
	const positives: PrecheckPositives = { reposUsed: [], commitsFound: [], filesFound: [] };
	const reposUsed = new Set<string>();
	const workspaceRoot = discovery.cwd;

	// v0.0.59 (Paul, 2026-12-04): ONE batched validation over all candidates
	// (`rev-parse --show-toplevel` — no working-tree scan); a candidate that
	// is no repo prints nothing; the printed roots are deduped, so a repo
	// reached through several subdirectories is searched once. v0.0.57: a
	// `~/…` candidate is offered raw AND expanded (single quotes never expand it).
	const candidates: string[] = [];
	for (const repo of discovery.repos) {
		for (const variant of tildeVariants(repo.path, opts.home)) if (!candidates.includes(variant)) candidates.push(variant);
	}
	const validRepos: string[] = [];
	if (candidates.length > 0) {
		const r = await run(
			runner,
			tally,
			withExit(`for d in ${candidates.map(q).join(" ")}; do git -C "$d" rev-parse --show-toplevel 2>/dev/null; done; true`),
		);
		if (r.outcome === "ok") {
			for (const line of r.body.split("\n")) {
				const root = line.trim();
				if (root !== "" && !validRepos.includes(root)) validRepos.push(root);
			}
		}
	}

	/* — clock (injected, or the two `date -u` forms via the runner) — */
	let c = clock;
	if (!c) {
		const r = await run(runner, tally, withExit(`date -u; date -u '+%Y-%m-%d %H:%M:%S'`));
		const lines = r.body.split("\n");
		c = { long: lines[0] ?? "", short: lines[1] ?? "" };
	}
	entries.push(`Clock: ${c.long} · ${c.short}`);

	/* — commits (most-recent repos first, first hit wins) — */
	// v0.0.57 (Paul, 2026-12-03): the parser's reliability note decides how a
	// token is checked and how a miss reads. Definite commits (no note, or
	// repo-tagged) keep the negative "not found" line; `sam-id` tokens go to
	// the SAM ledger first (positive-only); `session-id` tokens are never
	// git-checked; ambiguous tokens (`ambiguous-digit`, `commit?`, an
	// unresolved sam-id) report a hit and stay silent on a miss.
	const commitFacts = facts.filter((f) => f.type === "commit" || f.type === "commit-tagged");
	const commitHashes: string[] = [];
	const definite = new Set<string>();
	const noteOf = new Map<string, string | undefined>();
	for (const f of commitFacts) {
		const h = f.type === "commit-tagged" ? f.value.split(/\s+/).pop()! : f.value;
		const note = f.type === "commit-tagged" ? undefined : f.note;
		if (!commitHashes.includes(h)) commitHashes.push(h);
		if (note === undefined) definite.add(h); // one definite mention makes the token definite
		else if (!noteOf.has(h)) noteOf.set(h, note);
	}
	const samIdHits: { id: string; unitId: number }[] = [];
	const sessionIdTokens: string[] = [];
	const commits: (CommitCheck & { definite: boolean; ran: boolean })[] = [];
	for (const h of commitHashes) {
		const isDefinite = definite.has(h);
		const note = isDefinite ? undefined : noteOf.get(h);
		if (note === "session-id") {
			sessionIdTokens.push(h);
			continue;
		}
		if (note === "sam-id" && opts.samIdLookup) {
			const unitId = opts.samIdLookup(h);
			if (unitId !== undefined) {
				samIdHits.push({ id: h, unitId });
				continue;
			}
		}
		let found: CommitCheck | null = null;
		let ran = false; // some repo answered (ok or expected negative)
		for (const repo of validRepos) {
			const r = await run(runner, tally, withExit(`git -C ${q(repo)} log -1 --stat --format='%ad%x09%s' --date=short ${q(h)}`));
			if (r.outcome !== "hard-error") ran = true;
			if (r.outcome === "ok" && r.exit === 0) {
				const parsed = parseCommitLog(r.body);
				if (parsed) {
					found = { hash: h, repo, ...parsed };
					reposUsed.add(repo);
					break;
				}
			}
			if (r.outcome === "hard-error") break; // nothing more can run reliably
		}
		commits.push({ ...(found ?? { hash: h, repo: null, date: "", subject: "", fileStat: "" }), definite: isDefinite, ran });
	}
	// a NEGATIVE verification: a definite commit, searched in the named repos, and absent
	const isNegative = (c: { repo: string | null; definite: boolean; ran: boolean }) => c.repo === null && c.definite && c.ran;
	const anyCommitMissing = commits.some(isNegative);
	if (commits.some((c) => c.repo !== null || isNegative(c))) {
		// header: reduced-noise rule — all found ⇒ repos with hits only;
		// any miss ⇒ ALL valid repos by design
		const headerRepos = anyCommitMissing ? validRepos : [...reposUsed].filter((r) => commits.some((c) => c.repo === r));
		if (headerRepos.length > 0) {
			entries.push("Git repos checked:");
			for (const r of headerRepos) entries.push(`- ${r}`);
		}
	}
	for (const c of commits) {
		if (c.repo) {
			entries.push(`- commit ${c.hash} exists in ${c.repo}`);
			entries.push(`    ${c.date} "${c.subject}"`);
			entries.push(`    ${c.fileStat}`);
			positives.commitsFound.push({ hash: c.hash, repo: c.repo });
		} else if (isNegative(c)) {
			entries.push(`- commit ${c.hash} not found in the named repos`);
		}
		// else: an ambiguous token's miss, or a check that never ran (hard
		// error) — no line at all: "not checked" must never mean "not there"
	}
	for (const s of samIdHits) entries.push(`- sam id ${s.id} resolves to unit u${s.unitId} (SAM ledger)`);

	/* — files (existence) + file:line / file:range — */
	const fileFacts = facts.filter((f) => f.type === "file" && !/:\d+$/.test(f.value));
	const fileLineFacts = facts.filter((f) => f.type === "file-line");
	const fileRangeFacts = facts.filter((f) => f.type === "file-range");

	/** Resolve a claim path → the absolute paths that exist (all matches).
	 * An absolute claim is tested as the literal path first; on a miss it
	 * falls back to the de-slashified relative reading (2026-11-19, Paul) —
	 * the result is one hit-set per claim either way. */
	const resolvePaths = async (value: string): Promise<{ hits: string[]; lookup?: string }> => {
		const hits: string[] = [];
		const isAbs = value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value);
		// 1. the session file index (paths known from edit/write/read) — a
		//    relative claim is resolved against the session cwd first
		const absClaim = isAbs ? value : `${workspaceRoot}/${value}`;
		const indexed = discovery.files.find((f) => f.absPath === value || f.absPath === absClaim);
		if (indexed) {
			const r = await run(runner, tally, withExit(`ls ${q(indexed.absPath)}`));
			if (r.outcome === "ok") hits.push(indexed.absPath);
			return { hits }; // a known absolute path — never looked up anywhere else
		}
		// v0.0.57: a `~/…` claim — the raw path first, then the expanded one
		// (the first that answers wins); a double miss falls through to the
		// relative reading below, as before
		const tv = tildeVariants(value, opts.home);
		if (tv.length > 1) {
			for (const v of tv) {
				const r = await run(runner, tally, withExit(`ls ${q(v)}`));
				if (r.outcome === "ok") {
					hits.push(v);
					return { hits };
				}
			}
		}
		if (isAbs) {
			const r = await run(runner, tally, withExit(`ls ${q(value)}`));
			if (r.outcome === "ok") {
				hits.push(value);
				return { hits };
			}
			// absolute miss → fall through to the relative reading (leading
			// slash / drive prefix stripped — the claim is then probed like
			// any other relative claim; one hit-set per claim, absolute wins)
			value = value.replace(/^[A-Za-z]:[\\/]/, "").replace(/^\//, "");
		}
		// 2. workspace root + every valid repo root + every `cd` dir
		//    (relative claim — v0.0.64: cd dirs are probe roots too, plain
		//    directories included; only the git file index stays repo-only)
		const cdRoots = discovery.cdDirs.flatMap((d) => tildeVariants(d, opts.home));
		const roots = [...new Set([workspaceRoot, ...validRepos.filter((r) => r !== workspaceRoot), ...cdRoots])];
		const candidates = [...new Set(roots.map((root) => `${root}/${value}`))];
		// trailing `true`: a claim where every candidate misses must still
		// exit 0 (the misses are the EXPECTED negative, not a hard error)
		const cmd = candidates.map((p) => `[ -f ${q(p)} ] && printf 'HIT %s\\n' ${q(p)}`).join(" ; ") + " ; true";
		const r = await run(runner, tally, withExit(cmd));
		if (r.outcome === "ok" || r.outcome === "expected-negative") {
			for (const line of r.body.split("\n")) {
				const m = line.match(/^HIT (.+)$/);
				if (m) hits.push(m[1]);
			}
		}
		return hits.length > 0 ? { hits } : { hits, lookup: value };
	};

	// v0.0.59: resolve every claim path up front (in fact order), then ONE
	// file index lookup per repo root for the names the direct probe missed
	const checkedFiles = new Map<string, string[]>(); // claim → its hits
	const pending = new Map<string, string>(); // claim → its relative lookup value
	const claimPaths: string[] = [];
	for (const f of [...fileFacts, ...fileLineFacts, ...fileRangeFacts].sort((a, b) => a.at - b.at)) {
		const p = f.type === "file" ? f.value : linePathOf(f);
		if (p !== undefined && !claimPaths.includes(p)) claimPaths.push(p);
	}
	for (const p of claimPaths) {
		const { hits, lookup } = await resolvePaths(p);
		checkedFiles.set(p, hits);
		if (hits.length === 0 && lookup !== undefined && lookup !== "") pending.set(p, lookup);
	}
	const indexRan = pending.size > 0 && validRepos.length > 0;
	if (indexRan) {
		const names = [...new Set([...pending.values()].map(basename))];
		const found = new Map<string, string[]>();
		for (const root of validRepos) {
			const pathspecs = names.flatMap((n) => [q(n), q(`*/${n}`)]).join(" ");
			const r = await run(runner, tally, withExit(`git -C ${q(root)} ls-files --cached --others --exclude-standard -- ${pathspecs}`));
			if (r.outcome !== "ok") continue;
			const rels = r.body.split("\n").map((l) => l.trim()).filter((l) => l !== "");
			for (const [claim, value] of pending) {
				const matches = value.includes("/")
					? rels.filter((rel) => `/${rel}`.endsWith(`/${value}`)) // a path counts only on a hit that ends with it
					: rels.filter((rel) => basename(rel) === value);
				if (matches.length > 0) found.set(claim, [...(found.get(claim) ?? []), ...matches.map((rel) => `${root}/${rel}`)]);
			}
		}
		for (const [claim, hits] of found) checkedFiles.set(claim, [...new Set(hits)]);
	}
	for (const p of claimPaths) {
		const hits = checkedFiles.get(p) ?? [];
		if (hits.length === 0) continue;
		positives.filesFound.push({ claim: p, paths: hits });
		for (const h of hits) {
			const root = validRepos.find((r) => h === r || h.startsWith(r + "/"));
			if (root) reposUsed.add(root);
			else if (h === workspaceRoot || h.startsWith(workspaceRoot + "/")) reposUsed.add(workspaceRoot);
		}
	}
	const checkFile = async (claim: string): Promise<string[]> => checkedFiles.get(claim) ?? [];

	const fileEntries: string[] = [];
	let fileMisses = 0; // 2026-11-27: the refuted existence claims (negatives)
	const missed: { at: number; claim: string }[] = []; // v0.0.59: folded into the single line below
	for (const f of fileFacts) {
		const hits = await checkFile(f.value);
		if (hits.length > 0) fileEntries.push(`- file ${f.value} exists at ${showHits(hits)}`);
		else {
			fileMisses++;
			missed.push({ at: f.at, claim: f.value });
		}
	}
	for (const f of fileLineFacts) {
		const m = f.value.match(/^(.*):(\d+)$/);
		if (!m) {
			fileEntries.push(`- file ${f.value} ${NO_CHEAP} (malformed line ref)`);
			continue;
		}
		const [, path, n] = m;
		const hits = await checkFile(path);
		if (hits.length === 0) {
			missed.push({ at: f.at, claim: f.value });
			continue;
		}
		if (hits.length > 1) {
			fileEntries.push(`- file ${f.value} ${NO_CHEAP} (ambiguous: ${hits.slice(0, MAX_HITS_SHOWN).join(", ")}${hits.length > MAX_HITS_SHOWN ? ` +${hits.length - MAX_HITS_SHOWN} more` : ""})`);
			continue;
		}
		const lo = Math.max(1, Number(n) - 5);
		const hi = Number(n) + 5;
		const r = await run(runner, tally, withExit(`sed -n '${lo},${hi}p' ${q(hits[0])}`));
		if (r.outcome !== "ok" || r.exit !== 0) {
			fileEntries.push(`- file ${f.value} ${NO_CHEAP} (window unavailable)`);
			continue;
		}
		const bytes = Buffer.byteLength(r.body, "utf8");
		if (bytes > cap) {
			fileEntries.push(`- file ${f.value} — surrounding lines ${lo}-${hi} contain ${bytes} bytes`);
		} else {
			fileEntries.push(`- file ${f.value}`);
			fileEntries.push("```");
			fileEntries.push(...(r.body.split("\n").length > 0 ? r.body.split("\n") : [""]));
			fileEntries.push("```");
		}
	}
	for (const f of fileRangeFacts) {
		const m = f.value.match(/^(.*):(\d+)-(\d+)$/);
		if (!m) {
			fileEntries.push(`- file ${f.value} ${NO_CHEAP} (malformed range ref)`);
			continue;
		}
		const [, path, a, b] = m;
		const hits = await checkFile(path);
		if (hits.length === 0) {
			missed.push({ at: f.at, claim: f.value });
			continue;
		}
		if (hits.length > 1) {
			fileEntries.push(`- file ${f.value} ${NO_CHEAP} (ambiguous: ${hits.slice(0, MAX_HITS_SHOWN).join(", ")}${hits.length > MAX_HITS_SHOWN ? ` +${hits.length - MAX_HITS_SHOWN} more` : ""})`);
			continue;
		}
		const r = await run(runner, tally, withExit(`sed -n '${a},${b}p' ${q(hits[0])} | wc -c`));
		if (r.outcome !== "ok" || r.exit !== 0 || !/^\d+$/.test(r.body.trim())) {
			fileEntries.push(`- file ${f.value} ${NO_CHEAP} (range size unavailable)`);
			continue;
		}
		fileEntries.push(`- file ${f.value} — contains ${r.body.trim()} bytes`);
	}
	entries.push(...fileEntries);
	if (missed.length > 0) {
		const names = [...new Set(missed.sort((a, b) => a.at - b.at).map((m) => m.claim))];
		// v0.0.64: shorter — first 3 names, then one sentence for the rest
		const scopeParts = ["workspace root"];
		if (validRepos.length > 0) scopeParts.push("known repos incl. file index");
		if (discovery.cdDirs.length > 0) scopeParts.push("cd dirs");
		const shown = names.slice(0, MAX_MISSES_SHOWN).join(", ");
		const rest = names.length - MAX_MISSES_SHOWN;
		const tail = rest > 0 ? ` \u2014 ${rest} more file${rest === 1 ? "" : "s"} could not be cheaply found` : "";
		entries.push(`- ${names.length} file${names.length === 1 ? "" : "s"} could not cheaply be found (checked: ${scopeParts.join(", ")}): ${shown}${tail}`);
	}

	/* — v0.0.59: the positive-only ledger lines (sam ids, unit refs) — */
	const byType = (t: string) => facts.filter((f) => f.type === t).map((f) => f.value);
	const uniq = (xs: string[]) => [...new Set(xs)];
	if (opts.samIdLookup) {
		// v0.0.57: positive-only — a known sam id gets its line, an unknown one gets none
		for (const v of uniq(byType("sam-id"))) {
			const unitId = opts.samIdLookup(v);
			if (unitId !== undefined) entries.push(`- sam id ${v} resolves to unit u${unitId} (SAM ledger)`);
		}
	}
	if (opts.unitLookup) {
		for (const v of uniq(byType("unit-ref"))) {
			const desc = opts.unitLookup(Number(v.slice(1)));
			if (desc !== undefined) entries.push(`- unit ${v}: ${desc} (SAM ledger)`);
		}
	}

	/* — v0.0.59 (Paul, 2026-12-04): everything the pre-check cannot cheaply
	     check — ONE candidates line carrying the values (capped) and a
	     false-positive disclaimer, instead of one no-result line per claim — */
	const foundDates = new Set(commits.filter((c) => c.repo).map((c) => c.date));
	const categories: [string, string[]][] = [
		["versions", uniq(byType("version"))],
		["dates", uniq(byType("date")).map((d) => (foundDates.has(d) ? `${d} (matches a commit date above)` : d))],
		["exit codes", uniq(byType("exit-code"))],
		["gates", uniq(byType("gate"))],
		["sizes", uniq(byType("size"))],
		["test counts", uniq(byType("testcount"))],
		["session ids", uniq([...byType("session-id"), ...sessionIdTokens])],
		["sam ids", opts.samIdLookup ? [] : uniq(byType("sam-id"))],
		["line refs", uniq([...byType("line-approx"), ...byType("bare-line")])],
	];
	const parts = categories.filter(([, vs]) => vs.length > 0).map(([name, vs]) => `${name} ${capped(vs, MAX_CANDIDATES_SHOWN)}`);
	if (parts.length > 0) {
		entries.push(
			`- further candidates detected, not cheaply checkable: ${parts.join("; ")} — likely partly false positives (e.g. code or log extracts); no verification work is needed for any you know to be false positives`,
		);
	}

	return {
		block: entries.join("\n"),
		positives: {
			reposUsed: [...reposUsed],
			commitsFound: positives.commitsFound,
			filesFound: positives.filesFound,
		},
		commands: tally.commands,
		hardErrors: tally.hardErrors,
		negatives: commits.filter(isNegative).length + fileMisses, // 2026-11-27; v0.0.57: definite ones that were actually searched
	};
}
