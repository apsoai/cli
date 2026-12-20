import { expect, test } from "@jest/globals";
import { readFileSync } from "fs";
import { join } from "path";
import ts from "typescript";

const source = readFileSync(join(__dirname, "../../../src/lib/access/cases.ts"), "utf8");
const start = source.indexOf("async function agentCases");
const end = source.indexOf("\n/**", start);
const js = ts.transpileModule(source.slice(start, end), {
  compilerOptions: { target: ts.ScriptTarget.ES2020 },
}).outputText;

const res = (status: number, text = "", json: unknown = []) => ({ status, text, json });

async function check(readPermission?: string[], ordinary = 200, verification = 200) {
  const checks: { label: string; pass: boolean }[] = [];
  const call = async (method: string, url: string, options: any) => {
    if (options.headers.kind === "key") return res(verification, "", { total: 0 });
    if (options.headers.kind === "user") return res(readPermission ? 403 : ordinary, readPermission ? "Missing permission project:read" : "");
    if (method === "GET" && url.includes("projects")) return res(readPermission ? 403 : 200, readPermission ? "Missing permission project:read" : "");
    return res(403, "This route is not an MCP tool");
  };
  // eslint-disable-next-line no-new-func
  const run = new Function("call", "callerRoles", "refusedAsAgent", "rowsOf", "payloadFor", "parentsOf", "NO_ROLE",
    `${js}; return agentCases;`)(call, () => [], (r: any) => r.status === 403 && r.text.includes("not an MCP tool"),
    (rows: any) => rows, () => ({ title: "unique-attempt" }), () => ({}), "no-role");
  const t = {
    assert: (label: string, pass: boolean) => checks.push({ label, pass }),
    expect: (label: string, response: any, ...statuses: number[]) => checks.push({ label, pass: statuses.includes(response.status) }),
  };
  await run({
    base: "http://local", key: { kind: "key" }, t,
    model: { language: "typescript", entities: [
      { name: "Project", route: "/projects", tools: { list: "list_projects" }, permissions: { read: readPermission } },
      { name: "Note", route: "/notes", tools: {}, permissions: {} },
    ] },
    agent: () => ({ kind: "agent" }), user: () => ({ kind: "user" }),
  }, { value: "1", rows: {} });
  return checks;
}

test("[285.15] an explicit grant refusal matches the ordinary caller", async () => {
  const checks = await check([]);
  expect(checks.filter((c) => c.label.includes("lists through")).every((c) => c.pass)).toBe(true);
});

test("[285.16] R31 fails an ordinary user 401 on an unrestricted route", async () => {
  const checks = await check(undefined, 401);
  expect(checks.find((c) => c.label.includes("[R31] Note: a token"))?.pass).toBe(false);
});

test("[285.17] R30 fails a denied create when verification reads fail", async () => {
  const checks = await check(undefined, 200, 500);
  expect(checks.filter((c) => c.label.includes("no row is stored")).every((c) => !c.pass)).toBe(true);
});
