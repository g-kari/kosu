import { describe, expect, it } from "vitest";
import { parseActivityWatch } from "../src/importers";
import { FakeDb } from "./fake-db";
import { buildHierarchy, call, setupOwner } from "./phase2-helpers";

const first = {
  events: [
    {
      timestamp: "2026-11-10T09:00:00.000Z",
      duration: 600,
      data: { app: "Synthetic editor", title: "not imported" },
    },
    {
      timestamp: "2026-11-10T09:10:00.000Z",
      duration: 29,
      data: { app: "Synthetic ignored app" },
    },
  ],
};
const second = {
  events: [
    {
      timestamp: "2026-11-10T10:00:00.000Z",
      duration: 30,
      data: { app: "Synthetic terminal" },
    },
  ],
};
const bare = {
  "synthetic-bucket-1": first,
  "synthetic-bucket-2": second,
  metadata: { nested: { events: [{
    timestamp: "2026-11-10T11:00:00.000Z",
    duration: 120,
    data: { app: "Not a direct bucket" },
  }] } },
};
const expected = [
  {
    taskTitle: "ActivityWatch: Synthetic editor",
    startedAt: "2026-11-10T09:00:00.000Z",
    endedAt: "2026-11-10T09:10:00.000Z",
    durationSeconds: 600,
    sourceKey: "2026-11-10T09:00:00.000Z:Synthetic editor:600",
  },
  {
    taskTitle: "ActivityWatch: Synthetic terminal",
    startedAt: "2026-11-10T10:00:00.000Z",
    endedAt: "2026-11-10T10:00:30.000Z",
    durationSeconds: 30,
    sourceKey: "2026-11-10T10:00:00.000Z:Synthetic terminal:30",
  },
];

describe("ActivityWatch bucket-map imports", () => {
  it("accepts a bare map, preserving bucket order, cutoff and source keys", () => {
    expect(parseActivityWatch(JSON.stringify(bare))).toEqual(expected);
  });

  it("retains explicit wrapped bucket maps", () => {
    expect(parseActivityWatch(JSON.stringify({
      buckets: { first, second },
      unrelated: { events: second.events },
    }))).toEqual(expected);
  });

  it("retains arrays of buckets", () => {
    expect(parseActivityWatch(JSON.stringify([first, second]))).toEqual(expected);
  });

  it("prefers a single bucket's events over unrelated direct children", () => {
    expect(parseActivityWatch(JSON.stringify({
      ...first,
      unrelated: second,
    }))).toEqual(expected.slice(0, 1));
  });

  it("does not walk arbitrary nested metadata", () => {
    expect(parseActivityWatch(JSON.stringify({
      metadata: { nested: first },
    }))).toEqual([]);
  });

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

  it("creates the correct entries from a bare map and deduplicates reimports", async () => {
    const { db, post } = await setup();
    const receipt = await post(bare);
    expect(receipt.sync_run.status).toBe("ok");
    expect(receipt.stats).toMatchObject({
      rows: 2, created_entries: 2, created_tasks: 2,
      skipped_duplicates: 0, skipped_invalid: 0,
    });
    expect(db.rows("time_entries").map((row) => [
      row.started_at, row.ended_at, row.duration_seconds,
    ])).toEqual(expected.map((row) => [
      row.startedAt, row.endedAt, row.durationSeconds,
    ]));
    const repeat = await post(bare);
    expect(repeat.stats).toMatchObject({
      rows: 2, created_entries: 0, created_tasks: 0,
      skipped_duplicates: 2, skipped_invalid: 0,
    });
    expect(db.rows("time_entries")).toHaveLength(2);
  });

  it("deduplicates a bare map after importing the same wrapped buckets", async () => {
    const { db, post } = await setup();
    expect((await post({ buckets: { first, second } })).stats.created_entries).toBe(2);
    const receipt = await post(bare);
    expect(receipt.stats).toMatchObject({
      rows: 2, created_entries: 0, created_tasks: 0,
      skipped_duplicates: 2, skipped_invalid: 0,
    });
    expect(db.rows("time_entries")).toHaveLength(2);
  });
});
