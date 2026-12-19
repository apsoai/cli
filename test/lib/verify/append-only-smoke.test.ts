import { afterAll, beforeAll, describe, expect, test } from "@jest/globals";
import * as fs from "fs";
import * as http from "http";
import { AddressInfo } from "net";
import * as path from "path";
import { ApsorcType, parseApsorcV2 } from "../../../src/lib/apsorc-parser";
import { checkEndpoints, Step } from "../../../src/lib/verify";

// apsoai/cli#291: apso test smoke on a service with an appendOnly entity.
const FIXTURE = path.join(__dirname, "..", "..", "fixtures", "append-only.apsorc");
const fixture = (): ApsorcType => JSON.parse(fs.readFileSync(FIXTURE).toString());

/** The requests the stand-in service got, and the steps the check reported. */
interface Run {
  deletes: string[];
  steps: Step[];
}

/**
 * Run the smoke check against a stand-in for the generated service: every
 * route answers as CRUD does, except that the routes of appendOnly entities
 * have no DELETE (404). Each route numbers its rows from 1, as an empty
 * database does.
 * @param {ApsorcType} apsorc - The schema of the service.
 * @param {string[]} appendOnlyRoutes - The routes with no DELETE.
 * @returns {Promise<Run>} The DELETE requests and the steps.
 */
const smoke = async (apsorc: ApsorcType, appendOnlyRoutes: string[]): Promise<Run> => {
  const { entities, relationshipMap } = parseApsorcV2(apsorc);
  const deletes: string[] = [];
  const next = new Map<string, number>();
  const reply = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const [, route, id] = (req.url ?? "/").split("/");
      if (req.method === "DELETE") {
        deletes.push(`/${route}/${id}`);
        return appendOnlyRoutes.includes(route) ? reply(res, 404, { message: "Cannot DELETE" }) : reply(res, 200, {});
      }
      if (req.method === "POST") {
        next.set(route, (next.get(route) ?? 0) + 1);
        return reply(res, 201, { id: next.get(route) });
      }
      return reply(res, 200, id ? { id } : []);
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const steps: Step[] = [];
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await checkEndpoints(base, "typescript", entities, relationshipMap, (step) => {
      steps.push(step);
      return step.ok;
    });
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
  return { deletes, steps };
};

const stepOf = (run: Run, name: RegExp) => run.steps.find((s) => name.test(s.name));

describe("[291.11] the smoke check for a service with an appendOnly entity", () => {
  let run: Run;
  beforeAll(async () => {
    run = await smoke(fixture(), ["AuditEvents"]);
  });

  test("DELETE on the appendOnly row passes when the answer is 404", () => {
    expect(stepOf(run, /^DELETE \/AuditEvents\//)).toMatchObject({ ok: true });
  });

  test("the parent rows the appendOnly row needs are kept, each reported as a skip", () => {
    expect(stepOf(run, /^skip DELETE \/Workspaces\//)).toMatchObject({
      ok: true,
      output: "an appendOnly AuditEvent row still references it",
    });
    expect(stepOf(run, /^skip DELETE \/Organizations\//)).toMatchObject({
      ok: true,
      output: "a kept Workspace row still references it",
    });
    expect(run.deletes.filter((d) => !d.startsWith("/AuditEvents/"))).toEqual([]);
  });

  test("every step passes, so the command exits 0", () => {
    expect(run.steps.filter((s) => !s.ok)).toEqual([]);
  });
});

/** Organization, then the given entities and relationships. */
const schema = (entities: unknown[], relationships: unknown[]): ApsorcType =>
  ({
    version: 2,
    rootFolder: "src",
    language: "typescript",
    apiType: "Rest",
    entities: [{ name: "Organization", created_at: true, fields: [{ name: "name", type: "text" }] }, ...entities],
    relationships,
  } as unknown as ApsorcType);

describe("[291.16] an appendOnly entity that another appendOnly row references", () => {
  let run: Run;
  afterAll(() => undefined);
  beforeAll(async () => {
    run = await smoke(
      schema(
        [
          { name: "AuditBatch", created_at: true, appendOnly: true, fields: [{ name: "label", type: "text" }] },
          { name: "AuditEvent", created_at: true, appendOnly: true, fields: [{ name: "action", type: "text" }] },
        ],
        [
          { from: "AuditBatch", to: "Organization", type: "ManyToOne", index: true },
          { from: "AuditEvent", to: "AuditBatch", type: "ManyToOne", index: true },
        ]
      ),
      ["AuditEvents", "AuditBatches"]
    );
  });

  test("[291.16] DELETE on each appendOnly row is sent and passes when the answer is 404", () => {
    expect(stepOf(run, /^DELETE \/AuditEvents\//)).toMatchObject({ ok: true });
    expect(stepOf(run, /^DELETE \/AuditBatches\//)).toMatchObject({ ok: true });
    expect(stepOf(run, /^skip DELETE \/AuditBatches\//)).toBeUndefined();
  });

  test("[291.16] the Organization row is kept, because an appendOnly AuditBatch row references it", () => {
    expect(stepOf(run, /^skip DELETE \/Organizations\//)).toMatchObject({
      ok: true,
      output: "an appendOnly AuditBatch row still references it",
    });
    expect(run.deletes.filter((d) => d.startsWith("/Organizations/"))).toEqual([]);
  });

  test("[291.16] every step passes, so the command exits 0", () => {
    expect(run.steps.filter((s) => !s.ok)).toEqual([]);
  });
});

describe("[291.17] the row that a foreignKeys entry of an appendOnly entity references", () => {
  let run: Run;
  beforeAll(async () => {
    run = await smoke(
      schema(
        [
          { name: "Workspace", created_at: true, fields: [{ name: "name", type: "text" }] },
          {
            name: "AuditEvent",
            created_at: true,
            appendOnly: true,
            fields: [{ name: "action", type: "text" }],
            foreignKeys: [{ name: "audit_event_org_fk", column: "workspaceId", to: "Organization" }],
          },
        ],
        [{ from: "AuditEvent", to: "Workspace", type: "ManyToOne", index: true }]
      ),
      ["AuditEvents"]
    );
  });

  test("[291.17] the smoke check sends no DELETE to /Organizations/{id}", () => {
    expect(run.deletes.filter((d) => d.startsWith("/Organizations/"))).toEqual([]);
  });

  test("[291.17] the Organization row is reported as a skip with the appendOnly reason", () => {
    expect(stepOf(run, /^skip DELETE \/Organizations\//)).toMatchObject({
      ok: true,
      output: "an appendOnly AuditEvent row still references it",
    });
  });

  test("[291.17] every step passes, so the command exits 0", () => {
    expect(run.steps.filter((s) => !s.ok)).toEqual([]);
  });
});
