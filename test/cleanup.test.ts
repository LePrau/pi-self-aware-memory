/**
 * v0.0.62 — /sam cleanup pure core (src/cleanup.ts).
 * Total and side-effect free; the dialogue + I/O live in the index.ts wiring.
 *
 * Run: node --test test/cleanup.test.ts
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
	parseCleanupAge,
	cleanupSelectionForOption,
	foldIdOfTombstoneName,
	buildCleanupReport,
	selectTombstonesForDeletion,
	formatAgeDays,
	formatBytes,
	renderCleanupReport,
	renderCleanupConfirm,
	type TombstoneFile,
} from "../src/cleanup.ts";

const NOW = 1_767_225_600_000; // a fixed "now" (2026-01-01-ish) — all ages are relative to it
const DAY = 86_400_000;

function tf(name: string, daysOld: number, bytes = 1000): TombstoneFile {
	return { name, foldId: foldIdOfTombstoneName(name) ?? "", bytes, mtimeMs: NOW - daysOld * DAY };
}

test("parseCleanupAge: age specs", () => {
	assert.deepEqual(parseCleanupAge("14d"), { days: 14, all: false });
	assert.deepEqual(parseCleanupAge("14"), { days: 14, all: false });
	assert.deepEqual(parseCleanupAge(" 14d "), { days: 14, all: false });
	assert.deepEqual(parseCleanupAge("120h"), { days: 5, all: false });
	assert.deepEqual(parseCleanupAge("2w"), { days: 14, all: false });
	assert.deepEqual(parseCleanupAge("0.5w"), { days: 3.5, all: false });
	assert.deepEqual(parseCleanupAge("45d"), { days: 45, all: false });
});

test("parseCleanupAge: the 'all' spellings", () => {
	assert.deepEqual(parseCleanupAge("all"), { days: 0, all: true });
	assert.deepEqual(parseCleanupAge("ALL"), { days: 0, all: true });
	assert.deepEqual(parseCleanupAge("everything"), { days: 0, all: true });
	assert.deepEqual(parseCleanupAge("*"), { days: 0, all: true });
});

test("parseCleanupAge: errors — below the 1-day floor and garbage", () => {
	for (const s of ["0", "0d", "12h", "1h", "0.2d", "", "  ", "x", "14x", "d14", "1.2.3d", "1d2h"]) {
		assert.equal(typeof parseCleanupAge(s).error, "string", `expected an error for '${s}'`);
	}
});

test("cleanupSelectionForOption: preset labels (regression: '7d' must not become NaN)", () => {
	// The v0.0.62 dialogue used Number(label.slice(0, 2)) — "7d" → NaN →
	// cutoff NaN → mtimeMs < NaN false for everything → the 7d preset
	// silently matched nothing (measured live 2026-12-29).
	assert.deepEqual(cleanupSelectionForOption("14d, unreferenced by live units (default)"), { days: 14, all: false });
	assert.deepEqual(cleanupSelectionForOption("7d, unreferenced by live units"), { days: 7, all: false });
	assert.deepEqual(cleanupSelectionForOption("30d, unreferenced by live units"), { days: 30, all: false });
	assert.deepEqual(cleanupSelectionForOption("90d, unreferenced by live units"), { days: 90, all: false });
	assert.deepEqual(cleanupSelectionForOption("all tombstones"), { days: 0, all: true });
	assert.equal(cleanupSelectionForOption("custom minimum age…"), undefined);
	assert.equal(cleanupSelectionForOption("garbage"), undefined);
});

test("foldIdOfTombstoneName: the naming contract", () => {
	assert.equal(foldIdOfTombstoneName("tombstone-abc123.jsonl"), "abc123");
	assert.equal(foldIdOfTombstoneName("tombstone-a-b-c.jsonl"), "a-b-c");
	assert.equal(foldIdOfTombstoneName("tombstone.jsonl"), undefined);
	assert.equal(foldIdOfTombstoneName("other-abc123.jsonl"), undefined);
	assert.equal(foldIdOfTombstoneName("tombstone-abc123.jsonl.bak"), undefined);
});

test("buildCleanupReport: counts, bytes, ages, buckets", () => {
	const files = [tf("tombstone-a.jsonl", 1), tf("tombstone-b.jsonl", 8, 2000), tf("tombstone-c.jsonl", 20), tf("tombstone-d.jsonl", 100, 4000)];
	const r = buildCleanupReport(files, NOW);
	assert.equal(r.count, 4);
	assert.equal(r.totalBytes, 8000);
	assert.ok(Math.abs(r.oldestDays! - 100) < 0.001);
	assert.ok(Math.abs(r.newestDays! - 1) < 0.001);
	const by = (label: string) => r.buckets.find((b) => b.label === label)!;
	assert.equal(by("< 7 d").count, 1);
	assert.equal(by("7–14 d").count, 1);
	assert.equal(by("7–14 d").bytes, 2000);
	assert.equal(by("14–30 d").count, 1);
	assert.equal(by("> 90 d").count, 1);
	assert.equal(by("> 90 d").bytes, 4000);
});

test("buildCleanupReport: empty input", () => {
	const r = buildCleanupReport([], NOW);
	assert.equal(r.count, 0);
	assert.equal(r.totalBytes, 0);
	assert.equal(r.oldestDays, null);
	assert.equal(r.newestDays, null);
});

test("selectTombstonesForDeletion: the 14d-unreferenced default", () => {
	const files = [
		tf("tombstone-young.jsonl", 3),
		tf("tombstone-old.jsonl", 14.5),
		tf("tombstone-old-referenced.jsonl", 20),
		tf("tombstone-exact-14.jsonl", 14), // exactly at the cutoff — NOT older than 14d
	];
	const keep = new Set(["old-referenced"]);
	const sel = selectTombstonesForDeletion(files, { days: 14, all: false }, NOW, keep);
	assert.deepEqual(sel.toDelete.map((f) => f.name), ["tombstone-old.jsonl"]);
	assert.equal(sel.kept.length, 3);
	assert.deepEqual(sel.keptReferenced.map((f) => f.name), ["tombstone-old-referenced.jsonl"]);
});

test("selectTombstonesForDeletion: 'all' ignores references and age", () => {
	const files = [tf("tombstone-young.jsonl", 1), tf("tombstone-old-referenced.jsonl", 20)];
	const keep = new Set(["old-referenced"]);
	const sel = selectTombstonesForDeletion(files, { days: 0, all: true }, NOW, keep);
	assert.equal(sel.toDelete.length, 2);
	assert.equal(sel.kept.length, 0);
});

test("selectTombstonesForDeletion: no match — nothing offered", () => {
	const files = [tf("tombstone-young.jsonl", 2)];
	const sel = selectTombstonesForDeletion(files, { days: 14, all: false }, NOW, new Set());
	assert.equal(sel.toDelete.length, 0);
	assert.equal(sel.kept.length, 1);
});

test("formatAgeDays: hours under a day, days above", () => {
	assert.equal(formatAgeDays(NOW, NOW - 3 * 3_600_000), "3 h");
	assert.equal(formatAgeDays(NOW, NOW - 500 * 1000), "1 h"); // sub-hour rounds up to 1 h
	assert.equal(formatAgeDays(NOW, NOW - 14 * DAY), "14 d");
	assert.equal(formatAgeDays(NOW, NOW - 100 * DAY), "100 d");
});

test("formatBytes: the units", () => {
	assert.equal(formatBytes(512), "512 B");
	assert.equal(formatBytes(54 * 1024), "54 KB");
	assert.equal(formatBytes(812 * 1024 * 1024), "812 MB");
	assert.equal(formatBytes(5.6 * 1024 ** 3), "5.6 GB");
});

test("renderCleanupReport: the pre-ask block", () => {
	const files = [tf("tombstone-a.jsonl", 2), tf("tombstone-b.jsonl", 25, 2 * 1024 * 1024)];
	const r = buildCleanupReport(files, NOW);
	const keep = new Set<string>();
	const sel = selectTombstonesForDeletion(files, { days: 14, all: false }, NOW, keep);
	const lines = renderCleanupReport(r, NOW, sel.keptReferenced.length, sel.keptReferenced.reduce((n, f) => n + f.bytes, 0));
	assert.equal(lines[0], `sam: cleanup — 2 tombstone(s), ${formatBytes(2 * 1024 * 1024 + 1000)} total`);
	assert.ok(lines[1].includes("oldest: 25 d"), lines[1]);
	assert.ok(lines[1].includes("newest: 2 d"), lines[1]);
	assert.ok(lines.some((l) => l.includes("< 7 d: 1 file(s)")), lines.join(" | "));
	assert.ok(lines.some((l) => l.includes("14–30 d: 1 file(s)")), lines.join(" | "));
	assert.ok(lines.some((l) => l.includes("0 referenced by live units (0 B)")));
});

test("renderCleanupConfirm: exact count, bytes, oldest/newest", () => {
	const files = [tf("tombstone-a.jsonl", 25, 100 * 1024 * 1024), tf("tombstone-b.jsonl", 40, 100 * 1024 * 1024)];
	const { title, message } = renderCleanupConfirm(files, NOW);
	assert.equal(title, "Delete 2 tombstone file(s)?");
	assert.ok(message.includes("2 file(s)"), message);
	assert.ok(message.includes("200 MB"), message);
	assert.ok(message.includes("oldest 40 d"), message);
	assert.ok(message.includes("newest 25 d"), message);
	assert.ok(message.includes("irreversible"), message);
});
