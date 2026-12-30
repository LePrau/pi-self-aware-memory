/**
 * v0.0.62 — /sam cleanup: tombstone age selection + reporting (pure core).
 *
 * Tombstones are the raw spans SAM banks at fold time —
 * `<sessionDir>/sam-tombstones/tombstone-<foldId>.jsonl`. Their only consumers
 * are sam_retrieve / re-audit / human review, so their value decays with age
 * and with the liveness of the unit that owns them. The dialog (index.ts)
 * asks for an age range, shows the exact selection, and deletes on confirm.
 *
 * This file is total and side-effect free: file I/O, the ledger lookups
 * (which folds are referenced by live units) and the dialog all live in the
 * index.ts wiring.
 *
 * Run: node --test test/cleanup.test.ts
 */

/** One tombstone file on disk (the scan is readdir+stat — zero content reads). */
export interface TombstoneFile {
	/** the on-disk name, `tombstone-<foldId>.jsonl` */
	name: string;
	/** pi's fold id — the file's name minus the prefix/suffix */
	foldId: string;
	bytes: number;
	mtimeMs: number;
}

/** A parsed age choice. `all: true` ignores live references entirely. */
export interface CleanupSelection {
	/** minimum age in days (0 for "all") */
	days: number;
	/** true for the "all tombstones" option */
	all: boolean;
}

export type CleanupAgeParse = CleanupSelection | { error: string };

const ONE_DAY_MS = 86_400_000;

/**
 * Parse a user-supplied age spec for the cleanup dialogue:
 * - `all` / `everything` / `*` → { days: 0, all: true }
 * - `14d` → 14 days · `120h` → 5 days · `14` → 14 days (bare = days)
 * - `2w` → 14 days
 * Anything else, or an age below the 1-day floor, is an error.
 */
export function parseCleanupAge(spec: string): CleanupAgeParse {
	const s = spec.trim().toLowerCase();
	if (s === "" ) return { error: "empty" };
	if (s === "all" || s === "everything" || s === "*") return { days: 0, all: true };
	const m = /^(\d+(?:\.\d+)?)\s*(d|h|w)?$/u.exec(s);
	if (m === null) return { error: `unrecognized age '${spec}' — use e.g. 14d, 120h, 2w, bare days, or all` };
	const n = Number(m[1]);
	const unit = m[2] ?? "d";
	const days = unit === "h" ? n / 24 : unit === "w" ? n * 7 : n;
	if (!Number.isFinite(days) || days < 1) return { error: `age '${spec}' is below the 1-day floor` };
	return { days, all: false };
}

/**
 * Map a dialogue option label to its selection. The preset labels are
 * "<N>d, unreferenced by live units" and "all tombstones" — parse the
 * LEADING digits only. (The v0.0.62 dialogue used `Number(label.slice(0, 2))`,
 * which is correct for two-digit ages but NaN for "7d" — `Number("7d")` —
 * making the 7d preset silently match nothing.)
 */
export function cleanupSelectionForOption(choice: string): CleanupSelection | undefined {
	if (choice.startsWith("all")) return { days: 0, all: true };
	const m = /^(\d+)d\b/u.exec(choice);
	if (m === null) return undefined;
	return { days: Number(m[1]), all: false };
}

/** The fold id carried in a tombstone file name (undefined if not one). */
export function foldIdOfTombstoneName(name: string): string | undefined {
	const m = /^tombstone-(.+)\.jsonl$/u.exec(name);
	return m === null ? undefined : m[1];
}

/** Age buckets for the report (mutually exclusive, cover everything). */
export const CLEANUP_BUCKETS: readonly { label: string; minDays: number; maxDays: number }[] = [
	{ label: "< 7 d", minDays: 0, maxDays: 7 },
	{ label: "7–14 d", minDays: 7, maxDays: 14 },
	{ label: "14–30 d", minDays: 14, maxDays: 30 },
	{ label: "30–90 d", minDays: 30, maxDays: 90 },
	{ label: "> 90 d", minDays: 90, maxDays: Infinity },
];

export interface CleanupReport {
	count: number;
	totalBytes: number;
	oldestDays: number | null;
	newestDays: number | null;
	buckets: { label: string; count: number; bytes: number }[];
}

