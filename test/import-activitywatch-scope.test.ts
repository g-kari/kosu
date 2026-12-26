import { describe, expect, it } from "vitest";
import { parseActivityWatch } from "../src/importers";
import { FakeDb } from "./fake-db";
import { buildHierarchy, call, setupOwner } from "./phase2-helpers";

const start = "2026-11-10T09:00:00.000Z";
const first = {
  timestamp: start,
  duration: 600,
  data: { app: "Synthetic editor", title: "SYNTHETIC_PRIVATE_TITLE" },
};
const second = {
  timestamp: "2026-11-10T09:10:00.000Z",
  duration: 300,
  data: { app: "Synthetic terminal" },
};
const windowBucket = { type: "currentwindow", hostname: "synthetic-host-1", events: [first] };
const afkBucket = {
  type: "afkstatus",
  hostname: "synthetic-host-1",
  events: [
    { timestamp: start, duration: 120, data: { status: "not-afk" } },
    { timestamp: "2026-11-10T09:02:00.000Z", duration: 300, data: { status: "afk" } },
    { timestamp: "2026-11-10T09:07:00.000Z", duration: 180, data: { status: "not-afk" } },
  ],
};

async function setup() {
  const db = new FakeDb();
  const owner = await setupOwner(db);
  const hierarchy = await buildHierarchy(db, owner.cookie);
  const post = async (document: unknown) => {
    const response = await call(db, `${hierarchy.projectPath}/imports`, {
      method: "POST",
      cookie: owner.cookie,
      body: { format: "activitywatch", content: JSON.stringify(document) },
    });
    expect(response.status).toBe(200);
    return (await response.json()) as any;
  };
  return { db, post };
}

function expectRejected(receipt: any, reason: RegExp) {
  expect(receipt.sync_run.status).toBe("error");
  expect(receipt.sync_run.message).toMatch(reason);
  expect(receipt.sync_run.message).not.toContain("SYNTHETIC_PRIVATE_TITLE");
  expect(receipt.sync_run.message).not.toContain("synthetic-host");
  expect(receipt.stats).toMatchObject({
    rows: 0, created_entries: 0, created_tasks: 0,
    skipped_duplicates: 0, skipped_invalid: 0,
  });
}

