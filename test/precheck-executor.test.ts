/**
 * Stub pre-check — executor (src/precheck-executor.ts).
 *
 * Pins the settled display spec (dev-repo notes/2026-11-18-stub-precheck-
 * prompt-mockup.md, all rounds) and the circuit-breaker classification
 * (u299): the fake runner scripts exact command→output pairs, so the
 * tests assert the block VERBATIM, not by re-deriving.
 *
 * Run: node --test test/precheck-executor.test.ts
 */
import test from "node:test";
import assert from "node:assert/strict";

import { runPrechecks, type Runner, type RunResult } from "../src/precheck-executor.ts";
import type { ParsedFact } from "../src/precheck-parse.ts";
import type { Discovery } from "../src/precheck-discovery.ts";

/* ── fixtures ───────────────────────────────────────────────────────────── */

const W = "/workspace";
const EXT = "/workspace/pi-agent/extensions/pi-self-aware-memory";
const DEV = "/workspace/pi-agent/development/context-management/pi-self-aware-memory-dev";

const clock = { long: "Wed Nov 18 17:26:29 UTC 2026", short: "2026-11-18 17:26:29" };

const discovery: Discovery = {
	repos: [
		{ path: DEV, lastEntryIndex: 5, evidence: "cd " + DEV + " && git status" },
		{ path: EXT, lastEntryIndex: 3, evidence: "cd " + EXT + " && git status" },
		{ path: W, lastEntryIndex: 1, evidence: "session cwd" },
	],
	files: [
		{ absPath: W + "/CURRENT_TASK.md", lastTool: "write", lastEntryIndex: 2 },
		{ absPath: EXT + "/src/x.ts", lastTool: "edit", lastEntryIndex: 4 },
	],
	cdDirs: [],
	cwd: W,
	scanStart: 0,
};

const fact = (type: string, value: string): ParsedFact => ({ type, value, spec: "", at: 0 });

/** A fake runner that answers from a script (exact-command match).
 *  v0.0.59 shim: the batched repo validation (one `rev-parse
 *  --show-toplevel` loop over all candidates) is answered from the per-dir
 *  `c.status(dir)` declarations the older tests carry — a candidate whose
 *  status entry is a clean exit-0 prints itself as its own repo root; a
 *  scripted `c.validate([...])` entry beats the shim. An unscripted
 *  `git ls-files` index lookup answers "no hits" (tests that exercise the
 *  lookup script it explicitly). */