/** The scan summary (count, bytes, oldest age, age buckets). `now` injected for testability. */
export function buildCleanupReport(files: readonly TombstoneFile[], now: number): CleanupReport {
	let totalBytes = 0;
	let oldestMs = 0;
	let newestMs = 0;
	const buckets = CLEANUP_BUCKETS.map((b) => ({ label: b.label, count: 0, bytes: 0 }));
	for (const f of files) {
		totalBytes += f.bytes;
		if (oldestMs === 0 || f.mtimeMs < oldestMs) oldestMs = f.mtimeMs;
		if (newestMs === 0 || f.mtimeMs > newestMs) newestMs = f.mtimeMs;
		const ageDays = (now - f.mtimeMs) / ONE_DAY_MS;
		for (let i = 0; i < CLEANUP_BUCKETS.length; i++) {
			const def = CLEANUP_BUCKETS[i];
			if (ageDays >= def.minDays && ageDays < def.maxDays) {
				buckets[i].count += 1;
				buckets[i].bytes += f.bytes;
				break;
			}
		}
	}
	return {
		count: files.length,
		totalBytes,
		oldestDays: files.length === 0 || oldestMs === 0 ? null : (now - oldestMs) / ONE_DAY_MS,
		newestDays: files.length === 0 || newestMs === 0 ? null : (now - newestMs) / ONE_DAY_MS,
		buckets,
	};
}

export interface CleanupSelectionResult {
	toDelete: TombstoneFile[];
	kept: TombstoneFile[];
	/** kept because a live unit still references the fold (only meaningful when !all) */
	keptReferenced: TombstoneFile[];
}

/**
 * The delete selection for a parsed choice.
 * `keepFoldIds`: fold ids still referenced by a LIVE (non-retired, current-session)
 * unit — excluded from every age-based option, included only by `all`.
 * Age options delete exactly: age > days AND fold ∉ keepFoldIds.
 */
export function selectTombstonesForDeletion(
	files: readonly TombstoneFile[],
	selection: CleanupSelection,
	now: number,
	keepFoldIds: ReadonlySet<string>,
): CleanupSelectionResult {
	const toDelete: TombstoneFile[] = [];
	const kept: TombstoneFile[] = [];
	const keptReferenced: TombstoneFile[] = [];
	const cutoff = now - selection.days * ONE_DAY_MS;
	for (const f of files) {
		const referenced = keepFoldIds.has(f.foldId);
		if (selection.all || (f.mtimeMs < cutoff && !referenced)) {
			toDelete.push(f);
		} else {
			kept.push(f);
			if (referenced && !selection.all) keptReferenced.push(f);
		}
	}
	return { toDelete, kept, keptReferenced };
}

/** "31 d" / "3 h" — the age line for reports and confirms. */
export function formatAgeDays(now: number, mtimeMs: number): string {
	const ms = Math.max(0, now - mtimeMs);
	if (ms < ONE_DAY_MS) {
		const h = Math.max(1, Math.round(ms / 3_600_000));
		return `${h} h`;
	}
	return `${Math.round(ms / ONE_DAY_MS)} d`;
}

/** "5.6 GB" / "812 MB" / "54 KB" — human bytes (one decimal above 1 GB). */
export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
	if (bytes < 1024 ** 3) return `${Math.round(bytes / 1024 / 1024)} MB`;
	return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

/** The report block the dialogue prints before asking. */
export function renderCleanupReport(r: CleanupReport, now: number, keptReferencedCount: number, keptReferencedBytes: number): string[] {
	const lines = [
		`sam: cleanup — ${r.count} tombstone(s), ${formatBytes(r.totalBytes)} total`,
		`  oldest: ${r.oldestDays === null ? "(none)" : formatAgeDays(now, now - r.oldestDays * ONE_DAY_MS)} · newest: ${r.newestDays === null ? "(none)" : formatAgeDays(now, now - r.newestDays * ONE_DAY_MS)}`,
	];
	for (const b of r.buckets) {
		if (b.count > 0) lines.push(`  ${b.label}: ${b.count} file(s), ${formatBytes(b.bytes)}`);
	}
	lines.push(
		`  ${keptReferencedCount} referenced by live units (${formatBytes(keptReferencedBytes)}) — offered only by "all"`,
	);
	return lines;
}

/** The confirm message: exact count + bytes + oldest/newest of the delete set. */
export function renderCleanupConfirm(toDelete: readonly TombstoneFile[], now: number): { title: string; message: string } {
	const total = toDelete.reduce((n, f) => n + f.bytes, 0);
	const oldest = toDelete.reduce((m, f) => (m === 0 || f.mtimeMs < m ? f.mtimeMs : m), 0);
	const newest = toDelete.reduce((m, f) => (m === 0 || f.mtimeMs > m ? f.mtimeMs : m), 0);
	return {
		title: `Delete ${toDelete.length} tombstone file(s)?`,
		message:
			`${toDelete.length} file(s), ${formatBytes(total)} — oldest ${formatAgeDays(now, oldest)}, newest ${formatAgeDays(now, newest)}. ` +
			`This is irreversible (the raw spans behind those settlements are gone; their settlement lines survive in the session).`,
	};
}
