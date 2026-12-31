import { beforeAll, describe, expect, test } from "@jest/globals";
import { execFileSync, spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// apsoai/cli#511: "apso test access" on a real generated Python service with
// storage policies. The checks are in scripts/auth-smoke.mjs, leg storage-policies.

const root = path.join(__dirname, "../..");
const pg = (process.env.AUTH_SMOKE_DATABASE_URL || "postgres://127.0.0.1:5432").replace(/\/+$/, "");
const RUN_LIMIT = 10 * 60_000;

type Check = { label: string; pass: boolean; detail?: string };

// Why psql cannot reach the Postgres server; undefined when it can.
function postgresProblem(): string | undefined {
  const probe = spawnSync("psql", [`${pg}/postgres`, "-Atc", "select 1"], { encoding: "utf8", timeout: 10_000 });
  return probe.status === 0 ? undefined : probe.error?.message ?? probe.stderr;
}

// The first interpreter at version 3.11 or later.
function findPython(): string | undefined {
  const names = [process.env.PYTHON, "python3.14", "python3.13", "python3.12", "python3.11", "python3"];
  const supported = "import sys; sys.exit(sys.version_info < (3, 11))";
  return names.find((name) => name && spawnSync(name, ["-c", supported]).status === 0);
}

const problem = postgresProblem();
if (problem) console.warn(`The storage policies suite is skipped: psql cannot connect to Postgres. ${problem}`);

(problem ? describe.skip : describe)("Storage policies of a generated Python service", () => {
  let output = "";
  let code: number | null = null;
  let checks: Check[] = [];

  beforeAll(() => {
    const python = findPython();
    if (!python) throw new Error("Python 3.11 or later is not installed.");
    execFileSync("npx", ["tsc", "-b"], { cwd: root, stdio: "pipe" });
    execFileSync("npm", ["run", "post-build"], { cwd: root, stdio: "pipe" });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-storage-policies-e2e-"));
    const results = path.join(dir, "results.json");
    const env: NodeJS.ProcessEnv = { ...process.env, PYTHON: python, AUTH_SMOKE_DATABASE_URL: pg, AUTH_SMOKE_RESULTS: results };
    // Jest sets "test".
    delete env.NODE_ENV;
    delete env.AUTH_SMOKE_PROJECT;
    try {
      const run = spawnSync(process.execPath, ["scripts/auth-smoke.mjs", "python", "storage-policies"], {
        cwd: root,
        env,
        encoding: "utf8",
        timeout: RUN_LIMIT,
        maxBuffer: 64 * 1024 * 1024,
      });
      code = run.status;
      output = run.stdout + run.stderr;
      if (fs.existsSync(results)) checks = JSON.parse(fs.readFileSync(results).toString()).results;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 12 * 60_000);

  test("[511.19] proves the storage policy rules with apso test access", () => {
    const own = checks.filter((check) => check.label.includes("[511.19]"));
    const failed = own.filter((check) => !check.pass);
    if (failed.length > 0 || !own.some((check) => check.label.endsWith("[511.19] complete")))
      throw new Error(JSON.stringify(failed, null, 2) + "\n" + output.slice(-3000));
    for (const rule of ["R36", "R37", "R38"])
      expect(own.map((check) => check.label)).toContainEqual(expect.stringContaining(`[${rule}] [511.19]`));
  });

  test("each policy case passes and the run exits with code 0", () => {
    if (code !== 0) throw new Error(`exit ${code}\n${output.slice(-3000)}`);
    expect(checks.filter((check) => !check.pass)).toEqual([]);
  });
});
