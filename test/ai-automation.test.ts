/**
 * AI automation foundations:
 *  - Time-entry webhook hooks (timer_started / timer_stopped /
 *    time_entry_created / time_entry_updated) fanned out to the
 *    tenant's subscribed endpoints, signed and delivery-logged.
 *  - OAuth 2.1 for the MCP endpoint: Protected Resource Metadata,
 *    the 401 WWW-Authenticate challenge, and 0g0-id access-token
 *    verification (JWKS ES256, audience = the /mcp resource URL,
 *    sub -> internal account, kosu:read / kosu:write scopes).
 */
import { describe, expect, it, vi } from "vitest";
import { FakeDb } from "./fake-db";
import { buildHierarchy, call, setupOwner } from "./phase2-helpers";

type Json = Record<string, any>;

async function j(res: Response): Promise<Json> {
  return (await res.json()) as Json;
}

async function createTask(
  db: FakeDb,
  cookie: string,
  projectPath: string,
  body: Json,
): Promise<Json> {
  const res = await call(db, `${projectPath}/tasks`, {
    method: "POST",
    cookie,
    body,
  });
  expect(res.status).toBe(201);
  return (await j(res)).task as Json;
}

interface CapturedPost {
  url: string;
  event: string | null;
  signature: string | null;
  body: Json;
}

function stubWebhookFetch(captured: CapturedPost[]) {
  vi.stubGlobal("fetch", async (url: string, init?: any) => {
    captured.push({
      url: String(url),
      event: init?.headers?.["x-kosu-event"] ?? null,
      signature: init?.headers?.["x-kosu-signature"] ?? null,
      body: JSON.parse(String(init?.body ?? "{}")) as Json,
    });
    return new Response("ok", { status: 200 });
  });
}

