import { describe, expect, it } from "vitest";
import { FakeDb } from "./fake-db";
import { buildHierarchy, call, setupOwner } from "./phase2-helpers";

type Task = { id: string; title: string; parent_task_id: string | null };
type Dependency = { id: string; task_id: string; depends_on_task_id: string };

async function fixture() {
  const db = new FakeDb();
  const { cookie } = await setupOwner(db);
  const h = await buildHierarchy(db, cookie);
  async function create(title: string, parentTaskId?: string): Promise<Task> {
    const res = await call(db, `${h.projectPath}/tasks`, {
      method: "POST",
      cookie,
      body: { title, ...(parentTaskId ? { parent_task_id: parentTaskId } : {}) },
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { task: Task }).task;
  }
  async function depend(task: Task, prerequisite: Task): Promise<Dependency> {
    const res = await call(db, `${h.projectPath}/dependencies`, {
      method: "POST",
      cookie,
      body: { task_id: task.id, depends_on_task_id: prerequisite.id },
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { dependency: Dependency }).dependency;
  }
  async function dependencies(): Promise<Dependency[]> {
    const res = await call(db, `${h.projectPath}/dependencies`, { cookie });
    expect(res.status).toBe(200);
    return ((await res.json()) as { dependencies: Dependency[] }).dependencies;
  }
  async function duplicate(task: Task, includeSubtasks: boolean) {
    const res = await call(db, `${h.projectPath}/tasks/${task.id}/duplicate`, {
      method: "POST",
      cookie,
      body: { include_subtasks: includeSubtasks },
    });
    expect(res.status).toBe(201);
    return (await res.json()) as { task: Task; created: Task[] };
  }
  return { db, cookie, h, create, depend, dependencies, duplicate };
}

function edges(items: Dependency[]): string[] {
  return items.map((d) => `${d.task_id} -> ${d.depends_on_task_id}`).sort();
}

describe("task duplication retains active internal dependencies", () => {
  it("remaps both ends, not external or deleted relationships, in successive tree copies", async () => {
    const f = await fixture();
    const root = await f.create("Root");
    const a = await f.create("Design", root.id);
    const b = await f.create("Build", root.id);
    const nested = await f.create("Check", b.id);
    const outside = await f.create("Outside");

    await f.depend(b, a);
    await f.depend(nested, b);
    await f.depend(root, nested);
    await f.depend(nested, outside);
    await f.depend(outside, a);
    const removed = await f.depend(nested, a);
    const dropped = await call(f.db, `${f.h.projectPath}/dependencies/${removed.id}`, {
      method: "DELETE",
      cookie: f.cookie,
    });
    expect(dropped.status).toBe(200);
    const original = await f.dependencies();
    expect(original).toHaveLength(5);

    const expected = edges(original);
    const createdIds = new Set([root.id, a.id, b.id, nested.id, outside.id]);
    for (let i = 0; i < 2; i++) {
      const copy = await f.duplicate(root, true);
      expect(copy.created).toHaveLength(4);
      const ca = copy.created.find((t) => t.title === "Design")!;
      const cb = copy.created.find((t) => t.title === "Build")!;
      const cn = copy.created.find((t) => t.title === "Check")!;
      expect(ca.parent_task_id).toBe(copy.task.id);
      expect(cb.parent_task_id).toBe(copy.task.id);
      expect(cn.parent_task_id).toBe(cb.id);
      for (const task of copy.created) {
        expect(createdIds.has(task.id)).toBe(false);
        createdIds.add(task.id);
      }
      expected.push(
        `${cb.id} -> ${ca.id}`,
        `${cn.id} -> ${cb.id}`,
        `${copy.task.id} -> ${cn.id}`,
      );
    }
    expected.sort();
    const all = await f.dependencies();
    expect(edges(all)).toEqual(expected);
    expect(new Set(all.map((d) => d.id)).size).toBe(expected.length);
    expect(all.filter((d) => original.some((o) => o.id === d.id))).toEqual(original);
    const gantt = await call(f.db, `/api/v1/projects/${f.h.projectId}/gantt`, { cookie: f.cookie });
    expect(gantt.status).toBe(200);
    expect(edges(((await gantt.json()) as { dependencies: Dependency[] }).dependencies)).toEqual(expected);
  });

  it("copies a single task without attaching original or outside dependencies", async () => {
    const f = await fixture();
    const root = await f.create("Root");
    const child = await f.create("Child", root.id);
    const outside = await f.create("Outside");
    await f.depend(root, child);
    await f.depend(outside, root);
    const original = await f.dependencies();
    const copy = await f.duplicate(root, false);
    expect(copy.created).toHaveLength(1);
    expect(copy.task.id).not.toBe(root.id);
    expect(await f.dependencies()).toEqual(original);
  });
});
