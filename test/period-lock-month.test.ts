import { describe, expect, it } from "vitest";
import { FakeDb } from "./fake-db";
import { buildHierarchy, call, setupOwner } from "./phase2-helpers";

describe("period lock calendar month", () => {
  it.each(["2026-00", "2026-13", "2026-99", "2026-1", "2026-001"])(
    "rejects unavailable month %s without adding a lock or audit record",
    async (month) => {
      const db = new FakeDb();
      const owner = await setupOwner(db);
      const h = await buildHierarchy(db, owner.cookie);
      const path = `${h.tenantPath}/period-locks`;
      const result = await call(db, `${path}/${month}/lock`, {
        method: "POST",
        cookie: owner.cookie,
      });
      expect(result.status).toBe(400);
      expect((await result.json() as { error: { code: string } }).error.code).toBe("BAD_REQUEST");
      const list = await call(db, path, { cookie: owner.cookie });
      expect(list.status).toBe(200);
      expect((await list.json() as { locks: unknown[] }).locks).toEqual([]);
      expect((db.tables.get("audit_log") ?? []).filter((r) => r.action === "period.lock")).toEqual([]);
    },
  );

  it("continues to lock valid January and December, and unlocks them", async () => {
    const db = new FakeDb();
    const owner = await setupOwner(db);
    const h = await buildHierarchy(db, owner.cookie);
    const path = `${h.tenantPath}/period-locks`;
    for (const month of ["2026-01", "2026-12"]) {
      expect((await call(db, `${path}/${month}/lock`, { method: "POST", cookie: owner.cookie })).status).toBe(200);
    }
    const list = await call(db, path, { cookie: owner.cookie });
    expect((await list.json() as { locks: Array<{ period: string }> }).locks.map((r) => r.period)).toEqual(["2026-01", "2026-12"]);
    for (const month of ["2026-01", "2026-12"]) {
      expect((await call(db, `${path}/${month}/unlock`, { method: "POST", cookie: owner.cookie })).status).toBe(200);
    }
    const cleared = await call(db, path, { cookie: owner.cookie });
    expect((await cleared.json() as { locks: unknown[] }).locks).toEqual([]);
  });

  it("allows removal of an invalid legacy lock without making new invalid locks", async () => {
    const db = new FakeDb();
    const owner = await setupOwner(db);
    const h = await buildHierarchy(db, owner.cookie);
    // Simulate a row created by an older version; no real database is involved.
    db.tables.set("period_locks", [{
      tenant_id: h.tenantId,
      period: "2026-13",
      locked_by_account_id: owner.accountId,
      locked_at: "2026-12-01T00:00:00.000Z",
    }]);
    const path = `${h.tenantPath}/period-locks`;
    const result = await call(db, `${path}/2026-13/unlock`, { method: "POST", cookie: owner.cookie });
    expect(result.status).toBe(200);
    const list = await call(db, path, { cookie: owner.cookie });
    expect((await list.json() as { locks: unknown[] }).locks).toEqual([]);
  });
});
