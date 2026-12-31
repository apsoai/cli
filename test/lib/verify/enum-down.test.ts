import { expect, describe, test } from "@jest/globals";
import { spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { writePlannedMigration } from "../../../src/lib/ddl/migration-file";
import { verifyMigration } from "../../../src/lib/verify";

// #377: a migration that adds enum values has a down that verify runs.
const repoRoot = path.resolve(__dirname, "../../..");
const binRun = path.join(repoRoot, "bin", "run");
const binDev = path.join(repoRoot, "bin", "dev");
const hasDist = () =>
  fs.existsSync(path.join(repoRoot, "dist", "commands", "migrate.js"));

const member = (role: string[], language?: string) => ({
  version: 2,
  rootFolder: "src",
  apiType: "Rest",
  ...(language && { language }),
  entities: [
    { name: "Member", fields: [{ name: "role", type: "enum", values: role }] },
  ],
  relationships: [],
});
const oldRoles = ["owner", "admin"];
const newRoles = ["owner", "admin", "manager", "viewer"];

const project = (language: "python" | "go") => {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), `apso-cli-377-${language}-`)
  );
  fs.writeFileSync(
    path.join(dir, "baseline.apsorc"),
    JSON.stringify(member(oldRoles, language))
  );
  fs.writeFileSync(
    path.join(dir, ".apsorc"),
    JSON.stringify(member(newRoles, language))
  );
  return dir;
};

const passesDownSteps = async (language: "python" | "go", comments = false) => {
  const dir = project(language);
  try {
    const baselinePath = path.join(dir, "baseline.apsorc");
    if (comments) {
      for (const file of [baselinePath, path.join(dir, ".apsorc")]) {
        const schema = JSON.parse(fs.readFileSync(file).toString());
        schema.storage = { buckets: [{ name: "invoices", public: false }] };
        fs.writeFileSync(file, JSON.stringify(schema).replace("{", "{\n// storage declaration\n"));
      }
    }
    const written = writePlannedMigration(
      dir,
      member(oldRoles) as any,
      "SchemaUpdate",
      path.join(dir, ".apso", "migration-plan.json")
    );
    expect(written.ok).toBe(true);
    const result = await verifyMigration(
      dir,
      baselinePath,
      written.file!,
      binRun
    );
    expect(result.steps).toEqual(
      ["baseline", "migrate", "drift", "down", "down drift"].map((name) =>
        expect.objectContaining({ name, ok: true })
      )
    );
    expect(result.ok).toBe(true);
    for (const s of result.steps)
      expect(s.output ?? "").not.toContain(
        "down refuses to run (irreversible)"
      );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

describe("verifyMigration down steps for an added enum value", () => {
  test.each(["python", "go"] as const)(
    "[461.6] verifies %s migrations with internal schema comments and storage",
    (language) => passesDownSteps(language, true),
    60_000
  );
  test(
    "[377.5] passes the down steps of verifyMigration for Python",
    () => passesDownSteps("python"),
    60_000
  );
  test(
    "[377.8] passes the down steps of verifyMigration for Go",
    () => passesDownSteps("go"),
    60_000
  );
});

interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

const spawnCli = (
  entry: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = {}
): Promise<CommandResult> =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [entry, ...args], {
      cwd,
      env: { ...process.env, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) =>
      resolve({ code: null, stdout, stderr: stderr + error.message })
    );
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });

test("[377.11] apso migrate verifies a Go migration that adds enum values", async () => {
  const dir = project("go");
  try {
    let result: CommandResult;
    if (hasDist()) {
      result = await spawnCli(
        binRun,
        ["migrate", "--baseline", "baseline.apsorc", "--json"],
        dir,
        {
          NODE_ENV: "production",
        }
      );
    } else {
      const gen = await spawnCli(binDev, ["generate", "--language", "go"], dir);
      expect(gen.code).toBe(0);
      result = await spawnCli(
        binDev,
        [
          "migrate",
          "--baseline",
          "baseline.apsorc",
          "--skip-generate",
          "--json",
        ],
        dir
      );
    }
    expect(result.code).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output).toMatchObject({ status: "written", verified: true });
    expect(output.file).toMatch(/^migrations\/[^/]+_schema_update\.sql$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
