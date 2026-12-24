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

(available() ? describe : describe.skip)("Go PostgREST-only access over HTTP", () => {
  let checks: Check[];

  beforeAll(() => {
    execFileSync("npx", ["tsc", "-b"], { cwd: root, stdio: "pipe" });
    execFileSync("npm", ["run", "post-build"], { cwd: root, stdio: "pipe" });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-go-postgrest-e2e-"));
    try {
      const output = path.join(dir, "results.json");
      const run = spawnSync(process.execPath, ["scripts/auth-smoke.mjs", "go", "postgrest-only", "graphql-no-auth", "graphql-no-entity"], {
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

  test("[326.1] PostgREST column filters work without a dialect header", () => passed("326.1"));
  test("[326.2] nestjsx parameters return a PostgREST equivalent", () => passed("326.2"));
  test("[326.3] the nestjsx dialect header is refused", () => passed("326.3"));
  test("[326.4] keyed reads refuse legacy joins and headers", () => passed("326.4"));
  test("[326.5] legacy array parameters are refused", () => passed("326.5"));
  test("[326.6] an authenticated tenant caller receives the same refusal", () => passed("326.6"));
  test("[326.7] a list without parameters returns a scoped array", () => passed("326.7"));
  test("[326.8] MCP accepts PostgREST options and column filters", () => passed("326.8"));
});
