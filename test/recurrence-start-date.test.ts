import { describe, expect, it } from "vitest";
import { FakeDb } from "./fake-db";
import { buildHierarchy, call, setupOwner } from "./phase2-helpers";

type Task = { id: string; start_date: string | null; due_date: string | null; status: string };

async function fixture(start: string | null, due: string | null, rule: Record<string, unknown>) {
  const db = new FakeDb();
  const { cookie } = await setupOwner(db);
  const { projectPath } = await buildHierarchy(db, cookie);
  const path = `${projectPath}/tasks`;
  const created = await call(db, path, {
    method: "POST", cookie, body: { title: "定期作業", start_date: start, due_date: due },
  });
  expect(created.status).toBe(201);
  const { task } = await created.json() as { task: Task };
  const saved = await call(db, `${path}/${task.id}/recurrence`, {
    method: "PUT", cookie, body: rule,
  });
  expect(saved.status).toBe(200);
  async function complete(id: string) {
    const response = await call(db, `${path}/${id}`, {
      method: "PATCH", cookie, body: { status: "done" },
    });
    expect(response.status).toBe(200);
    const list = await call(db, path, { cookie });
    expect(list.status).toBe(200);
    return (await list.json() as { tasks: Task[] }).tasks;
  }
  return { db, task, complete };
}

describe("schedule-based recurring task dates", () => {
  it.each([
    ["daily", "2026-12-31", "2027-01-01"],
    ["weekly", "2026-12-31", "2027-01-07"],
    ["monthly", "2028-01-31", "2028-02-29"],
  ])("advances a start-only %s task without inventing a due date", async (freq, original, expected) => {
    const { task, complete } = await fixture(original, null, { freq });
    const rows = await complete(task.id);
    expect(rows).toHaveLength(2);
    expect(rows.find(row => row.id !== task.id)).toMatchObject({
      start_date: expected, due_date: null, status: "todo",
    });
    expect(rows.find(row => row.id === task.id)).toMatchObject({
      start_date: original, due_date: null, status: "done",
    });
  });

  it("moves the rule forward and stops after its end date", async () => {
    const { task, complete } = await fixture("2026-12-28", null, {
      freq: "daily", end_date: "2026-12-30",
    });
    const first = (await complete(task.id)).find(row => row.status === "todo")!;
    expect(first.start_date).toBe("2026-12-29");
    const second = (await complete(first.id)).find(row => row.status === "todo")!;
    expect(second.start_date).toBe("2026-12-30");
    const final = await complete(second.id);
    expect(final).toHaveLength(3);
    expect(final.every(row => row.status === "done")).toBe(true);
  });

  it("keeps a due-only occurrence start-less", async () => {
    const { task, complete } = await fixture(null, "2026-12-31", { freq: "weekly" });
    const rows = await complete(task.id);
    expect(rows.find(row => row.id !== task.id)).toMatchObject({
      start_date: null, due_date: "2027-01-07",
    });
  });

  it("preserves the duration when both dates exist", async () => {
    const { task, complete } = await fixture("2026-12-29", "2026-12-31", { freq: "weekly" });
    const rows = await complete(task.id);
    expect(rows.find(row => row.id !== task.id)).toMatchObject({
      start_date: "2027-01-05", due_date: "2027-01-07",
    });
  });

  it("preserves the existing completion-based start-only behavior", async () => {
    const { task, complete } = await fixture("2020-01-01", null, {
      freq: "weekly", basis: "completion",
    });
    const expected = () => new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
    const before = expected();
    const rows = await complete(task.id);
    const after = expected();
    const next = rows.find(row => row.id !== task.id)!;
    expect([before, after]).toContain(next.start_date);
    expect(next.due_date).toBeNull();
  });

  it("keeps an undated recurrence undated", async () => {
    const { task, complete } = await fixture(null, null, { freq: "daily", max_count: 1 });
    const first = (await complete(task.id)).find(row => row.status === "todo")!;
    expect(first).toMatchObject({ start_date: null, due_date: null });
    const final = await complete(first.id);
    expect(final).toHaveLength(2);
    expect(final.every(row => row.status === "done")).toBe(true);
  });
});
