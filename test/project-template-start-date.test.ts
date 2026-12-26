import { describe, expect, it } from "vitest";
import { FakeDb } from "./fake-db";
import { buildHierarchy, call, setupOwner } from "./phase2-helpers";

type Json = Record<string, unknown>;
const read = async (res: Response): Promise<Json> =>
  (await res.json()) as Json;

async function fixture() {
  const db = new FakeDb();
  const owner = await setupOwner(db);
  const h = await buildHierarchy(db, owner.cookie);
  const first = await call(db, `${h.projectPath}/tasks`, {
    method: "POST",
    cookie: owner.cookie,
    body: { title: "設計", start_date: "2026-12-01", due_date: "2026-12-05" },
  });
  expect(first.status).toBe(201);
  const a = (await read(first)).task as Json;
  const second = await call(db, `${h.projectPath}/tasks`, {
    method: "POST",
    cookie: owner.cookie,
    body: { title: "実装", start_date: "2026-12-06", due_date: "2026-12-10" },
  });
  expect(second.status).toBe(201);
  const b = (await read(second)).task as Json;
  const dep = await call(db, `${h.projectPath}/dependencies`, {
    method: "POST",
    cookie: owner.cookie,
    body: { task_id: b.id, depends_on_task_id: a.id },
  });
  expect(dep.status).toBe(201);
  const ms = await call(db, `${h.projectPath}/milestones`, {
    method: "POST",
    cookie: owner.cookie,
    body: { name: "リリース", date: "2026-12-15" },
  });
  expect(ms.status).toBe(201);
  const cap = await call(db, `${h.tenantPath}/project-templates`, {
    method: "POST",
    cookie: owner.cookie,
    body: { project_id: h.projectId, name: "開発テンプレ" },
  });
  expect(cap.status).toBe(201);
  const template = (await read(cap)).template as Json;
  expect(template.task_count).toBe(2);
  const instantiate = (body: Json) =>
    call(db, `${h.tenantPath}/project-templates/${template.id}/instantiate`, {
      method: "POST",
      cookie: owner.cookie,
      body: { team_id: h.teamId, name: "展開先", ...body },
    });
  return { db, h, owner, instantiate };
}

function snapshot(db: FakeDb) {
  return structuredClone({
    projects: db.tables.get("projects") ?? [],
    project_templates: db.tables.get("project_templates") ?? [],
    tasks: db.tables.get("tasks") ?? [],
    task_dependencies: db.tables.get("task_dependencies") ?? [],
    milestones: db.tables.get("milestones") ?? [],
    sync_changes: db.tables.get("sync_changes") ?? [],
    sync_counters: db.tables.get("sync_counters") ?? [],
  });
}

describe("project template start date", () => {
  const invalid: [string, unknown][] = [
    ["non-leap February 29", "2027-02-29"],
    ["February overflow", "2028-02-30"],
    ["month overflow", "2027-13-01"],
    ["day zero", "2027-01-00"],
    ["noncanonical", "2028-2-29"],
    ["timestamp", "2028-02-29T00:00:00Z"],
    ["whitespace", "   "],
    ["number", 20280229],
    ["zero", 0],
    ["boolean", false],
    ["array", ["2028-02-29"]],
    ["object", { date: "2028-02-29" }],
  ];
  it.each(invalid)("rejects %s without writing an incorrect schedule", async (_, value) => {
    const { db, instantiate } = await fixture();
    const before = snapshot(db);
    const res = await instantiate({ start_date: value });
    expect(res.status).toBe(400);
    expect(await read(res)).toEqual({
      error: {
        code: "BAD_REQUEST",
        message: '"start_date" must be a YYYY-MM-DD date',
      },
    });
    expect(snapshot(db)).toEqual(before);
  });

  it("shifts all relative dates and copied links from a real leap day", async () => {
    const { db, h, owner, instantiate } = await fixture();
    const before = snapshot(db);
    const res = await instantiate({ start_date: "2028-02-29" });
    expect(res.status).toBe(201);
    const data = await read(res);
    expect(data.task_count).toBe(2);
    const project = data.project as Json;
    expect(project.starts_on).toBe("2028-02-29");
    const path = `${h.tenantPath}/workspaces/${h.workspaceId}/teams/${h.teamId}/projects/${project.id}`;
    const tasks = (await read(await call(db, `${path}/tasks`, {
      cookie: owner.cookie,
    }))).tasks as Json[];
    expect(tasks.find((task) => task.title === "設計")).toMatchObject({
      start_date: "2028-02-29",
      due_date: "2028-03-04",
    });
    expect(tasks.find((task) => task.title === "実装")).toMatchObject({
      start_date: "2028-03-05",
      due_date: "2028-03-09",
    });
    const gantt = await read(await call(db, `/api/v1/projects/${project.id}/gantt`, {
      cookie: owner.cookie,
    }));
    expect(gantt.dependencies).toHaveLength(1);
    expect(gantt.milestones).toMatchObject([{ name: "リリース", date: "2028-03-14" }]);
    expect(db.tables.get("projects")?.slice(0, before.projects.length)).toEqual(before.projects);
    expect(db.tables.get("tasks")?.slice(0, before.tasks.length)).toEqual(before.tasks);
    expect(db.tables.get("project_templates")).toEqual(before.project_templates);
  });

  it.each([
    ["omitted", {}],
    ["null", { start_date: null }],
    ["empty string", { start_date: "" }],
  ] as [string, Json][])("keeps the existing current UTC date default for %s", async (_, input) => {
    const { instantiate } = await fixture();
    const before = new Date().toISOString().slice(0, 10);
    const res = await instantiate(input);
    const after = new Date().toISOString().slice(0, 10);
    expect(res.status).toBe(201);
    const data = await read(res);
    expect(data.task_count).toBe(2);
    expect([before, after]).toContain((data.project as Json).starts_on);
  });
});
