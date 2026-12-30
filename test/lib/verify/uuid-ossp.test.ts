import { expect, describe, test } from "@jest/globals";
import { spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { verifyMigration } from "../../../src/lib/verify";

const repoRoot = path.resolve(__dirname, "../../..");
const binRun = path.join(repoRoot, "bin", "run");
const binDev = path.join(repoRoot, "bin", "dev");
const hasDist = () => fs.existsSync(path.join(repoRoot, "dist", "commands", "migrate.js"));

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
    child.on("error", (error) => {
      resolve({ code: null, stdout, stderr: stderr + error.message });
    });
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });

const makeProject = (language: "python" | "go") => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `apso-cli-350-${language}-`));
  const workspace = {
    name: "Workspace",
    fields: [{ name: "name", type: "text" }],
  };
  const baseline = {
    version: 2,
    rootFolder: "src",
    apiType: "Rest",
    language,
    entities: [workspace],
    relationships: [],
  };
  const current = {
    ...baseline,
    entities: [
      workspace,
      {
        name: "Project",
        primaryKeyType: "uuid",
        fields: [{ name: "name", type: "text" }],
      },
    ],
    relationships: [{ from: "Project", to: "Workspace", type: "ManyToOne" }],
  };
  fs.writeFileSync(path.join(dir, "baseline.apsorc"), JSON.stringify(baseline));
  fs.writeFileSync(path.join(dir, ".apsorc"), JSON.stringify(current));
  return dir;
};

const runMigrate = async (language: "python" | "go", dir: string): Promise<CommandResult> => {
  if (hasDist()) {
    return spawnCli(
      binRun,
      ["migrate", "--baseline", "baseline.apsorc", "--json"],
      dir,
      { NODE_ENV: "production" }
    );
  }
  const gen = await spawnCli(binDev, ["generate", "--language", language], dir);
  if (gen.code !== 0) return gen;
  return spawnCli(
    binDev,
    ["migrate", "--baseline", "baseline.apsorc", "--skip-generate", "--json"],
    dir
  );
};

describe("apso migrate uuid-ossp verification", () => {
  test("[350.1] verifies a Python migration that adds a uuid-keyed entity", async () => {
    const dir = makeProject("python");
    try {
      const result = await runMigrate("python", dir);
      expect(result.code).toBe(0);
      const output = JSON.parse(result.stdout);
      expect(output).toMatchObject({ status: "written", verified: true });
      expect(output.file).toMatch(/^alembic\/versions\/[^/]+_schema_update\.py$/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("[350.2] verifies a Go migration that adds a uuid-keyed entity", async () => {
    const dir = makeProject("go");
    try {
      const result = await runMigrate("go", dir);
      expect(result.code).toBe(0);
      const output = JSON.parse(result.stdout);
      expect(output).toMatchObject({ status: "written", verified: true });
      expect(output.file).toMatch(/^migrations\/[^/]+_schema_update\.sql$/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("[350.7] passes TypeScript verifyMigration seed, count and check steps with a uuid default", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-cli-350-ts-"));
    try {
      fs.symlinkSync(
        path.join(repoRoot, "node_modules"),
        path.join(dir, "node_modules"),
        "dir"
      );
      const apsorc = {
        version: 2,
        rootFolder: "src",
        apiType: "Rest",
        language: "typescript",
        entities: [
          {
            name: "Workspace",
            primaryKeyType: "uuid",
            fields: [{ name: "name", type: "text" }],
          },
        ],
        relationships: [],
      };
      const baselinePath = path.join(dir, "baseline.apsorc");
      fs.writeFileSync(baselinePath, JSON.stringify(apsorc));
      fs.writeFileSync(
        path.join(dir, ".apsorc"),
        JSON.stringify({ ...apsorc, storage: { buckets: [{ name: "invoices" }] } }).replace("{", "{\n// storage declaration\n")
      );

      fs.mkdirSync(path.join(dir, "src", "migrations"), { recursive: true });
      fs.mkdirSync(path.join(dir, "dist", "migrations"), { recursive: true });
      fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });

      fs.writeFileSync(
        path.join(dir, "src", "orm.config.ts"),
        "export const driver = 'PGliteDriver';\n"
      );
      fs.writeFileSync(
        path.join(dir, "dist", "orm.config.js"),
        [
          "module.exports = {",
          "  setOptions() {},",
          "  async initialize() {},",
          "  async runMigrations() { return [{ name: 'UuidCheckMigration' }]; },",
          "  async destroy() {},",
          "};",
        ].join("\n")
      );
      const migrationFile = "src/migrations/1700000000000-uuid-check-migration.ts";
      fs.writeFileSync(
        path.join(dir, migrationFile),
        "export class UuidCheckMigration {}\n"
      );
      fs.writeFileSync(
        path.join(dir, "dist", "migrations", "1700000000000-uuid-check-migration.js"),
        "exports.UuidCheckMigration = class UuidCheckMigration {};\n"
      );
      fs.writeFileSync(
        path.join(dir, "scripts", "typeorm.js"),
        [
          'const { PGlite } = require("@electric-sql/pglite");',
          'const { uuid_ossp } = require("@electric-sql/pglite/contrib/uuid_ossp");',
          "(async () => {",
          '  if (process.argv.includes("schema:sync")) {',
          "    const db = new PGlite(process.env.PGLITE_DATA_DIR, { extensions: { uuid_ossp } });",
          '    await db.exec(\'CREATE EXTENSION IF NOT EXISTS "uuid-ossp"; CREATE TABLE "workspace" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "name" text NOT NULL, PRIMARY KEY ("id"));\');',
          "    await db.close();",
          "  }",
          "})().catch((error) => {",
          "  console.error(error);",
          "  process.exit(1);",
          "});",
        ].join("\n")
      );
      fs.writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({
          name: "uuid-ossp-ts-fixture",
          private: true,
          scripts: {
            build: "node -e \"process.exit(0)\"",
            typeorm: "node scripts/typeorm.js",
          },
        })
      );
      const stubCli = path.join(dir, "scripts", "cli.js");
      fs.writeFileSync(stubCli, "process.exit(0);\n");

      const seedFile = path.join(dir, "seed.sql");
      const checkFile = path.join(dir, "checks.sql");
      fs.writeFileSync(seedFile, `INSERT INTO "workspace" ("name") VALUES ('Acme');\n`);
      fs.writeFileSync(
        checkFile,
        [
          `SELECT bool_and("id" IS NOT NULL) AS ok, 'workspace id generated' AS label FROM "workspace";`,
          `SELECT uuid_generate_v4() IS NOT NULL AS ok, 'uuid_generate_v4 callable' AS label;`,
        ].join("\n")
      );

      const result = await verifyMigration(dir, baselinePath, migrationFile, stubCli, {
        seedFile,
        checkFile,
      });
      expect(result.ok).toBe(true);
      expect(result.steps).toContainEqual(expect.objectContaining({ name: "seed", ok: true }));
      expect(result.steps).toContainEqual(expect.objectContaining({ name: "count", ok: true }));
      expect(result.steps).toContainEqual(expect.objectContaining({ name: "check", ok: true }));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