describe("ActivityWatch window-estimate acceptance", () => {
  it.each([
    { buckets: { window: windowBucket, afk: afkBucket } },
    { window: windowBucket, afk: afkBucket },
  ])("rejects mixed window and AFK buckets atomically", async (document) => {
    const { db, post } = await setup();
    const receipt = await post(document);
    expectRejected(receipt, /currentwindow buckets only/i);
    expect(db.rows("tasks")).toHaveLength(0);
    expect(db.rows("time_entries")).toHaveLength(0);
    expect(db.rows("external_items")).toHaveLength(0);
    expect(db.rows("integration_sync_runs")).toHaveLength(1);
    expect(db.rows("integration_sync_runs")[0]?.status).toBe("error");
  });

  it("rejects even an empty explicitly unsupported bucket", () => {
    expect(() => parseActivityWatch(JSON.stringify({
      buckets: { window: windowBucket, afk: { ...afkBucket, events: [] } },
    }))).toThrow(/currentwindow buckets only/i);
  });

  it("rejects a typed non-window bucket even if it contains app-shaped events", () => {
    expect(() => parseActivityWatch(JSON.stringify({
      type: "web.tab.current", events: [first],
    }))).toThrow(/currentwindow buckets only/i);
  });

  it.each([
    { status: "not-afk" },
    { app: "   " },
    { app: "Synthetic misleading app", status: "afk" },
  ])("rejects qualifying non-window-shaped legacy events", (data) => {
    expect(() => parseActivityWatch(JSON.stringify({
      events: [first, { ...second, data }],
    }))).toThrow(/nonblank app and no status/i);
  });

  it("requires the same app shape even in explicitly typed window buckets", () => {
    expect(() => parseActivityWatch(JSON.stringify({
      ...windowBucket, events: [first, { ...second, data: { title: "SYNTHETIC_PRIVATE_TITLE" } }],
    }))).toThrow(/nonblank app and no status/i);
  });

  it("rejects overlapping different windows across synthetic devices before writing", async () => {
    const { db, post } = await setup();
    const overlap = {
      timestamp: "2026-11-10T09:05:00.000Z", duration: 300,
      data: { app: "Synthetic browser" },
    };
    const receipt = await post({
      buckets: {
        first: windowBucket,
        other: { type: "currentwindow", hostname: "synthetic-host-2", events: [overlap] },
      },
    });
    expectRejected(receipt, /overlapping window intervals/i);
    expect(db.rows("tasks")).toHaveLength(0);
    expect(db.rows("time_entries")).toHaveLength(0);
    expect(db.rows("external_items")).toHaveLength(0);
  });

  it("does not reject adjacent windows or exact repeated rows", async () => {
    const { db, post } = await setup();
    const receipt = await post({
      type: "currentwindow",
      // Out of chronological order and one exact repeated source row.
      events: [second, first, first],
    });
    expect(receipt.sync_run.status).toBe("ok");
    expect(receipt.sync_run.message).toMatch(/wall-clock estimates.*not.*active/i);
    expect(receipt.stats).toMatchObject({
      rows: 3, created_entries: 2, created_tasks: 2,
      skipped_duplicates: 1, skipped_invalid: 0,
    });
    expect(db.rows("time_entries").map((row) => row.duration_seconds)).toEqual([300, 600]);
  });

  it("preserves a valid legacy untyped app window and labels it an estimate", async () => {
    const { db, post } = await setup();
    const receipt = await post({ events: [first] });
    expect(receipt.sync_run.status).toBe("ok");
    expect(receipt.sync_run.message).toMatch(/wall-clock estimates.*not.*active/i);
    expect(receipt.stats.created_entries).toBe(1);
    expect(db.rows("time_entries")[0]?.duration_seconds).toBe(600);
    expect(JSON.stringify(receipt)).not.toContain("SYNTHETIC_PRIVATE_TITLE");
    const repeat = await post({ events: [first] });
    expect(repeat.stats).toMatchObject({ created_entries: 0, skipped_duplicates: 1 });
    expect(db.rows("time_entries")).toHaveLength(1);
  });

  it("preserves earlier entries when a later input contains a mixed bucket", async () => {
    const { db, post } = await setup();
    expect((await post({ events: [first] })).stats.created_entries).toBe(1);
    const before = JSON.stringify(db.rows("time_entries"));
    const tasksBefore = JSON.stringify(db.rows("tasks"));
    const externalBefore = JSON.stringify(db.rows("external_items"));
    const receipt = await post({
      buckets: {
        valid: { ...windowBucket, events: [second] },
        invalid: afkBucket,
      },
    });
    expectRejected(receipt, /currentwindow buckets only/i);
    expect(JSON.stringify(db.rows("time_entries"))).toBe(before);
    expect(JSON.stringify(db.rows("tasks"))).toBe(tasksBefore);
    expect(JSON.stringify(db.rows("external_items"))).toBe(externalBefore);
  });

  it.each([
    { type: "currentwindow", events: [] },
    { events: [{ ...first, duration: 29 }, { ...first, timestamp: "invalid" }] },
    { metadata: { nested: windowBucket } },
  ])("reports an honest zero-row receipt for empty or ineligible input", async (document) => {
    const { db, post } = await setup();
    const receipt = await post(document);
    expect(receipt.sync_run.status).toBe("ok");
    expect(receipt.sync_run.message).toMatch(/no eligible window events/i);
    expect(receipt.stats).toMatchObject({ rows: 0, created_entries: 0, created_tasks: 0 });
    expect(db.rows("time_entries")).toHaveLength(0);
    expect(db.rows("tasks")).toHaveLength(0);
  });

  it("rejects a malformed event object without leaking arbitrary content", async () => {
    const { db, post } = await setup();
    const receipt = await post({ events: [first, null] });
    expectRejected(receipt, /window event objects/i);
    expect(db.rows("time_entries")).toHaveLength(0);
    expect(db.rows("tasks")).toHaveLength(0);
  });
});
