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

(available() ? describe : describe.skip)("Go extension access over HTTP", () => {
  let checks: Check[];

  beforeAll(() => {
    execFileSync("npx", ["tsc", "-b"], { cwd: root, stdio: "pipe" });
    execFileSync("npm", ["run", "post-build"], { cwd: root, stdio: "pipe" });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-go-extension-e2e-"));
    try {
      const output = path.join(dir, "results.json");
      const run = spawnSync(process.execPath, ["scripts/auth-smoke.mjs", "go", "scoped-extensions"], {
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

  test("[315.1] the custom Gin route returns its caller's row", () => passed("315.1"));
  test("[315.2] the custom Gin route requires a key and refuses another tenant's row", () => passed("315.2"));
  test("[315.3] a scoped query and count honor both filters", () => passed("315.3"));
  test("[315.4] callers without a tenant get ErrForbidden", () => passed("315.4"));
  test("[315.5] scoped writes keep the tenant and refuse a cross-tenant change", () => passed("315.5"));
  test("[315.6] an authorized audit uses the explicit unscoped query", () => passed("315.6"));
  test("[315.7] a custom route enforces a nested tenant scope", () => passed("315.7"));
  test("[315.8] existing bypass roles and service callers retain access", () => passed("315.8"));
  test("[315.9] both extension helpers enforce entity permissions", () => passed("315.9"));
});
