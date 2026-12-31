import { beforeAll, describe, expect, test } from "@jest/globals";
import { execFileSync, spawn, spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// apsoai/cli#485: hosted storage tools of real generated services, against a
// local stub of the platform storage API. The checks are in
// scripts/auth-smoke.mjs, leg storage-lifecycle.

const root = path.join(__dirname, "../..");
const pg = (process.env.AUTH_SMOKE_DATABASE_URL || "postgres://127.0.0.1:5432").replace(/\/+$/, "");
const LANGUAGES = ["typescript", "python", "go"];
const RUN_LIMIT = 10 * 60_000;

type Check = { label: string; pass: boolean; detail?: string };
type Run = { code: number | null; output: string; checks: Check[] };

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

// What stops the run of this language on this machine.
function missingTool(language: string, python?: string): string | undefined {
  if (language === "go" && spawnSync("go", ["version"]).status !== 0) return "Go is not installed.";
  if (language === "python" && !python) return "Python 3.11 or later is not installed.";
  return undefined;
}

function runLeg(language: string, dir: string): Promise<Run> {
  const python = findPython();
  const missing = missingTool(language, python);
  if (missing) return Promise.resolve({ code: null, output: missing, checks: [] });

  const results = path.join(dir, `${language}.json`);
  const env: NodeJS.ProcessEnv = { ...process.env, AUTH_SMOKE_DATABASE_URL: pg, AUTH_SMOKE_RESULTS: results };
  if (python) env.PYTHON = python;
  // Jest sets "test", and "production" makes npm install omit the TypeScript compiler.
  delete env.NODE_ENV;
  // One shared project folder cannot hold three languages.
  delete env.AUTH_SMOKE_PROJECT;

  return new Promise((resolve) => {
    // Its own process group, so a stop also reaches the generated services.
    const child = spawn(process.execPath, ["scripts/auth-smoke.mjs", language, "storage-lifecycle"], {
      cwd: root,
      env,
      detached: true,
    });
    let output = "";
    const signal = (name: NodeJS.Signals) => {
      try {
        process.kill(-child.pid!, name);
      } catch {
        // The group has ended.
      }
    };
    let stopped = false;
    const finish = (code: number | null) => {
      clearTimeout(stop);
      const checks = fs.existsSync(results) ? (JSON.parse(fs.readFileSync(results).toString()) as { results: Check[] }).results : [];
      resolve({ code, output, checks });
    };
    const stop = setTimeout(() => {
      stopped = true;
      output += "\nThe run did not end in 10 minutes.";
      signal("SIGTERM");
      // The run can end before the services of its group, so the group always gets the second signal.
      setTimeout(() => {
        signal("SIGKILL");
        finish(null);
      }, 5000);
    }, RUN_LIMIT);
    const collect = (chunk: Buffer) => {
      output += chunk;
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.on("error", (error) => {
      output += error.message;
      finish(null);
    });
    child.on("close", (code) => {
      if (!stopped) finish(code);
    });
  });
}

const problem = postgresProblem();
if (problem) console.warn(`The storage lifecycle suite is skipped: psql cannot connect to Postgres. ${problem}`);

(problem ? describe.skip : describe)("Hosted storage tools of generated services", () => {
  const runs: Record<string, Run> = {};

  beforeAll(async () => {
    execFileSync("npx", ["tsc", "-b"], { cwd: root, stdio: "pipe" });
    execFileSync("npm", ["run", "post-build"], { cwd: root, stdio: "pipe" });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-storage-lifecycle-e2e-"));
    try {
      await Promise.all(
        LANGUAGES.map(async (language) => {
          runs[language] = await runLeg(language, dir);
        })
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 12 * 60_000);

  function passed(language: string, id: string) {
    const run = runs[language];
    const checks = run.checks.filter((check) => check.label.includes(`[${id}]`));
    const failed = checks.filter((check) => !check.pass);
    const complete = checks.some((check) => check.label.endsWith(`[${id}] complete`));
    if (failed.length > 0 || !complete)
      throw new Error(
        `${language} [${id}] ${complete ? "failed" : "did not complete"}: ${JSON.stringify(failed, null, 2)}\n${run.output.slice(-3000)}`
      );
  }

  test.each(LANGUAGES)("[485.1] Serve storage tools from a new generated service (%s)", (language) => passed(language, "485.1"));
  test.each(LANGUAGES)("[485.2] Preserve a file and tool registration after regeneration and restart (%s)", (language) => passed(language, "485.2"));
  test.each(LANGUAGES)("[485.3] Add storage tools to an existing service after regeneration (%s)", (language) => passed(language, "485.3"));
  test.each(LANGUAGES)("[485.4] Reject a file request from another tenant (%s)", (language) => passed(language, "485.4"));
  test.each(LANGUAGES)("[485.5] Refuse deletion without the required storage grant (%s)", (language) => passed(language, "485.5"));
  test.each(LANGUAGES)("[485.6] Delete one file version and preserve the remaining version (%s)", (language) => passed(language, "485.6"));
  test.each(LANGUAGES)("[485.7] Preserve a service without storage (%s)", (language) => passed(language, "485.7"));

  test("each run exits with code 0", () => {
    const failed = LANGUAGES.filter((language) => runs[language].code !== 0);
    if (failed.length > 0)
      throw new Error(failed.map((language) => `${language}: exit ${runs[language].code}\n${runs[language].output.slice(-3000)}`).join("\n\n"));
    expect(failed).toEqual([]);
  });
});
