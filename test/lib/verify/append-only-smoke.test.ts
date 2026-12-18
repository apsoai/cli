import { afterAll, beforeAll, describe, expect, test } from "@jest/globals";
import * as fs from "fs";
import * as http from "http";
import { AddressInfo } from "net";
import * as path from "path";
import { ApsorcType, parseApsorcV2 } from "../../../src/lib/apsorc-parser";
import { checkEndpoints, Step } from "../../../src/lib/verify";

// apsoai/cli#291: apso test smoke on a service with an appendOnly entity.
const FIXTURE = path.join(__dirname, "..", "..", "fixtures", "append-only.apsorc");
const { entities, relationshipMap } = parseApsorcV2(
  JSON.parse(fs.readFileSync(FIXTURE).toString()) as ApsorcType
);

/**
 * A stand-in for the generated service: every route answers as CRUD does,
 * except that /AuditEvents has no DELETE route (404).
 */
const deletes: string[] = [];
let next = 0;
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
      return route === "AuditEvents" ? reply(res, 404, { message: "Cannot DELETE" }) : reply(res, 200, {});
    }
    if (req.method === "POST") return reply(res, 201, { id: `${route}-${++next}` });
    return reply(res, 200, id ? { id } : []);
  });
});

const steps: Step[] = [];
beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await checkEndpoints(base, "typescript", entities, relationshipMap, (step) => {
    steps.push(step);
    return step.ok;
  });
});
afterAll(
  () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
    })
);

describe("[291.11] the smoke check for a service with an appendOnly entity", () => {
  test("DELETE on the appendOnly row passes when the answer is 404", () => {
    const step = steps.find((s) => /^DELETE \/AuditEvents\//.test(s.name));
    expect(step).toMatchObject({ ok: true });
  });

  test("the parent rows the appendOnly row needs are kept, each reported as a skip", () => {
    expect(steps.find((s) => /^skip DELETE \/Workspaces\//.test(s.name))).toMatchObject({
      ok: true,
      output: "an appendOnly AuditEvent row still references it",
    });
    expect(steps.find((s) => /^skip DELETE \/Organizations\//.test(s.name))).toMatchObject({
      ok: true,
      output: "a kept Workspace row still references it",
    });
    expect(deletes.filter((d) => !d.startsWith("/AuditEvents/"))).toEqual([]);
  });

  test("every step passes, so the command exits 0", () => {
    expect(steps.filter((s) => !s.ok)).toEqual([]);
  });
});
