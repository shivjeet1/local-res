import { test } from "node:test";
import assert from "node:assert/strict";
import { dateKeyInTimeZone, dayRange, recentDayRanges } from "./time.js";

test("Asia/Kolkata day range is offset from UTC", () => {
  const r = dayRange("2026-01-15", "Asia/Kolkata");
  assert.equal(r.start.toISOString(), "2026-01-14T18:30:00.000Z");
  assert.equal(r.end.toISOString(), "2026-01-15T18:29:59.999Z");
});

test("New York spring-forward day is 23 hours", () => {
  const r = dayRange("2026-03-08", "America/New_York");
  assert.equal(r.start.toISOString(), "2026-03-08T05:00:00.000Z");
  assert.equal(r.end.toISOString(), "2026-03-09T03:59:59.999Z");
  assert.equal(r.end.getTime() - r.start.getTime(), 23 * 60 * 60 * 1000 - 1);
});

test("date keys and recent ranges use the restaurant zone", () => {
  // 2026-01-15T01:00Z is still 2026-01-14 in New York.
  assert.equal(
    dateKeyInTimeZone(new Date("2026-01-15T01:00:00Z"), "America/New_York"),
    "2026-01-14",
  );
  const ranges = recentDayRanges("2026-01-15", 7, "Asia/Kolkata");
  assert.equal(ranges.length, 7);
  assert.equal(ranges[0]!.dateKey, "2026-01-09");
  assert.equal(ranges[6]!.dateKey, "2026-01-15");
});

test("invalid timezone falls back to UTC", () => {
  const r = dayRange("2026-01-15", "Not/AZone");
  assert.equal(r.start.toISOString(), "2026-01-15T00:00:00.000Z");
});
