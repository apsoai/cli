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
      const run = spawnSync(process.execPath, ["scripts/auth-smoke.mjs", "go", "storage-mcp", "storage-policies"], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, NODE_ENV: "production", AUTH_SMOKE_DATABASE_URL: pg, AUTH_SMOKE_RESULTS: output },
        maxBuffer: 8 * 1024 * 1024,
        timeout: 15 * 60_000,
      });
      if (run.status !== 0) throw new Error(run.error?.message ?? `${run.stdout}\n${run.stderr}`);
      checks = (JSON.parse(fs.readFileSync(output).toString()) as { results: Check[] }).results;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 17 * 60_000);

  function passed(id: string) {
    const cases = checks.filter((check) => check.label.includes(`[${id}]`));
    expect(cases.length).toBeGreaterThan(0);
    expect(cases.filter((check) => !check.pass)).toEqual([]);
  }

  test("[471.1] Upload and download a file through hosted MCP", () => passed("471.1"));
  test("[471.2] Reject a caller without the required storage grant", () => passed("471.2"));
  test("[471.3] Reject a scope argument and the key of another service", () => passed("471.3"));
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
  test("[471.17] Use the default tenant for a user with no tenant claim", () => passed("471.17"));
  test("[471.18] Send only a short application token to the platform", () => passed("471.18"));
  test("[471.19] Stop startup when a custom tool uses a storage tool name", () => passed("471.19"));
  test("[471.20] Use only the buckets that .apsorc declares", () => passed("471.20"));
  test("[471.21] Reject invalid tool arguments before a storage request", () => passed("471.21"));
  test("[471.22] List files with a limit, a cursor and a filter", () => passed("471.22"));

  test("[510.1] Refuse each file tool for a bucket with no policy", () => passed("510.1"));
  test("[510.2] Permit the four operations with a policy for any signed-in user", () => passed("510.2"));
  test("[510.3] Refuse an operation that no policy of the bucket names", () => passed("510.3"));
  test("[510.4] Permit a user to use its own folder with a folder policy on sub", () => passed("510.4"));
  test("[510.5] Refuse a file in the folder of another user", () => passed("510.5"));
  test("[510.6] Refuse a file name that can leave the folder of the user", () => passed("510.6"));
  test("[510.7] Refuse a file name with an empty or absent first folder", () => passed("510.7"));
  test("[510.8] Limit list_files to the folder of the user", () => passed("510.8"));
  test("[510.9] Get each page of a folder with limit and cursor", () => passed("510.9"));
  test("[510.10] Share one folder between two users of one organization", () => passed("510.10"));
  test("[510.11] Refuse a user of another organization for that folder", () => passed("510.11"));
  test("[510.12] Refuse a user whose folder claim is absent or not valid", () => passed("510.12"));
  test("[510.13] List the folders of more than one folder policy", () => passed("510.13"));
  test("[510.14] Send each storage request to tenant default", () => passed("510.14"));
  test("[510.15] Keep create_file_link as an operator tool", () => passed("510.15"));
  test("[510.16] Return 401 for a request with no token", () => passed("510.16"));
  test("[510.17] Serve no storage tool on /mcp/internal", () => passed("510.17"));
  test("[510.19] Prove the storage policy rules with apso test access", () => passed("510.19"));
  test("[510.21] Send no file request when the object lookup fails", () => passed("510.21"));
  test("[510.22] Return no file list that the service cannot check", () => passed("510.22"));
  test("[510.23] Permit all files when one of the policies is for any signed-in user", () => passed("510.23"));
});
