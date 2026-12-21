import { describe, expect, test } from "@jest/globals";
import { randomUUID } from "crypto";
import * as http from "http";
import { AddressInfo } from "net";
import { buildModel, runAccessCases } from "../../../src/lib/access/cases";
import { Checker } from "../../../src/lib/access/report";
import { ApsorcType, parseApsorcV2 } from "../../../src/lib/apsorc-parser";

// apsoai/cli#291: the access cases for an appendOnly entity.
const schema = (generatedKey: boolean, permissions?: Record<string, string[]>) =>
  parseApsorcV2({
    version: 2,
    entities: [
      {
        name: "AuditEvent",
        created_at: true,
        appendOnly: true,
        primaryKeyType: "uuid",
        // null: no default, so every create sends the id it chooses.
        ...(generatedKey ? {} : { primaryKeyDefault: null }),
        scopeBy: "workspaceId",
        mcp: true,
        ...(permissions ? { permissions } : {}),
        fields: [
          { name: "action", type: "text" },
          { name: "workspaceId", type: "text" },
        ],
      },
    ],
    relationships: [],
  } as unknown as ApsorcType);

const KEY = "apso-append-only-key";
// The body of every refused write to an appendOnly row, so the test can find
// each case that saw one.
const REFUSED = "no such route (appendOnly)";
const CONFLICT = "key exists (appendOnly)";
const ROUTE = "/AuditEvents";

interface Recorded {
  label: string;
  pass: boolean;
  ok?: number[];
  status?: number;
  text?: string;
}


interface Run {
  recorded: Recorded[];
  /** Every PATCH, PUT and DELETE the cases sent. */
  writes: string[];
  model: ReturnType<typeof buildModel>;
  /** The rows the stand-in holds at the end. */
  rows: Record<string, any>[];
}

const reply = (res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
};

/**
 * One request to a stand-in for a generated TypeScript service with an
 * appendOnly AuditEvent: list, get and create, rows limited to the caller's
 * tenant, and 404 for PATCH, PUT and DELETE. A create that names an existing
 * key answers 409, whether the caller chooses the key or the database
 * generates it (the generated controller checks a generated key before
 * @apso/crud drops it from the body). A user's identity is the JSON in
 * x-test-user.
 */
const answer = (
  state: { rows: Record<string, any>[]; writes: string[]; generatedKey: boolean; page?: number },
  req: http.IncomingMessage,
  res: http.ServerResponse,
  data: string
) => {
  const send = (status: number, body: unknown, headers: Record<string, string> = {}) => reply(res, status, body, headers);
  const url = new URL(req.url ?? "/", "http://x");
  if (url.pathname === "/health") return send(200, { ok: true });
  const key = req.headers["x-api-key"];
  let user: { tenant?: string } | undefined;
  try {
    user = req.headers["x-test-user"] ? JSON.parse(String(req.headers["x-test-user"])) : undefined;
  } catch {
    return send(401, "bad token");
  }
  if ((key !== undefined && key !== KEY) || (!key && !user)) return send(401, "unauthorized");
  if (!url.pathname.startsWith(ROUTE)) return send(404, "not found");
  const id = decodeURIComponent(url.pathname.slice(ROUTE.length + 1));
  const service = key === KEY;
  if (!service && !user?.tenant) return send(403, "no tenant");
  const visible = state.rows.filter((r) => service || r.workspaceId === user?.tenant);
  if (["PATCH", "PUT", "DELETE"].includes(req.method ?? "")) {
    state.writes.push(`${req.method} ${url.pathname}`);
    return send(404, REFUSED);
  }
  if (req.method === "GET" && !id) {
    // A list with no limit is one page; a longer list answers 206.
    const page = state.page && !url.searchParams.has("limit") ? visible.slice(0, state.page) : visible;
    const status = page.length < visible.length ? 206 : 200;
    return send(status, page, { "content-range": `0-${Math.max(page.length - 1, 0)}/${visible.length}` });
  }
  if (req.method === "GET") {
    const row = visible.find((r) => r.id === id);
    return row ? send(200, row) : send(404, "not found");
  }
  if (req.method !== "POST") return send(405, "method not allowed");
  const body = data ? JSON.parse(data) : {};
  const sent: Record<string, any>[] = id === "bulk" ? body.bulk ?? [] : [body];
  if (sent.some((b) => b.id !== undefined && state.rows.some((r) => r.id === b.id))) return send(409, CONFLICT);
  const bodies = sent.map((b) => (state.generatedKey ? { ...b, id: undefined } : b));
  const made = bodies.map((b) => ({
    ...b,
    id: b.id ?? randomUUID(),
    ...(service ? {} : { workspaceId: user!.tenant }),
  }));
  state.rows.push(...made);
  return send(201, id === "bulk" ? made : made[0]);
};

