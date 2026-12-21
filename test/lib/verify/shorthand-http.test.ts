import { describe, expect, test } from "@jest/globals";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { run, smokeTest, SMOKE_KEY } from "../../../src/lib/verify";
import { ticketApsorc } from "../../helpers/ticket-apsorc";

// apsoai/cli#296: the request DTOs of a generated TypeScript service refuse a
// value outside a field shorthand with 400, before the database sees it.
// Needs a scaffolded service with node_modules, like project-parity.test.ts:
//   npm run build && APSO_PARITY_PROJECT=/path/to/service npm test -- shorthand-http
const project = process.env.APSO_PARITY_PROJECT;
// Under NODE_ENV=test oclif loads src/*.ts; the generate step must run dist/.
process.env.NODE_ENV = "production";
const cliBin = path.join(__dirname, "../../../bin/run");

type Res = { status: number; body: string };
const call = (base: string, method: string, route: string, body?: unknown) =>
  new Promise<Res>((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    http
      .request(
        base + route,
        {
          method,
          headers: {
            "x-api-key": SMOKE_KEY,
            ...(data && { "content-type": "application/json", "content-length": Buffer.byteLength(data) }),
          },
        },
        (res) => {
          let text = "";
          res.on("data", (d) => {
            text += d;
          });
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
        }
      )
      .on("error", reject)
      .end(data);
  });
const rows = (res: Res): { status: string; quantity: number }[] => {
  const parsed = JSON.parse(res.body);
  return Array.isArray(parsed) ? parsed : parsed.data;
};

(project ? describe : describe.skip)("field shorthands over HTTP", () => {
  test(
    "a create outside values and an update above max get 400 and change no row",
    async () => {
      const copy = fs.mkdtempSync(path.join(os.tmpdir(), "apso-shorthand-http-"));
      try {
        fs.cpSync(project!, copy, {
          recursive: true,
          filter: (src) => !["node_modules", "dist", ".git"].includes(path.relative(project!, src).split(path.sep)[0]),
        });
        fs.symlinkSync(path.join(project!, "node_modules"), path.join(copy, "node_modules"), "dir");
        fs.rmSync(path.join(copy, "src", "autogen"), { recursive: true, force: true });
        fs.writeFileSync(
          path.join(copy, ".apsorc"),
          JSON.stringify(
            ticketApsorc([
              { name: "status", type: "varchar", values: ["open", "closed"] },
              { name: "quantity", type: "integer", min: 0, max: 100 },
            ])
          )
        );
        const generated = await run(process.execPath, [cliBin, "generate", "--skip-format", "--language", "typescript"], copy);
        expect(generated.output).not.toMatch(/error/i);
        expect(generated.ok).toBe(true);

        const seen: Record<string, Res> = {};
        const result = await smokeTest(copy, [], {}, {
          timeoutMs: 120_000,
          check: async (base) => {
            seen.badCreate = await call(base, "POST", "/Tickets", { status: "deleted", quantity: 1 });
            seen.afterBadCreate = await call(base, "GET", "/Tickets");
            seen.create = await call(base, "POST", "/Tickets", { status: "open", quantity: 5 });
            const id = JSON.parse(seen.create.body).id;
            seen.badUpdate = await call(base, "PATCH", `/Tickets/${id}`, { quantity: 101 });
            seen.afterBadUpdate = await call(base, "GET", `/Tickets/${id}`);
          },
        });
        expect(result.steps.filter((s) => !s.ok)).toEqual([]);

        // The create outside values.
        expect(seen.badCreate.status).toBe(400);
        expect(seen.badCreate.body).toContain("status");
        expect(rows(seen.afterBadCreate)).toEqual([]);
        // The update above max.
        expect(seen.create.status).toBe(201);
        expect(seen.badUpdate.status).toBe(400);
        expect(JSON.parse(seen.afterBadUpdate.body).quantity).toBe(5);
      } finally {
        fs.rmSync(copy, { recursive: true, force: true });
      }
    },
    600_000
  );
});
