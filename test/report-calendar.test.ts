import { describe, expect, it } from "vitest";
import { nextRunAt } from "../src/report-builder";

describe("scheduled report calendar", () => {
  it.each([
    ["2026-01-31T12:34:56Z", "2026-02-28T12:34:56Z"],
    ["2028-01-31T12:34:56Z", "2028-02-29T12:34:56Z"],
    ["2026-03-31T23:59:59Z", "2026-04-30T23:59:59Z"],
    ["2026-01-30T00:00:00Z", "2026-02-28T00:00:00Z"],
    ["2026-12-31T08:15:30Z", "2027-01-31T08:15:30Z"],
    ["2026-01-15T08:15:30Z", "2026-02-15T08:15:30Z"],
    ["2026-01-31T21:00:00+09:00", "2026-02-28T12:00:00Z"],
  ])("keeps the monthly run in the next calendar month: %s", (from, expected) => {
    expect(nextRunAt("monthly", from)).toBe(expected);
  });

  it("keeps the existing relative-to-current-run policy, not a permanent month-end anchor", () => {
    expect(nextRunAt("monthly", "2026-02-28T12:34:56Z")).toBe(
      "2026-03-28T12:34:56Z",
    );
  });

  it("preserves daily, weekly, off, and invalid date handling", () => {
    const from = "2026-12-31T12:34:56Z";
    expect(nextRunAt("daily", from)).toBe("2027-01-01T12:34:56Z");
    expect(nextRunAt("weekly", from)).toBe("2027-01-07T12:34:56Z");
    expect(nextRunAt("off", from)).toBeNull();
    expect(nextRunAt("monthly", "not-a-date")).toBeNull();
  });
});
