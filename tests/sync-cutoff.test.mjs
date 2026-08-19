import assert from "node:assert/strict";
import test from "node:test";
import { classifyFileForSync, isFileInsideSyncWindow, parseSyncCutoffDate } from "../service/sync-cutoff.mjs";

test("validates the Shanghai calendar cutoff", () => {
  assert.equal(parseSyncCutoffDate("2026-01-01").toISOString(), "2025-12-31T16:00:00.000Z");
  assert.throws(() => parseSyncCutoffDate("2026-02-30"), /有效日期/);
  assert.throws(() => parseSyncCutoffDate("01-01-2026"), /YYYY-MM-DD/);
});

test("includes files modified exactly at the cutoff boundary", () => {
  assert.equal(isFileInsideSyncWindow({ last_modified: "2025-12-31T15:59:59.999Z" }, "2026-01-01"), false);
  assert.equal(isFileInsideSyncWindow({ last_modified: "2025-12-31T16:00:00.000Z" }, "2026-01-01"), true);
});

test("allows an explicit file override without weakening other files", () => {
  const config = { syncCutoffDate: "2026-01-01", cutoffOverrideFileKeys: ["old-explicit"] };
  assert.deepEqual(classifyFileForSync({ key: "old-explicit", last_modified: "2025-01-01" }, config).allowed, true);
  assert.deepEqual(classifyFileForSync({ key: "old-team-file", last_modified: "2025-01-01" }, config).allowed, false);
});