describe("time entry webhook hooks", () => {
  it("delivers timer and entry events to subscribed endpoints, signed and logged", async () => {
    const db = new FakeDb();
    const owner = await setupOwner(db);
    const h = await buildHierarchy(db, owner.cookie);
    const task = await createTask(db, owner.cookie, h.projectPath, {
      title: "フック対象タスク",
    });

    const created = await call(db, `${h.tenantPath}/webhooks`, {
      method: "POST",
      cookie: owner.cookie,
      body: {
        url: "https://hooks.invalid/ai",
        events: [
          "timer_started",
          "timer_stopped",
          "time_entry_created",
          "time_entry_updated",
        ],
      },
    });
    expect(created.status).toBe(201);

    const captured: CapturedPost[] = [];
    stubWebhookFetch(captured);
    try {
      const started = await call(db, `${h.tenantPath}/timer/start`, {
        method: "POST",
        cookie: owner.cookie,
        body: { task_id: task.id },
      });
      expect(started.status).toBe(201);
      const timerEntry = (await j(started)).entry as Json;

      const stopped = await call(db, `${h.tenantPath}/timer/stop`, {
        method: "POST",
        cookie: owner.cookie,
        body: {},
      });
      expect(stopped.status).toBe(200);

      const manual = await call(
        db,
        `${h.projectPath}/tasks/${task.id}/time-entries`,
        {
          method: "POST",
          cookie: owner.cookie,
          body: {
            started_at: "2026-11-05T09:00:00.000Z",
            ended_at: "2026-11-05T10:00:00.000Z",
          },
        },
      );
      expect(manual.status).toBe(201);
      const manualEntry = (await j(manual)).entry as Json;

      const patched = await call(
        db,
        `${h.tenantPath}/time-entries/${manualEntry.id}`,
        {
          method: "PATCH",
          cookie: owner.cookie,
          body: { started_at: "2026-11-05T08:30:00.000Z" },
        },
      );
      expect(patched.status).toBe(200);
      expect(timerEntry.id).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }

    const events = captured.map((p) => p.event);
    expect(events).toEqual([
      "time_entry_created", // timer start inserts the entry first
      "timer_started",
      "timer_stopped",
      "time_entry_created", // manual entry
      "time_entry_updated", // manual entry patch
    ]);
    for (const post of captured) {
      expect(post.url).toBe("https://hooks.invalid/ai");
      expect(post.signature).toMatch(/^sha256=[0-9a-f]{64}$/);
      expect(post.body.tenant_id).toBe(h.tenantId);
      expect(post.body.payload.entry.id).toBeTruthy();
      expect(post.body.related.type).toBe("time_entry");
    }

    const deliveries = db.rows("webhook_deliveries");
    expect(deliveries.map((d) => d["event"])).toEqual(events);
    for (const d of deliveries) {
      expect(d["status_code"]).toBe(200);
      expect(d["error"]).toBeNull();
    }
    // Machine events never create in-app notification rows.
    expect(db.rows("notifications")).toHaveLength(0);
  });

  it("does not deliver time events to endpoints subscribed to other kinds", async () => {
    const db = new FakeDb();
    const owner = await setupOwner(db);
    const h = await buildHierarchy(db, owner.cookie);
    const task = await createTask(db, owner.cookie, h.projectPath, {
      title: "対象外タスク",
    });
    const created = await call(db, `${h.tenantPath}/webhooks`, {
      method: "POST",
      cookie: owner.cookie,
      body: {
        url: "https://hooks.invalid/other",
        events: ["task_assigned"],
      },
    });
    expect(created.status).toBe(201);

    const captured: CapturedPost[] = [];
    stubWebhookFetch(captured);
    try {
      const started = await call(db, `${h.tenantPath}/timer/start`, {
        method: "POST",
        cookie: owner.cookie,
        body: { task_id: task.id },
      });
      expect(started.status).toBe(201);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(captured).toHaveLength(0);
    expect(db.rows("webhook_deliveries")).toHaveLength(0);
  });
});

/* ------------------------------------------------------------------ */
/* OAuth 2.1 for /mcp                                                  */
/* ------------------------------------------------------------------ */

const ISSUER = "https://id.0g0.xyz";
const RESOURCE = "https://kosu.0g0.xyz/mcp";

function base64Url(data: ArrayBuffer | Uint8Array | string): string {
  const bytes =
    typeof data === "string" ? new TextEncoder().encode(data) : data;
  return Buffer.from(bytes as Uint8Array)
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

interface Idp {
  privateKey: CryptoKey;
  stubFetch: () => void;
}

async function makeIdp(): Promise<Idp> {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey(
    "jwk",
    pair.publicKey,
  )) as JsonWebKey;
  const publicJwk = {
    kty: jwk.kty,
    crv: jwk.crv,
    x: jwk.x,
    y: jwk.y,
    kid: "test-key-1",
    use: "sig",
    alg: "ES256",
  };
  return {
    privateKey: pair.privateKey,
    stubFetch: () => {
      vi.stubGlobal("fetch", async (url: string) => {
        const u = String(url);
        if (u === `${ISSUER}/.well-known/openid-configuration`) {
          return Response.json({
            issuer: ISSUER,
            authorization_endpoint: `${ISSUER}/authorize`,
            token_endpoint: `${ISSUER}/token`,
            jwks_uri: `${ISSUER}/jwks`,
          });
        }
        if (u === `${ISSUER}/jwks`) {
          return Response.json({ keys: [publicJwk] });
        }
        throw new Error(`unexpected fetch: ${u}`);
      });
    },
  };
}

// One IdP for the whole file: src/oidc.ts caches the JWKS at module
// level, so per-test keypairs would verify against a stale key.
const sharedIdp = makeIdp();

async function signAccessToken(
  idp: Idp,
  claims: Record<string, unknown>,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "ES256", kid: "test-key-1", typ: "at+jwt" };
  const payload = {
    iss: ISSUER,
    aud: RESOURCE,
    iat: now - 10,
    exp: now + 3600,
    ...claims,
  };
  const signingInput = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(payload))}`;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    idp.privateKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64Url(new Uint8Array(signature))}`;
}

async function mcpCall(
  db: FakeDb,
  token: string,
  name: string,
  args: Json,
): Promise<Response> {
  return call(db, "/mcp", {
    method: "POST",
    apiKey: token,
    body: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    },
  });
}

