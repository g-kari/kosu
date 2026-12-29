import { describe, expect, it, vi } from "vitest";
import { FakeDb } from "./fake-db";
import { buildHierarchy, call, setupOwner } from "./phase2-helpers";

type Field = { id: string; value: string | null };

async function fixture() {
  const db = new FakeDb();
  const owner = await setupOwner(db);
  const h = await buildHierarchy(db, owner.cookie);
  async function addField(name: string, field_type: string, options: string[] = []) {
    const response = await call(db, `${h.projectPath}/custom-fields`, {
      method: "POST", cookie: owner.cookie, body: { name, field_type, options },
    });
    expect(response.status).toBe(201);
    return ((await response.json()) as { field: Field }).field.id;
  }
  const text = await addField("案件名", "text");
  const select = await addField("状態", "select", ["未着手", "進行中"]);
  const newField = await addField("見積", "number");
  const task = await call(db, `${h.projectPath}/tasks`, {
    method: "POST", cookie: owner.cookie, body: { title: "fixture" },
  });
  expect(task.status).toBe(201);
  const taskId = ((await task.json()) as { task: { id: string } }).task.id;
  const path = `${h.projectPath}/tasks/${taskId}/custom-fields`;
  const put = (values: Record<string, unknown>) => call(db, path, {
    method: "PUT", cookie: owner.cookie, body: { values },
  });
  expect((await put({ [text]: "変更前", [select]: "未着手" })).status).toBe(200);
  const read = async () => {
    const response = await call(db, path, { cookie: owner.cookie });
    expect(response.status).toBe(200);
    return Object.fromEntries(((await response.json()) as { fields: Field[] }).fields.map(f => [f.id, f.value]));
  };
  return { db, text, select, newField, put, read };
}

describe("atomic custom field updates", () => {
  it("preserves prior values when a later field has an invalid value", async () => {
    const f = await fixture();
    const batch = vi.spyOn(f.db, "batch");
    const before = await f.read();
    expect((await f.put({ [f.text]: "変更後", [f.newField]: 32, [f.select]: "無効" })).status).toBe(400);
    expect(await f.read()).toEqual(before);
    expect(batch).not.toHaveBeenCalled();
  });

  it("preserves prior values when a later field no longer exists", async () => {
    const f = await fixture();
    const batch = vi.spyOn(f.db, "batch");
    const before = await f.read();
    expect((await f.put({ [f.text]: null, [f.newField]: 12, absent: "x" })).status).toBe(404);
    expect(await f.read()).toEqual(before);
    expect(batch).not.toHaveBeenCalled();
  });

  it("commits updates, inserts and clear operations in one batch and returns the committed fields", async () => {
    const f = await fixture();
    const batch = vi.spyOn(f.db, "batch");
    const response = await f.put({ [f.text]: "変更後", [f.newField]: 0, [f.select]: null });
    expect(response.status).toBe(200);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch.mock.calls[0]?.[0]).toHaveLength(3);
    const returned = Object.fromEntries(((await response.json()) as { fields: Field[] }).fields.map(v => [v.id, v.value]));
    expect(returned).toEqual({ [f.text]: "変更後", [f.newField]: "0", [f.select]: null });
    expect(await f.read()).toEqual(returned);
  });

  it("does not write before the database batch succeeds", async () => {
    const f = await fixture();
    const before = await f.read();
    const batch = vi.spyOn(f.db, "batch").mockRejectedValueOnce(new Error("synthetic batch failure"));
    const response = await f.put({ [f.text]: "変更後", [f.select]: "進行中" });
    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(await f.read()).toEqual(before);
  });

  it("treats an empty update as a read without a write batch", async () => {
    const f = await fixture();
    const before = await f.read();
    const batch = vi.spyOn(f.db, "batch");
    expect((await f.put({})).status).toBe(200);
    expect(batch).not.toHaveBeenCalled();
    expect(await f.read()).toEqual(before);
  });
});