/** Run every access case against the stand-in and record each one. */
async function runCases(
  generatedKey: boolean,
  options: { permissions?: Record<string, string[]>; page?: number } = {}
): Promise<Run> {
  const { entities, relationshipMap } = schema(generatedKey, options.permissions);
  const state = { rows: [] as Record<string, any>[], writes: [] as string[], generatedKey, page: options.page };
  const server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (d) => {
      data += d;
    });
    req.on("end", () => answer(state, req, res, data));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const recorded: Recorded[] = [];
  const checker: Checker = {
    failures: [],
    expect(label, res, ...ok) {
      const pass = ok.includes(res.status);
      recorded.push({ label, pass, ok, status: res.status, text: res.text });
      return pass;
    },
    assert(label, pass) {
      recorded.push({ label, pass });
      return pass;
    },
  };
  const model = buildModel(entities, relationshipMap, "typescript", options.permissions ? {} : undefined);
  try {
    await runAccessCases({
      base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      model,
      t: checker,
      key: { "x-api-key": KEY },
      user: (caller = {}) => ({ "x-test-user": JSON.stringify(caller) }),
      roles: options.permissions !== undefined,
      mcp: async () => ({
        listTools: async () => ["list_audit_events", "get_audit_event", "create_audit_event"],
        callTool: async () => ({ error: "refused" }),
      }),
    });
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
  return { recorded, writes: state.writes, model, rows: state.rows };
}

const passed = (run: Run, pattern: RegExp) => run.recorded.filter((r) => pattern.test(r.label) && r.pass);

describe("[291.10] the access cases for an appendOnly entity", () => {
  let run: Run;
  test("[291.10] run against a stand-in service", async () => {
    run = await runCases(false);
  }, 60_000);

  test("[291.10] buildModel marks the entity appendOnly with no update or delete tool", () => {
    const [entity] = run.model.entities;
    expect(entity.appendOnly).toBe(true);
    expect(entity.tools).toEqual({
      list: "list_audit_events",
      get: "get_audit_event",
      create: "create_audit_event",
    });
  });

  test("[291.10] PATCH, PUT and DELETE on a row answer 404 with the API key and with a user token", () => {
    for (const method of ["PATCH", "PUT", "DELETE"])
      for (const who of ["the API key", "a user token"])
        expect(passed(run, new RegExp(`AuditEvent: ${method} .* with ${who} answers 404`))).toHaveLength(1);
  });

  test("[291.10] the row is unchanged after those requests", () => {
    expect(passed(run, /AuditEvent: the row is unchanged after PATCH, PUT and DELETE/)).toHaveLength(1);
  });

  test("[291.10] the MCP tool list has no update or delete tool", () => {
    expect(
      passed(run, /mcp: AuditEvent is appendOnly, so no update_audit_event or delete_audit_event tool is listed/)
    ).toHaveLength(1);
  });

  test("[291.10] no case expects 200 or 403 for an update, replace or delete of an AuditEvent row", () => {
    const refused = run.recorded.filter((r) => r.text === REFUSED);
    expect(refused.length).toBeGreaterThanOrEqual(6);
    for (const r of refused) {
      expect([r.label, r.ok]).toEqual([r.label, expect.not.arrayContaining([200])]);
      expect([r.label, r.ok]).toEqual([r.label, expect.not.arrayContaining([403])]);
      expect([r.label, r.ok]).toEqual([r.label, expect.arrayContaining([404])]);
    }
    // Every write the cases sent was one of those expectations: no cleanup
    // DELETE, and no update whose answer is not checked.
    expect(run.writes).toHaveLength(refused.length);
  });

  test("[291.13] a create that names the key of an existing row answers 409 and leaves the row unchanged", () => {
    const conflict = run.recorded.filter((r) => r.text === CONFLICT);
    expect(conflict).toHaveLength(4);
    for (const result of conflict) expect(result).toMatchObject({ pass: true, ok: [409] });
    for (const method of ["POST", "bulk POST"])
      for (const who of ["the API key", "a user token"])
        expect(conflict.filter((r) => r.label.includes(`(${method} with ${who}, appendOnly)`))).toHaveLength(1);
    expect(passed(run, /AuditEvent: the row is unchanged after a create that names its key/)).toHaveLength(4);
  });
});

describe("[291.13] the access cases for an appendOnly entity with a generated uuid key", () => {
  let run: Run;
  test("[291.13] run against a stand-in service", async () => {
    run = await runCases(true);
  }, 60_000);

  test("[291.13] a create that names the generated key of an existing row answers 409 and leaves the row unchanged", () => {
    const conflict = run.recorded.filter((r) => r.text === CONFLICT);
    expect(conflict).toHaveLength(4);
    for (const result of conflict) expect(result).toMatchObject({ pass: true, ok: [409] });
    for (const method of ["POST", "bulk POST"])
      for (const who of ["the API key", "a user token"])
        expect(conflict.filter((r) => r.label.includes(`(${method} with ${who}, appendOnly)`))).toHaveLength(1);
    expect(passed(run, /AuditEvent: a create that names the key of an existing row answers 409/)).toHaveLength(4);
    expect(passed(run, /AuditEvent: the row is unchanged after a create that names its key/)).toHaveLength(4);
  });
});

describe("[291.10] the permission cases for a scoped appendOnly entity whose rows fill more than one page", () => {
  test("[291.10] the reader role can list when the list answers 206 with its first page", async () => {
    // A generated TypeScript list has a default page of 25 rows. This stand-in
    // holds fewer rows, so its page is 10 to show the same 206.
    const run = await runCases(false, { permissions: { read: ["member"] }, page: 10 });
    const list = run.recorded.filter((r) => /AuditEvent: the "member" role can list/.test(r.label));
    expect(list).toHaveLength(1);
    // tenantScope keeps the appendOnly rows it creates, so the page is full.
    expect(run.rows.filter((r) => r.workspaceId === "apso-access-1").length).toBeGreaterThan(10);
    expect(list[0]).toMatchObject({ status: 206, pass: true });
  }, 60_000);
});
