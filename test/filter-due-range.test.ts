import { describe, expect, it } from "vitest";
import { FakeDb } from "./fake-db";
import { buildHierarchy, call, setupOwner } from "./phase2-helpers";

async function fixture() {
  const db = new FakeDb();
  const { cookie } = await setupOwner(db);
  const h = await buildHierarchy(db, cookie);
  const create = async (title: string, due_date: string | null) => {
    const r = await call(db, `${h.projectPath}/tasks`, {
      method: "POST", cookie, body: { title, due_date },
    });
    expect(r.status).toBe(201);
    return (await r.json() as { task: { id: string } }).task.id;
  };
  const leap = await create("Leap day", "2028-02-29");
  await create("March", "2028-03-01");
  await create("No due date", null);
  const save = (query: Record<string, unknown>) => call(db, `${h.tenantPath}/saved-filters`, {
    method: "POST", cookie, body: { name: "Due range", project_id: h.projectId, query },
  });
  const list = (query: Record<string, string>) => call(db, `${h.projectPath}/tasks?${new URLSearchParams(query)}`, { cookie });
  return { db, cookie, h, leap, save, list };
}

describe("task due date filters", () => {
  it.each([
    { due_from: "2027-02-29" },
    { due_to: "2028-02-30" },
    { due_from: "2028-2-29" },
    { due_from: "2028-03-01", due_to: "2028-02-29" },
  ])("rejects invalid range without saving or returning misleading results: %j", async (query) => {
    const f = await fixture();
    const saved = await f.save(query);
    const listed = await f.list(query as Record<string, string>);
    expect(await Promise.all([saved.status, listed.status])).toEqual([400, 400]);
    const all = await call(f.db, `${f.h.tenantPath}/saved-filters`, { cookie: f.cookie });
    expect((await all.json() as { filters: unknown[] }).filters).toHaveLength(0);
  });

  it("applies inclusive leap-day bounds and preserves nullable and open-ended ranges", async () => {
    const f = await fixture();
    const query = { due_from: "2028-02-29", due_to: "2028-02-29" };
    const direct = await f.list(query);
    expect(direct.status).toBe(200);
    expect((await direct.json() as { tasks: { id: string }[] }).tasks.map(t => t.id)).toEqual([f.leap]);
    const saved = await f.save(query);
    expect(saved.status).toBe(201);
    const { filter } = await saved.json() as { filter: { id: string } };
    const applied = await call(f.db, `${f.h.tenantPath}/saved-filters/${filter.id}/apply`, { cookie: f.cookie });
    expect(applied.status).toBe(200);
    expect((await applied.json() as { tasks: { id: string }[] }).tasks.map(t => t.id)).toEqual([f.leap]);
    const open = await f.save({ due_from: null, due_to: "2028-02-29" });
    expect(open.status).toBe(201);
    const unbounded = await f.list({});
    expect((await unbounded.json() as { tasks: unknown[] }).tasks).toHaveLength(3);
  });

  it("keeps a legacy invalid saved filter visible but refuses to apply it", async () => {
    const f = await fixture();
    const created = await f.save({ due_from: "2028-02-29", q: "Leap" });
    expect(created.status).toBe(201);
    const { filter } = await created.json() as { filter: { id: string } };
    const row = f.db.tables.get("saved_filters")![0]!;
    row.query_json = JSON.stringify({ due_from: "2027-02-29", q: "Leap" });
    const list = await call(f.db, `${f.h.tenantPath}/saved-filters`, { cookie: f.cookie });
    expect((await list.json() as { filters: { query: unknown }[] }).filters[0]?.query)
      .toEqual({ due_from: "2027-02-29", q: "Leap" });
    const applied = await call(f.db, `${f.h.tenantPath}/saved-filters/${filter.id}/apply`, { cookie: f.cookie });
    expect(applied.status).toBe(400);
    expect(f.db.tables.get("saved_filters")).toHaveLength(1);
  });
});