function scripted(script: Map<string, RunResult>): Runner {
	return async (command) => {
		const hit = script.get(command);
		if (hit) return hit;
		if (command.startsWith("for d in ")) {
			const list = command.slice("for d in ".length, command.indexOf("; do "));
			const cands = [...list.matchAll(/'((?:[^']|'\\'')*)'/g)].map((m) => m[1].replace(/'\\''/g, "'"));
			const roots = cands.filter((d) => {
				const st = script.get(c.status(d));
				return st !== undefined && !st.isError && /\nEXIT:0\n$/.test(st.stdout);
			});
			return ok(roots.join("\n"));
		}
		if (/^git -C '[^']*' ls-files /.test(command)) return ok("");
		throw new Error("UNSCRIPTED COMMAND: " + command);
	};
}

/** The executor's exact command strings (mirroring withExit + q() quoting). */
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const c = {
	date: `date -u; date -u '+%Y-%m-%d %H:%M:%S' 2>&1; printf '\\nEXIT:%s\\n' "$?"`,
	status: (dir: string) => `git -C ${q(dir)} status --porcelain 2>&1; printf '\\nEXIT:%s\\n' "$?"`,
	log: (dir: string, h: string) => `git -C ${q(dir)} log -1 --stat --format='%ad%x09%s' --date=short ${q(h)} 2>&1; printf '\\nEXIT:%s\\n' "$?"`,
	ls: (p: string) => `ls ${q(p)} 2>&1; printf '\\nEXIT:%s\\n' "$?"`,
	probe: (candidates: string[]) =>
		candidates.map((p) => `[ -f ${q(p)} ] && printf 'HIT %s\\n' ${q(p)}`).join(" ; ") + ` ; true 2>&1; printf '\\nEXIT:%s\\n' "$?"`,
	sed: (range: string, p: string) => `sed -n '${range}p' ${q(p)} 2>&1; printf '\\nEXIT:%s\\n' "$?"`,
	// v0.0.59: one batched validation across all candidates; one index lookup per repo root
	validate: (dirs: string[]) =>
		`for d in ${dirs.map(q).join(" ")}; do git -C "$d" rev-parse --show-toplevel 2>/dev/null; done; true 2>&1; printf '\\nEXIT:%s\\n' "$?"`,
	lsFiles: (root: string, names: string[]) =>
		`git -C ${q(root)} ls-files --cached --others --exclude-standard -- ${names.flatMap((n) => [q(n), q("*/" + n)]).join(" ")} 2>&1; printf '\\nEXIT:%s\\n' "$?"`,
};

const ok = (body: string): RunResult => ({ stdout: body + "\nEXIT:0\n", isError: false });
const err = (body: string, code: number): RunResult => ({ stdout: body + `\nEXIT:${code}\n`, isError: false });
const toolErr = (msg: string): RunResult => ({ stdout: msg, isError: true });

/* ── the u8 scenario (the mockup's real data, end to end) ───────────────── */

test("u8 scenario: three found commits, two files, the flat no-result lines, reduced-noise header", async () => {
	const facts = [
		fact("commit-tagged", "root 2ad7a8f"),
		fact("commit-tagged", "ext eace7ac"),
		fact("commit-tagged", "dev 78423bc"),
		fact("file", "CURRENT_TASK.md"),
		fact("file", "node_modules/install-pi-0.87.1.sh"),
		fact("testcount", "9/9"),
		fact("version", "0.0.28"),
		fact("version", "0.0.27"),
		fact("version", "0.87.1"),
		fact("date", "2026-10-28"),
	];
	const script = new Map<string, RunResult>();
	script.set(c.date, ok("Wed Nov 18 17:26:29 UTC 2026\n2026-11-18 17:26:29"));
	script.set(c.status(W), ok(" M CURRENT_TASK.md"));
	script.set(c.status(EXT), ok(""));
	script.set(c.status(DEV), ok(""));
	// most-recent-first: DEV, then EXT, then W
	// most-recent-first: DEV, then EXT, then W (misses until the hit)
	script.set(c.log(DEV, "2ad7a8f"), err("fatal: bad revision '2ad7a8f'", 128));
	script.set(c.log(EXT, "2ad7a8f"), err("fatal: bad revision '2ad7a8f'", 128));
		script.set(c.log(W, "2ad7a8f"), ok('2026-10-28\tCURRENT_TASK.md: v0.0.28 shipped + live\n\n CURRENT_TASK.md | 6 ++++--\n 1 file changed, 4 insertions(+), 2 deletions(-)'));
	script.set(c.log(DEV, "eace7ac"), err("fatal: bad revision 'eace7ac'", 128));
		script.set(c.log(EXT, "eace7ac"), ok("2026-10-27\tv0.0.28: elapsed time on close and audit\n\n CHANGELOG.md | 6 ++++--\n src/closeaudit.ts | 200 ++++++++++++++++++++++++++++++++++++----\n 8 files changed, 527 insertions(+), 13 deletions(-)"));
		script.set(c.log(DEV, "78423bc"), ok("2026-10-27\telapsed-time feature shipped as v0.0.28\n\n WISHLIST.md | 90 ++++++++++++++++-\n notes/2026-10-27-close-audit-elapsed-time.md | 14 ++--\n 2 files changed, 104 insertions(+), 1 deletion(-)"));
	script.set(c.ls(W + "/CURRENT_TASK.md"), ok("CURRENT_TASK.md"));
	script.set(c.probe([W + "/node_modules/install-pi-0.87.1.sh", DEV + "/node_modules/install-pi-0.87.1.sh", EXT + "/node_modules/install-pi-0.87.1.sh"]), ok("HIT /workspace/node_modules/install-pi-0.87.1.sh"));

	const r = await runPrechecks(facts, discovery, scripted(script), clock);

	// every scripted command was consumed exactly (the runner would have thrown otherwise)
	assert.ok(r.commands > 5);
	assert.equal(r.hardErrors, 0);

	const expected = [
		"Clock: Wed Nov 18 17:26:29 UTC 2026 · 2026-11-18 17:26:29",
		"Git repos checked:",
		`- ${W}`,
		`- ${EXT}`,
		`- ${DEV}`,
		"- commit 2ad7a8f exists in " + W,
		'    2026-10-28 "CURRENT_TASK.md: v0.0.28 shipped + live"',
		"    (1 file: CURRENT_TASK.md +4/−2)",
		"- commit eace7ac exists in " + EXT,
		'    2026-10-27 "v0.0.28: elapsed time on close and audit"',
		"    (8 files, +527/−13)",
		"- commit 78423bc exists in " + DEV,
		'    2026-10-27 "elapsed-time feature shipped as v0.0.28"',
		"    (2 files, +104/−1)",
		"- file CURRENT_TASK.md exists at " + W + "/CURRENT_TASK.md",
		"- file node_modules/install-pi-0.87.1.sh exists at " + W + "/node_modules/install-pi-0.87.1.sh",
		// v0.0.59: the test count is dropped (no gate log named); versions + dates
		// fold into ONE candidates line with the false-positive disclaimer
		"- further candidates detected, not cheaply checkable: versions 0.0.28, 0.0.27, 0.87.1; dates 2026-10-28 (matches a commit date above) — likely partly false positives (e.g. code or log extracts); no verification work is needed for any you know to be false positives",
	].join("\n");
	assert.equal(r.block, expected);

	// positives (summary-carry, phase D): only actual hits, no verbose info
	assert.deepEqual(r.positives.commitsFound, [
		{ hash: "2ad7a8f", repo: W },
		{ hash: "eace7ac", repo: EXT },
		{ hash: "78423bc", repo: DEV },
	]);
	assert.deepEqual(r.positives.filesFound, [
		{ claim: "CURRENT_TASK.md", paths: [W + "/CURRENT_TASK.md"] },
		{ claim: "node_modules/install-pi-0.87.1.sh", paths: [W + "/node_modules/install-pi-0.87.1.sh"] },
	]);
	// insertion order = first-hit order (most-recent repos first)
	assert.deepEqual(r.positives.reposUsed, [W, EXT, DEV]);
});

/* ── the reduced-noise rule, both branches ───────────────────────────────── */

test("header: one hash missing → ALL valid repos listed; the miss line has no repo enumeration", async () => {
	const facts = [fact("commit", "a1b2c3d"), fact("commit", "2ad7a8f")];
	const script = new Map<string, RunResult>();
	script.set(c.status(W), ok(""));
	script.set(c.status(EXT), ok(""));
	script.set(c.status(DEV), ok(""));
	script.set(c.log(DEV, "a1b2c3d"), err("fatal: ambiguous argument 'a1b2c3d': unknown revision or path not in the working tree.\nfatal: bad revision 'a1b2c3d'", 128));
	script.set(c.log(EXT, "a1b2c3d"), err("fatal: bad revision 'a1b2c3d'", 128));
	script.set(c.log(W, "a1b2c3d"), err("fatal: bad revision 'a1b2c3d'", 128));
	script.set(c.log(DEV, "2ad7a8f"), err("fatal: bad revision '2ad7a8f'", 128));
	script.set(c.log(EXT, "2ad7a8f"), err("fatal: bad revision '2ad7a8f'", 128));
	script.set(c.log(W, "2ad7a8f"), ok('2026-10-28\tCURRENT_TASK.md: v0.0.28 shipped\n\n CURRENT_TASK.md | 6 ++++--\n 1 file changed, 4 insertions(+), 2 deletions(-)'));

	const r = await runPrechecks(facts, discovery, scripted(script), clock);
	assert.equal(r.hardErrors, 0); // the unknown-revision negatives are EXPECTED
	const header = r.block.split("\n").slice(0, 5);
	assert.deepEqual(header, [
		"Clock: Wed Nov 18 17:26:29 UTC 2026 · 2026-11-18 17:26:29",
		"Git repos checked:",
		`- ${DEV}`,
		`- ${EXT}`,
		`- ${W}`,
	]);
	assert.ok(r.block.includes("- commit a1b2c3d not found in the named repos"));
	assert.ok(!r.block.includes("a1b2c3d not found in " + W)); // no per-hash enumeration
	assert.ok(r.block.includes("- commit 2ad7a8f exists in " + W));
	// positives carry only the hit
	assert.deepEqual(r.positives.commitsFound, [{ hash: "2ad7a8f", repo: W }]);
});

test("header: all hashes found → only repos with hits (no header at all when there are no commit claims)", async () => {
	const facts = [fact("commit", "2ad7a8f")];
	const script = new Map<string, RunResult>();
	script.set(c.status(W), ok(""));
	script.set(c.status(EXT), ok(""));
	script.set(c.status(DEV), ok(""));
	script.set(c.log(DEV, "2ad7a8f"), err("fatal: bad revision '2ad7a8f'", 128));
	script.set(c.log(EXT, "2ad7a8f"), err("fatal: bad revision '2ad7a8f'", 128));
	script.set(c.log(W, "2ad7a8f"), ok('2026-10-28\tCURRENT_TASK.md: v0.0.28 shipped\n\n CURRENT_TASK.md | 6 ++++--\n 1 file changed, 4 insertions(+), 2 deletions(-)'));
	const r = await runPrechecks(facts, discovery, scripted(script), clock);
	assert.ok(r.block.includes("Git repos checked:\n- " + W));
	assert.ok(!r.block.includes(EXT) && !r.block.includes(DEV));

	// no commit claims → no header, even with valid repos around
	const r2 = await runPrechecks([fact("file", "CURRENT_TASK.md")], discovery, scripted(new Map([
		[c.status(W), ok("")],
		[c.status(EXT), ok("")],
		[c.status(DEV), ok("")],
		[c.ls(W + "/CURRENT_TASK.md"), ok("CURRENT_TASK.md")],
	])), clock);
	assert.ok(!r2.block.includes("Git repos checked:"));
	assert.ok(r2.block.includes("- file CURRENT_TASK.md exists at " + W + "/CURRENT_TASK.md"));
});

/* ── file checks ─────────────────────────────────────────────────────────── */

test("files: not-found wording, multiple matches listed without extract", async () => {
	const facts = [fact("file", "tmp/scratch/foo.log"), fact("file", "src/x.ts")];
	const script = new Map<string, RunResult>();
	script.set(c.status(W), ok(""));
	script.set(c.status(EXT), ok(""));
	script.set(c.status(DEV), ok(""));
	script.set(c.probe([W + "/tmp/scratch/foo.log", DEV + "/tmp/scratch/foo.log", EXT + "/tmp/scratch/foo.log"]), ok(""));
	// src/x.ts hits in TWO roots (the file index has EXT/src/x.ts; the claim is relative →
	// the index wins only on an exact abs match, so this exercises the probe path)
	script.set(c.probe([W + "/src/x.ts", DEV + "/src/x.ts", EXT + "/src/x.ts"]), ok("HIT /workspace/src/x.ts\nHIT /workspace/pi-agent/extensions/pi-self-aware-memory/src/x.ts"));

	const r = await runPrechecks(facts, discovery, scripted(script), clock);
	assert.ok(r.block.includes("- 1 file could not cheaply be found (checked: workspace root, known repos incl. file index): tmp/scratch/foo.log"), r.block);
	assert.ok(r.block.includes("- file src/x.ts exists at /workspace/src/x.ts and /workspace/pi-agent/extensions/pi-self-aware-memory/src/x.ts"));
	// both roots attributed in the positives
	const x = r.positives.filesFound.find((f) => f.claim === "src/x.ts");
	assert.ok(x && x.paths.length === 2);
	assert.ok(r.positives.reposUsed.includes(W) && r.positives.reposUsed.includes(EXT));
});

/* ── file:line windows and file:range sizes ──────────────────────────────── */

test("file-line: ±5 verbatim window in a fence; oversize → byte warning; ambiguous → no window", async () => {
	const lineFact = (value: string) => fact("file-line", value);
	const body = "line11\nline12\nline13\nline14\nline15\nline16\nline17\nline18\nline19\nline20\nline21";
	const big = Array.from({ length: 60 }, (_, i) => "x".repeat(60) + " line" + i).join("\n");

	const script = new Map<string, RunResult>();
	script.set(c.status(W), ok(""));
	script.set(c.status(EXT), ok(""));
	script.set(c.status(DEV), ok(""));
	script.set(c.ls(EXT + "/src/x.ts"), ok("src/x.ts"));
	script.set(c.sed("11,21", EXT + "/src/x.ts"), ok(body));
	const r = await runPrechecks([lineFact(EXT + "/src/x.ts:16")], { ...discovery, files: [{ absPath: EXT + "/src/x.ts", lastTool: "edit", lastEntryIndex: 1 }] }, scripted(script), clock);
	const expectedWindow = [
		"- file /workspace/pi-agent/extensions/pi-self-aware-memory/src/x.ts:16",
		"```",
		...body.split("\n"),
		"```",
	].join("\n");
	assert.ok(r.block.includes(expectedWindow), "verbatim fenced window");

	// oversize window → the byte warning instead of content
	const script2 = new Map<string, RunResult>();
	script2.set(c.status(W), ok(""));
	script2.set(c.status(EXT), ok(""));
	script2.set(c.status(DEV), ok(""));
	script2.set(c.ls(EXT + "/src/x.ts"), ok("src/x.ts"));
	script2.set(c.sed("1,11", EXT + "/src/x.ts"), ok(big));
	const r2 = await runPrechecks([lineFact(EXT + "/src/x.ts:6")], { ...discovery, files: [{ absPath: EXT + "/src/x.ts", lastTool: "edit", lastEntryIndex: 1 }] }, scripted(script2), clock);
	const bytes = Buffer.byteLength(big, "utf8");
	assert.ok(r2.block.includes(`- file /workspace/pi-agent/extensions/pi-self-aware-memory/src/x.ts:6 — surrounding lines 1-11 contain ${bytes} bytes`));
	assert.ok(!r2.block.includes("```"));

	// ambiguous (two hits) → no window
	const script3 = new Map<string, RunResult>();
	script3.set(c.status(W), ok(""));
	script3.set(c.status(EXT), ok(""));
	script3.set(c.status(DEV), ok(""));
	script3.set(c.probe([W + "/src/x.ts", DEV + "/src/x.ts", EXT + "/src/x.ts"]), ok("HIT /workspace/src/x.ts\nHIT /workspace/pi-agent/extensions/pi-self-aware-memory/src/x.ts"));
	const r3 = await runPrechecks([lineFact("src/x.ts:16")], discovery, scripted(script3), clock);
	assert.ok(r3.block.includes("- file src/x.ts:16 — no cheap result (ambiguous: /workspace/src/x.ts, /workspace/pi-agent/extensions/pi-self-aware-memory/src/x.ts)"));
});

test("file-range: size-only line (no content)", async () => {
	const script = new Map<string, RunResult>();
	script.set(c.status(W), ok(""));
	script.set(c.status(EXT), ok(""));
	script.set(c.status(DEV), ok(""));
	script.set(c.ls(EXT + "/src/x.ts"), ok("src/x.ts"));
	script.set(`sed -n '10,20p' ${q(EXT + "/src/x.ts")} | wc -c 2>&1; printf '\\nEXIT:%s\\n' "$?"`, ok("7361"));
	const r = await runPrechecks([fact("file-range", EXT + "/src/x.ts:10-20")], { ...discovery, files: [{ absPath: EXT + "/src/x.ts", lastTool: "edit", lastEntryIndex: 1 }] }, scripted(script), clock);
	assert.ok(r.block.includes("- file /workspace/pi-agent/extensions/pi-self-aware-memory/src/x.ts:10-20 — contains 7361 bytes"));
	assert.ok(!r.block.includes("```"));
});

/* ── validity pre-filter + circuit breaker ───────────────────────────────── */

test("v0.0.59 validity: ONE batched rev-parse over all candidates; non-repos print nothing and are discarded (no hard error); a runner-level failure of the batch is one hard error", async () => {
	const facts = [fact("commit", "a1b2c3d")];
	const script = new Map<string, RunResult>();
	// only EXT answers with a root; DEV and W print nothing (not repos / inaccessible)
	script.set(c.validate([DEV, EXT, W]), ok(EXT));
	script.set(c.log(EXT, "a1b2c3d"), err("fatal: bad revision 'a1b2c3d'", 128));
	const r = await runPrechecks(facts, discovery, scripted(script), clock);
	assert.equal(r.hardErrors, 0, "a candidate that is no repo is an expected outcome");
	assert.ok(r.block.includes("- commit a1b2c3d not found in the named repos"));
	const blockLines = r.block.split("\n");
	assert.ok(blockLines.includes(`- ${EXT}`));
	assert.ok(!blockLines.includes(`- ${W}`) && !blockLines.includes(`- ${DEV}`));
	assert.deepEqual(r.positives.commitsFound, []);

	// the whole batch blocked ⇒ one hard error, no repos, the commit check never ran (stays silent)
	const script2 = new Map<string, RunResult>([[c.validate([DEV, EXT, W]), toolErr("blocked by hook")]]);
	const r2 = await runPrechecks(facts, discovery, scripted(script2), clock);
	assert.equal(r2.hardErrors, 1);
	assert.equal(r2.commands, 1);
	assert.ok(!r2.block.includes("a1b2c3d"), r2.block);
});

test("v0.0.59 validity: candidates are deduped on the repo root — a subdirectory and its repo are searched once", async () => {
	const disc: Discovery = {
		repos: [
			{ path: "/r/src", lastEntryIndex: 3, evidence: "cd /r/src && rg x" },
			{ path: "/r", lastEntryIndex: 2, evidence: "cd /r && sed -n 1p a" },
			{ path: "/r/ggml", lastEntryIndex: 1, evidence: "cd /r/ggml && ls" },
		],
		files: [],
		cdDirs: [],
		cwd: W,
		scanStart: 0,
	};
	const script = new Map<string, RunResult>();
	script.set(c.validate(["/r/src", "/r", "/r/ggml"]), ok("/r\n/r\n/r"));
	script.set(c.log("/r", "a1b2c3d"), ok("2026-12-01\tfix\n 1 file changed, 1 insertion(+)"));
	const r = await runPrechecks([fact("commit", "a1b2c3d")], disc, scripted(script), clock);
	assert.ok(r.block.includes("- commit a1b2c3d exists in /r"), r.block);
	assert.equal(r.commands, 2, "one validation + one log (the root is searched once)");
});

test("circuit breaker: a runner-level failure on a file check is a hard error (and the check degrades, no throw)", async () => {
	const facts = [fact("file", "src/x.ts")];
	const script = new Map<string, RunResult>();
	script.set(c.status(W), ok(""));
	script.set(c.status(EXT), ok(""));
	script.set(c.status(DEV), ok(""));
	script.set(c.probe([W + "/src/x.ts", DEV + "/src/x.ts", EXT + "/src/x.ts"]), toolErr("blocked by hook"));
	const r = await runPrechecks(facts, discovery, scripted(script), clock);
	assert.equal(r.hardErrors, 1);
	assert.ok(r.block.includes("- 1 file could not cheaply be found (checked: workspace root, known repos incl. file index): src/x.ts"), r.block);
});

/* ── clock fallback + flat-line types ────────────────────────────────────── */

test("clock: not injected → the two date commands are run and both formats rendered", async () => {
	const script = new Map<string, RunResult>();
	script.set(c.date, ok("Thu Jan 1 00:00:00 UTC 2026\n2026-01-01 00:00:00"));
	script.set(c.status(W), ok(""));
	script.set(c.status(EXT), ok(""));
	script.set(c.status(DEV), ok(""));
	const r = await runPrechecks([], discovery, scripted(script));
	assert.ok(r.block.startsWith("Clock: Thu Jan 1 00:00:00 UTC 2026 · 2026-01-01 00:00:00"));
});

test("v0.0.59 candidates: every claim the pre-check cannot cheaply check collapses into ONE candidates line (values listed, disclaimer); unit refs without a ledger lookup are dropped", async () => {
	const facts = [
		fact("gate", "GATE: PASS"),
		fact("exit-code", "0"),
		fact("size", "10.3 KB"),
		fact("sam-id", "67d628bd2a7a"),
		fact("session-id", "01a12345"),
		fact("unit-ref", "u8"),
		fact("line-approx", "~1200"),
		fact("bare-line", ":1135"),
		fact("date", "2026-11-18"),
	];
	const script = new Map<string, RunResult>();
	script.set(c.status(W), ok(""));
	script.set(c.status(EXT), ok(""));
	script.set(c.status(DEV), ok(""));
	const r = await runPrechecks(facts, discovery, scripted(script), clock);
	const lines = r.block.split("\n");
	assert.deepEqual(lines.slice(1), [
		"- further candidates detected, not cheaply checkable: dates 2026-11-18; exit codes 0; gates GATE: PASS; sizes 10.3 KB; session ids 01a12345; sam ids 67d628bd2a7a; line refs ~1200, :1135 — likely partly false positives (e.g. code or log extracts); no verification work is needed for any you know to be false positives",
	]);
	assert.ok(!r.block.includes("no cheap result"), "no per-claim no-result lines any more");
	assert.ok(!r.block.includes("u8"), "an unresolved unit ref is dropped");
	assert.ok(!lines.includes("Git repos checked:"));
});

test("v0.0.59 candidates: at most 5 values per category, then `+N more`; duplicates collapse", async () => {
	const facts = ["1.0.0", "1.0.1", "1.0.2", "1.0.3", "1.0.4", "1.0.5", "1.0.6", "1.0.0"].map((v) => fact("version", v));
	const r = await runPrechecks(facts, oneRepo(W), scripted(new Map([[c.status(W), ok("")]])), clock);
	assert.ok(r.block.includes("versions 1.0.0, 1.0.1, 1.0.2, 1.0.3, 1.0.4 +2 more — likely partly"), r.block);
});

// 2026-11-19 (leading-slash fix): an absolute claim is tested as the literal
// path first; on a miss it falls back to the de-slashified relative reading.
// One entry per claim either way (absolute wins when both could hit).
test("files: absolute claims — literal path first, relative fallback, one entry per claim", async () => {
	const facts = [
		fact("file", W + "/src/precheck-run.ts"), // absolute: the literal path hits
		fact("file", "/pi-agent/README.md"), // absolute miss → the de-slashified relative hits at the root
		fact("file", "/definitely/missing.ts"), // both miss → one no-result line
	];
	const script = new Map<string, RunResult>();
	script.set(c.status(W), ok(""));
	script.set(c.status(EXT), ok(""));
	script.set(c.status(DEV), ok(""));
	// 1) absolute hit: the literal ls answers
	script.set(c.ls(W + "/src/precheck-run.ts"), ok("precheck-run.ts"));
	// 2) absolute miss (ls: expected negative), then the root probe hits once
	script.set(c.ls("/pi-agent/README.md"), err("ls: cannot access '/pi-agent/README.md': No such file or directory", 2));
	script.set(c.probe([W + "/pi-agent/README.md", DEV + "/pi-agent/README.md", EXT + "/pi-agent/README.md"]), ok("HIT /workspace/pi-agent/README.md"));
	// 3) absolute miss, probe misses everywhere (all-miss exits 0 by design)
	script.set(c.ls("/definitely/missing.ts"), err("ls: cannot access '/definitely/missing.ts': No such file or directory", 2));
	script.set(c.probe([W + "/definitely/missing.ts", DEV + "/definitely/missing.ts", EXT + "/definitely/missing.ts"]), ok(""));

	const r = await runPrechecks(facts, discovery, scripted(script), clock);
	// one entry per claim, the claim shown as written, the hit resolved
	assert.ok(r.block.includes(`- file ${W}/src/precheck-run.ts exists at ${W}/src/precheck-run.ts`));
	assert.ok(r.block.includes("- file /pi-agent/README.md exists at " + W + "/pi-agent/README.md"));
	assert.ok(r.block.includes("- 1 file could not cheaply be found (checked: workspace root, known repos incl. file index): /definitely/missing.ts"), r.block);
	// positives carry only actual hits
	assert.deepEqual(r.positives.filesFound, [
		{ claim: W + "/src/precheck-run.ts", paths: [W + "/src/precheck-run.ts"] },
		{ claim: "/pi-agent/README.md", paths: [W + "/pi-agent/README.md"] },
	]);
	// the ls negatives are expected, not hard errors (the breaker must not trip)
	assert.equal(r.hardErrors, 0);
});

/* ── v0.0.57 (2026-12-03, Paul): pre-check correctness — `~` paths are
     checked raw AND expanded; the parser's commit notes are honoured (sam-id
     → ledger, positive-only; session-id → skipped; ambiguous → silent miss);
     a hard-errored commit check renders nothing ───────────────────────── */

const HOME = "/home/u";
const noteFact = (type: string, value: string, note: string): ParsedFact => ({ type, value, spec: "", at: 0, note });
const oneRepo = (path: string): Discovery => ({ repos: [{ path, lastEntryIndex: 1, evidence: "cd " + path }], files: [], cdDirs: [], cwd: W, scanStart: 0 });

test("v0.0.57 tilde: a `~/…` repo is validated raw first, then expanded — the expanded one is used", async () => {
	const script = new Map<string, RunResult>();
	script.set(c.status("~/proj"), err("fatal: cannot change to '~/proj': No such file or directory", 128));
	script.set(c.status(HOME + "/proj"), ok(""));
	script.set(c.log(HOME + "/proj", "a1b2c3d"), ok("2026-12-01\tfix x\n 1 file changed, 2 insertions(+)"));
	const r = await runPrechecks([fact("commit", "a1b2c3d")], oneRepo("~/proj"), scripted(script), clock, { home: HOME });
	assert.ok(r.block.includes(`- commit a1b2c3d exists in ${HOME}/proj`), r.block);
	assert.equal(r.hardErrors, 0);
});

test("v0.0.57 tilde: a `~/…` file claim is checked raw AND expanded before the relative probe", async () => {
	const script = new Map<string, RunResult>();
	script.set(c.status(W), ok(""));
	script.set(c.ls("~/notes/x.md"), err("ls: cannot access '~/notes/x.md': No such file or directory", 2));
	script.set(c.ls(HOME + "/notes/x.md"), ok(HOME + "/notes/x.md"));
	const r = await runPrechecks([fact("file", "~/notes/x.md")], oneRepo(W), scripted(script), clock, { home: HOME });
	assert.ok(r.block.includes(`- file ~/notes/x.md exists at ${HOME}/notes/x.md`), r.block);
	assert.equal(r.negatives, 0);
});

test("v0.0.57 notes: a commit token noted sam-id resolves against the SAM ledger (positive line, no git call)", async () => {
	const script = new Map<string, RunResult>();
	script.set(c.status(W), ok(""));
	const r = await runPrechecks([noteFact("commit", "a1b2c3d4e5f6", "sam-id")], oneRepo(W), scripted(script), clock, {
		samIdLookup: (id) => (id === "a1b2c3d4e5f6" ? 12 : undefined),
	});
	assert.ok(r.block.includes("- sam id a1b2c3d4e5f6 resolves to unit u12 (SAM ledger)"), r.block);
	assert.equal(r.negatives, 0);
	assert.ok(!r.block.includes("Git repos checked:"));
});

test("v0.0.57 notes: a sam-id the ledger does not know falls back to git — a miss is silent (no line, no negative)", async () => {
	const script = new Map<string, RunResult>();
	script.set(c.status(W), ok(""));
	script.set(c.log(W, "a1b2c3d4e5f6"), err("fatal: bad revision 'a1b2c3d4e5f6'", 128));
	const r = await runPrechecks([noteFact("commit", "a1b2c3d4e5f6", "sam-id")], oneRepo(W), scripted(script), clock, { samIdLookup: () => undefined });
	assert.ok(!r.block.includes("a1b2c3d4e5f6"), r.block);
	assert.ok(!r.block.includes("Git repos checked:"));
	assert.equal(r.negatives, 0);
});

test("v0.0.57 notes: a commit token noted session-id is never checked with git (the neutral session-id line)", async () => {
	const script = new Map<string, RunResult>();
	script.set(c.status(W), ok(""));
	const r = await runPrechecks([noteFact("commit", "01a2b3c4", "session-id")], oneRepo(W), scripted(script), clock);
	assert.ok(r.block.includes("session ids 01a2b3c4"), r.block); // v0.0.59: now inside the candidates line
	assert.equal(r.negatives, 0);
});

test("v0.0.57 notes: ambiguous tokens (ambiguous-digit / commit?) report a hit, a miss stays silent", async () => {
	const script = new Map<string, RunResult>();
	script.set(c.status(W), ok(""));
	script.set(c.log(W, "1234567"), err("fatal: bad revision '1234567'", 128));
	script.set(c.log(W, "abcdef1"), ok("2026-12-01\tfeat y\n 2 files changed, 3 insertions(+), 1 deletion(-)"));
	const r = await runPrechecks(
		[noteFact("commit", "1234567", "ambiguous-digit"), noteFact("commit", "abcdef1", "commit?")],
		oneRepo(W),
		scripted(script),
		clock,
	);
	assert.ok(r.block.includes(`- commit abcdef1 exists in ${W}`), r.block);
	assert.ok(!r.block.includes("1234567"), r.block);
	assert.equal(r.negatives, 0);
	assert.deepEqual(r.positives.commitsFound, [{ hash: "abcdef1", repo: W }]);
});

test("v0.0.57 hard error: a commit check that never ran renders nothing (no negative) — the breaker still counts it", async () => {
	const script = new Map<string, RunResult>();
	script.set(c.status(W), ok(""));
	script.set(c.log(W, "a1b2c3d"), toolErr("blocked by hook"));
	const r = await runPrechecks([fact("commit", "a1b2c3d")], oneRepo(W), scripted(script), clock);
	assert.ok(!r.block.includes("a1b2c3d"), r.block);
	assert.ok(!r.block.includes("Git repos checked:"));
	assert.equal(r.negatives, 0);
	assert.equal(r.hardErrors, 1);
});

test("v0.0.57 sam-id facts: with a ledger lookup, a hit is a positive line and a miss is silent", async () => {
	const script = new Map<string, RunResult>();
	script.set(c.status(W), ok(""));
	const r = await runPrechecks([fact("sam-id", "aaaaaaaaaaaa"), fact("sam-id", "bbbbbbbbbbbb")], oneRepo(W), scripted(script), clock, {
		samIdLookup: (id) => (id === "aaaaaaaaaaaa" ? 3 : undefined),
	});
	assert.ok(r.block.includes("- sam id aaaaaaaaaaaa resolves to unit u3 (SAM ledger)"), r.block);
	assert.ok(!r.block.includes("bbbbbbbbbbbb"), r.block);
});

/* ── v0.0.59 (2026-12-04, Paul): pre-check noise + the file index lookup —
     facts are filtered after parsing, before searching (dedupe, the more
     detailed fact owns the less detailed one, line refs are no test counts);
     names the direct probe misses are looked up in each repo's file index
     with ONE `git ls-files` per repo; the misses fold into one line ────── */

const factAt = (type: string, value: string, at: number): ParsedFact => ({ type, value, spec: "", at });
const R = "/w/repo";

test("v0.0.59 index lookup: a bare name the direct probe misses is found in the repo's file index (one hit ⇒ exists at the full path)", async () => {
	const script = new Map<string, RunResult>();
	script.set(c.validate([R, W]), ok(R));
	script.set(c.probe([W + "/models.h", R + "/models.h"]), ok(""));
	script.set(c.lsFiles(R, ["models.h"]), ok("src/models/models.h"));
	const disc: Discovery = { repos: [{ path: R, lastEntryIndex: 2, evidence: "cd " + R }, { path: W, lastEntryIndex: 1, evidence: "session cwd" }], files: [], cdDirs: [], cwd: W, scanStart: 0 };
	const r = await runPrechecks([fact("file", "models.h")], disc, scripted(script), clock);
	assert.ok(r.block.includes(`- file models.h exists at ${R}/src/models/models.h`), r.block);
	assert.equal(r.negatives, 0);
	assert.deepEqual(r.positives.filesFound, [{ claim: "models.h", paths: [`${R}/src/models/models.h`] }]);
	assert.deepEqual(r.positives.reposUsed, [R]);
});

test("v0.0.59 index lookup: several hits for a bare name ⇒ listed, at most 3 shown", async () => {
	const script = new Map<string, RunResult>();
	script.set(c.validate([R]), ok(R));
	script.set(c.probe([W + "/common.cuh", R + "/common.cuh"]), ok(""));
	script.set(c.lsFiles(R, ["common.cuh"]), ok("a/common.cuh\nb/common.cuh\nc/common.cuh\nd/common.cuh"));
	const r = await runPrechecks([fact("file", "common.cuh")], oneRepo(R), scripted(script), clock);
	assert.ok(r.block.includes(`- file common.cuh exists at ${R}/a/common.cuh and ${R}/b/common.cuh and ${R}/c/common.cuh (+1 more)`), r.block);
});

test("v0.0.59 index lookup: a path with directories counts only on a hit that ENDS with that path — a same-named file elsewhere is a miss", async () => {
	const script = new Map<string, RunResult>();
	script.set(c.validate([R]), ok(R));
	script.set(c.probe([W + "/ggml/src/ggml.c", R + "/ggml/src/ggml.c"]), ok(""));
	script.set(c.probe([W + "/src/llama.cpp", R + "/src/llama.cpp"]), ok(""));
	script.set(c.lsFiles(R, ["ggml.c", "llama.cpp"]), ok("vendor/ggml/src/ggml.c\nexamples/llama.cpp"));
	const r = await runPrechecks([fact("file", "ggml/src/ggml.c"), fact("file", "src/llama.cpp")], oneRepo(R), scripted(script), clock);
	assert.ok(r.block.includes(`- file ggml/src/ggml.c exists at ${R}/vendor/ggml/src/ggml.c`), r.block);
	assert.ok(r.block.includes("- 1 file could not cheaply be found (checked: workspace root, known repos incl. file index): src/llama.cpp"), r.block);
	assert.equal(r.negatives, 1);
});

test("v0.0.59 index lookup: ONE ls-files call per repo carries every name still missing; nothing is looked up when the probe found everything", async () => {
	const seen: string[] = [];
	const script = new Map<string, RunResult>();
	script.set(c.validate([R, "/w/two"]), ok(R + "\n/w/two"));
	for (const n of ["a.h", "b.cpp", "c.py"]) script.set(c.probe([W + "/" + n, R + "/" + n, "/w/two/" + n]), ok(""));
	script.set(c.lsFiles(R, ["a.h", "b.cpp", "c.py"]), ok("x/a.h"));
	script.set(c.lsFiles("/w/two", ["a.h", "b.cpp", "c.py"]), ok("y/b.cpp"));
	const base = scripted(script);
	const disc: Discovery = { repos: [{ path: R, lastEntryIndex: 2, evidence: "" }, { path: "/w/two", lastEntryIndex: 1, evidence: "" }], files: [], cdDirs: [], cwd: W, scanStart: 0 };
	const r = await runPrechecks(["a.h", "b.cpp", "c.py"].map((n) => fact("file", n)), disc, async (cmd) => (seen.push(cmd), base(cmd)), clock);
	assert.equal(seen.filter((x) => x.includes(" ls-files ")).length, 2, "one index lookup per repo root");
	assert.ok(r.block.includes(`- file a.h exists at ${R}/x/a.h`));
	assert.ok(r.block.includes("- file b.cpp exists at /w/two/y/b.cpp"));
	assert.ok(r.block.includes("- 1 file could not cheaply be found (checked: workspace root, known repos incl. file index): c.py"), r.block);
});

test("v0.0.59 index lookup: a file-line claim with a bare name resolves through the index and gets its window", async () => {
	const script = new Map<string, RunResult>();
	script.set(c.validate([R]), ok(R));
	script.set(c.probe([W + "/llama-arch.cpp", R + "/llama-arch.cpp"]), ok(""));
	script.set(c.lsFiles(R, ["llama-arch.cpp"]), ok("src/llama-arch.cpp"));
	script.set(c.sed("793,803", R + "/src/llama-arch.cpp"), ok("x"));
	const r = await runPrechecks([fact("file-line", "llama-arch.cpp:798")], oneRepo(R), scripted(script), clock);
	assert.ok(r.block.includes("- file llama-arch.cpp:798\n```\nx\n```"), r.block);
});

test("v0.0.59 filter: exact duplicate facts render once; `file X` is owned by `file X:N` (the window implies existence)", async () => {
	const script = new Map<string, RunResult>();
	script.set(c.validate([R]), ok(R));
	script.set(c.probe([W + "/src/a.ts", R + "/src/a.ts"]), ok(`HIT ${R}/src/a.ts`));
	script.set(c.probe([W + "/b.ts", R + "/b.ts"]), ok(`HIT ${R}/b.ts`));
	script.set(c.sed("5,15", R + "/src/a.ts"), ok("y"));
	const r = await runPrechecks(
		[factAt("file", "b.ts", 0), factAt("file", "b.ts", 20), factAt("file", "src/a.ts", 40), factAt("file-line", "src/a.ts:10", 60)],
		oneRepo(R),
		scripted(script),
		clock,
	);
	const lines = r.block.split("\n");
	assert.equal(lines.filter((l) => l.startsWith("- file b.ts")).length, 1, r.block);
	assert.ok(!lines.includes(`- file src/a.ts exists at ${R}/src/a.ts`), "the plain existence line is owned by the window");
	assert.ok(lines.includes("- file src/a.ts:10"), r.block);
});

test("v0.0.59 filter: a test count at a line-ref position (`x.cpp:89/90/126/132`) is no test count — dropped; a real one is dropped too unless a log is named", async () => {
	const script = new Map<string, RunResult>([[c.validate([R]), ok(R)]]);
	script.set(c.probe([W + "/x.cpp", R + "/x.cpp"]), ok(""));
	// "x.cpp:89/90/126/132": the file-line fact covers "89"; "89/90" starts inside it; "126/132" chains on
	const lineRef = [factAt("file-line", "x.cpp:89", 10), factAt("testcount", "89/90", 16), factAt("testcount", "126/132", 22)];
	const r = await runPrechecks([...lineRef, factAt("testcount", "9/9", 60)], oneRepo(R), scripted(script), clock);
	assert.ok(!r.block.includes("89/90") && !r.block.includes("126/132") && !r.block.includes("9/9"), r.block);
	// with a named log, the real count becomes a candidate (the line-ref ones stay dropped)
	script.set(c.probe([W + "/gate.log", R + "/gate.log"]), ok(`HIT ${R}/gate.log`));
	const r2 = await runPrechecks([...lineRef, factAt("testcount", "9/9", 60), factAt("file", "gate.log", 70)], oneRepo(R), scripted(script), clock);
	assert.ok(r2.block.includes("test counts 9/9"), r2.block);
	assert.ok(!r2.block.includes("89/90"), r2.block);
});

test("v0.0.59 unit refs: resolved from the SAM ledger, positive-only", async () => {
	const r = await runPrechecks([fact("unit-ref", "u6"), fact("unit-ref", "u99")], oneRepo(W), scripted(new Map([[c.status(W), ok("")]])), clock, {
		unitLookup: (n) => (n === 6 ? "settled PLAUSIBLE (retrieval id 98b7321e5cb6)" : undefined),
	});
	assert.ok(r.block.includes("- unit u6: settled PLAUSIBLE (retrieval id 98b7321e5cb6) (SAM ledger)"), r.block);
	assert.ok(!r.block.includes("u99"), r.block);
});

test("v0.0.64 misses line: stub order, the first 3 names, then one sentence for the rest; file-line/range misses join it by their claim", async () => {
	const names = Array.from({ length: 12 }, (_, i) => `f${i}.c`);
	const script = new Map<string, RunResult>([[c.validate([R]), ok(R)]]);
	for (const n of names) script.set(c.probe([W + "/" + n, R + "/" + n]), ok(""));
	const facts = [...names.slice(0, 11).map((n, i) => factAt("file", n, i * 10)), factAt("file-line", "f11.c:5", 200)];
	const r = await runPrechecks(facts, oneRepo(R), scripted(script), clock);
	assert.ok(
		r.block.includes("- 12 files could not cheaply be found (checked: workspace root, known repos incl. file index): f0.c, f1.c, f2.c \u2014 9 more files could not be cheaply found"),
		r.block,
	);
	assert.equal(r.negatives, 11, "negatives keep their meaning: refuted existence claims (the line ref was never an existence claim)");
});

test("v0.0.64 misses line: 3 or fewer names — all listed, no overflow sentence", async () => {
	const script = new Map<string, RunResult>([[c.validate([R]), ok(R)]]);
	for (const n of ["a.c", "b.c", "c.c"]) script.set(c.probe([W + "/" + n, R + "/" + n]), ok(""));
	const r = await runPrechecks(["a.c", "b.c", "c.c"].map((n, i) => factAt("file", n, i * 10)), oneRepo(R), scripted(script), clock);
	assert.ok(r.block.includes("- 3 files could not cheaply be found (checked: workspace root, known repos incl. file index): a.c, b.c, c.c"), r.block);
	assert.ok(!r.block.includes("more files could not be cheaply found"), r.block);
});

test("v0.0.64 cd dirs: relative claims are probed under `cd` dirs too (plain directories included); the scope line names them", async () => {
	const CD = "/plain/scratch";
	const disc: Discovery = { repos: [{ path: R, lastEntryIndex: 1, evidence: "" }], files: [], cdDirs: [CD], cwd: W, scanStart: 0 };
	const script = new Map<string, RunResult>([[c.validate([R]), ok(R)]]);
	script.set(c.probe([W + "/scratch-notes.txt", R + "/scratch-notes.txt", CD + "/scratch-notes.txt"]), ok(`HIT ${CD}/scratch-notes.txt`));
	script.set(c.probe([W + "/missing.txt", R + "/missing.txt", CD + "/missing.txt"]), ok(""));
	const r = await runPrechecks([fact("file", "scratch-notes.txt"), fact("file", "missing.txt")], disc, scripted(script), clock);
	assert.ok(r.block.includes(`- file scratch-notes.txt exists at ${CD}/scratch-notes.txt`), r.block);
	assert.ok(r.block.includes("- 1 file could not cheaply be found (checked: workspace root, known repos incl. file index, cd dirs): missing.txt"), r.block);
	assert.equal(r.negatives, 1);
});