describe("MCP OAuth 2.1", () => {
  it("serves Protected Resource Metadata at both well-known paths", async () => {
    const db = new FakeDb();
    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ]) {
      const res = await call(db, path);
      expect(res.status).toBe(200);
      const meta = await j(res);
      expect(meta.resource).toBe(RESOURCE);
      expect(meta.authorization_servers).toEqual([ISSUER]);
      expect(meta.scopes_supported).toEqual(["kosu:read", "kosu:write"]);
      expect(meta.bearer_methods_supported).toEqual(["header"]);
    }
  });

  it("challenges unauthenticated /mcp requests with resource_metadata", async () => {
    const db = new FakeDb();
    const res = await call(db, "/mcp", {
      method: "POST",
      body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    expect(res.status).toBe(401);
    const challenge = res.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain(
      'resource_metadata="https://kosu.0g0.xyz/.well-known/oauth-protected-resource/mcp"',
    );
    expect(challenge).toContain('scope="kosu:read kosu:write"');
    expect(challenge).not.toContain("error=");
  });

  it("accepts a kosu:read token for reads and rejects writes", async () => {
    const db = new FakeDb();
    const owner = await setupOwner(db);
    const h = await buildHierarchy(db, owner.cookie);
    const idp = await sharedIdp;
    idp.stubFetch();
    try {
      const token = await signAccessToken(idp, {
        sub: `sub-${owner.accountId}`,
        scope: "kosu:read",
      });
      const tenants = await mcpCall(db, token, "kosu_list_tenants", {});
      expect(tenants.status).toBe(200);
      const tenantsBody = await j(tenants);
      const listed = JSON.parse(tenantsBody.result.content[0].text) as Json;
      expect(listed.tenants.map((t: Json) => t.id)).toContain(h.tenantId);

      const write = await mcpCall(db, token, "kosu_create_task", {
        tenant_id: h.tenantId,
        project_id: h.projectId,
        title: "書けないはず",
      });
      expect(write.status).toBe(200);
      const writeBody = await j(write);
      expect(writeBody.result.isError).toBe(true);
      expect(writeBody.result.content[0].text).toContain("read-only");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("accepts a kosu:write token for writes", async () => {
    const db = new FakeDb();
    const owner = await setupOwner(db);
    const h = await buildHierarchy(db, owner.cookie);
    const idp = await sharedIdp;
    idp.stubFetch();
    try {
      const token = await signAccessToken(idp, {
        sub: `sub-${owner.accountId}`,
        scope: "kosu:read kosu:write",
      });
      const created = await mcpCall(db, token, "kosu_create_task", {
        tenant_id: h.tenantId,
        project_id: h.projectId,
        title: "OAuth で作成",
      });
      expect(created.status).toBe(200);
      const body = await j(created);
      expect(body.result.isError).toBeUndefined();
      const result = JSON.parse(body.result.content[0].text) as Json;
      expect(result.task.title).toBe("OAuth で作成");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects bad tokens with an invalid_token challenge", async () => {
    const db = new FakeDb();
    const owner = await setupOwner(db);
    await buildHierarchy(db, owner.cookie);
    const idp = await sharedIdp;
    const other = await makeIdp();
    idp.stubFetch();
    try {
      const cases: string[] = [
        // Wrong audience.
        await signAccessToken(idp, {
          sub: `sub-${owner.accountId}`,
          scope: "kosu:read",
          aud: "https://example.com/mcp",
        }),
        // Signed by a different key (kid matches, signature does not).
        await signAccessToken(other, {
          sub: `sub-${owner.accountId}`,
          scope: "kosu:read",
        }),
        // No Kosu scope granted.
        await signAccessToken(idp, {
          sub: `sub-${owner.accountId}`,
          scope: "openid profile",
        }),
        // Expired.
        await signAccessToken(idp, {
          sub: `sub-${owner.accountId}`,
          scope: "kosu:read",
          exp: Math.floor(Date.now() / 1000) - 60,
        }),
      ];
      for (const token of cases) {
        const res = await mcpCall(db, token, "kosu_list_tenants", {});
        expect(res.status).toBe(401);
        expect(res.headers.get("www-authenticate") ?? "").toContain(
          'error="invalid_token"',
        );
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
