import { beforeAll, describe, expect, test } from "@jest/globals";
import { execFileSync, spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const root = path.join(__dirname, "../..");
const pg = (process.env.AUTH_SMOKE_DATABASE_URL || "postgres://127.0.0.1:5432").replace(/\/+$/, "");

function available(): boolean {
  try {
    execFileSync("go", ["version"], { stdio: "ignore" });
    execFileSync("psql", [`${pg}/postgres`, "-Atc", "select 1"], { stdio: "ignore", timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

type Check = { label: string; pass: boolean; detail?: string };

(available() ? describe : describe.skip)("Go storage tools over hosted MCP", () => {
  let checks: Check[];

  beforeAll(() => {
    execFileSync("npx", ["tsc", "-b"], { cwd: root, stdio: "pipe" });
    execFileSync("npm", ["run", "post-build"], { cwd: root, stdio: "pipe" });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-go-storage-e2e-"));
    try {
      const output = path.join(dir, "results.json");
      const run = spawnSync(process.execPath, ["scripts/auth-smoke.mjs", "go", "storage-mcp"], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, NODE_ENV: "production", AUTH_SMOKE_DATABASE_URL: pg, AUTH_SMOKE_RESULTS: output },
        maxBuffer: 8 * 1024 * 1024,
        timeout: 10 * 60_000,
      });
      if (run.status !== 0) throw new Error(run.error?.message ?? `${run.stdout}\n${run.stderr}`);
      checks = (JSON.parse(fs.readFileSync(output).toString()) as { results: Check[] }).results;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 12 * 60_000);

  function passed(id: string) {
    const cases = checks.filter((check) => check.label.includes(`[${id}]`));
    expect(cases.length).toBeGreaterThan(0);
    expect(cases.filter((check) => !check.pass)).toEqual([]);
  }

  test("[471.1] Upload and download a file through hosted MCP", () => passed("471.1"));
  test("[471.2] Reject a caller without the required storage grant", () => passed("471.2"));
  test("[471.3] Reject access to another tenant or provisioned service", () => passed("471.3"));
  test("[471.4] Omit create_file_link when the platform refuses the operator", () => passed("471.4"));
  test("[471.5] Create a file link after platform authorization", () => passed("471.5"));
  test("[471.6] Keep the operator session out of the service", () => passed("471.6"));
  test("[471.7] Delete only the selected file version", () => passed("471.7"));
  test("[471.8] Retain storage tools after regeneration", () => passed("471.8"));
  test("[471.9] Preserve generated services without storage", () => passed("471.9"));
  test("[471.10] Serve no storage tool to a service caller", () => passed("471.10"));
  test("[471.11] List no storage tools without a valid storage configuration", () => passed("471.11"));
  test("[471.14] Report a transfer that cannot complete", () => passed("471.14"));
  test("[471.15] Remove the storage tools when the declaration is removed", () => passed("471.15"));
  test("[471.16] Download the selected file version", () => passed("471.16"));
  test("[471.17] Use the default tenant only for a service without tenants", () => passed("471.17"));
  test("[471.18] Send only a short application token to the platform", () => passed("471.18"));
  test("[471.19] Stop startup when a custom tool uses a storage tool name", () => passed("471.19"));
  test("[471.20] Use only the buckets that .apsorc declares", () => passed("471.20"));
  test("[471.21] Reject invalid tool arguments before a storage request", () => passed("471.21"));
  test("[471.22] List files with a limit, a cursor and a filter", () => passed("471.22"));
});
