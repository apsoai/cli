/**
 * Pre-deploy checks for a generated service: generate the migration from the
 * deployed schema, run it and check for drift (on PGlite), and smoke test the
 * endpoints. The CLI and the in-browser editor (which runs
 * the CLI in a WebContainer) share these steps.
 */

import { ChildProcess, spawn } from "child_process";
import { randomBytes, randomUUID } from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import pluralize from "pluralize";
import { parseApsorcV1, parseApsorcV2, readApsorcFile } from "../apsorc-parser";
import { literal, schemaDdl, tableName } from "../ddl";
import { catalogDiff, readCatalog } from "../ddl/catalog";
import { migrationSql, typeormMigration } from "../ddl/migration-file";
import { Entity } from "../types/entity";
import { TargetLanguage } from "../types/generator";
import { RelationshipMap } from "../types/relationship";
import { LOCK_PATH } from "../utils/autogen-lock";
import { kebabCase } from "../utils/casing";
import { PlannedEntity, planCrud, planNestedInserts } from "./crud-plan";
import { isAppendOnly } from "../guards";
import { Finding, reviewMigration } from "./review";

export interface Step {
  name: string;
  ok: boolean;
  output?: string;
}

// eslint-disable-next-line no-control-regex
const plain = (s: string) => s.replace(/\u001B\[[\d;]*m/g, "");
const tail = (s: string, n = 4000) => {
  const p = plain(s);
  return p.length > n ? p.slice(-n) : p;
};

export function run(
  cmd: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = {}
): Promise<{ ok: boolean; output: string; error?: NodeJS.ErrnoException }> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd, env: { ...process.env, ...env } });
    let output = "";
    p.stdout.on("data", (d) => {
      output += d;
    });
    p.stderr.on("data", (d) => {
      output += d;
    });
    p.on("error", (e) => resolve({ ok: false, output: output + e.message, error: e }));
    p.on("close", (code) => resolve({ ok: code === 0, output }));
  });
}

/** Env that points the service's orm.config at a file-backed PGlite database. */
export const pgliteEnv = (dataDir: string): NodeJS.ProcessEnv => ({
  DATABASE_TYPE: "pglite",
  DATABASE_SYNC: "false",
  DATABASE_LOGGING: "false",
  PGLITE_DATA_DIR: dataDir,
});

const typeorm = (cwd: string, args: string[], env: NodeJS.ProcessEnv) =>
  run(
    "npm",
    ["run", "typeorm", "--", ...args, "-d", "./dist/orm.config.js"],
    cwd,
    env
  );

const build = (cwd: string) => run("npm", ["run", "build"], cwd);

const step = (name: string, r: { ok: boolean; output: string }): Step => ({
  name,
  ok: r.ok,
  output: r.ok ? undefined : tail(r.output),
});

/**
 * Load the deployed schema into a fresh PGlite database at dataDir: scaffold
 * the baseline .apsorc in a copy of the project (sharing node_modules), build
 * it, and schema:sync.
 */
export async function buildBaseline(
  projectDir: string,
  baselineApsorc: string,
  dataDir: string,
  cliBin: string
): Promise<Step> {
  try {
    const { apsorc } = readApsorcFile(baselineApsorc);
    const parsed = apsorc.version === 1 ? parseApsorcV1(apsorc) : parseApsorcV2(apsorc);
    if (parsed.entities.length === 0) return { name: "baseline", ok: true };
  } catch (error) {
    return { name: "baseline", ok: false, output: (error as Error).message };
  }
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), "apso-baseline-"));
  try {
    fs.cpSync(projectDir, copy, {
      recursive: true,
      filter: (src) => {
        const relative = path.relative(projectDir, src);
        // The scratch service generates a different schema from an empty autogen tree.
        return relative !== path.normalize(LOCK_PATH) &&
          !["node_modules", "dist", ".git"].includes(relative.split(path.sep)[0]);
      },
    });
    fs.symlinkSync(
      path.join(projectDir, "node_modules"),
      path.join(copy, "node_modules"),
      "dir"
    );
    fs.copyFileSync(baselineApsorc, path.join(copy, ".apsorc"));
    // The CLI rebuilds src/autogen from the entities present; a stale one fails the build.
    fs.rmSync(path.join(copy, "src", "autogen"), {
      recursive: true,
      force: true,
    });

    const gen = await run(
      process.execPath,
      [cliBin, "generate", "--skip-format", "--language", "typescript"],
      copy,
      {
        HOME: copy,
        USERPROFILE: copy,
        DO_NOT_TRACK: "1",
        ...Object.fromEntries(Object.keys(process.env).filter((key) => /^apso_/i.test(key)).map((key) => [key, undefined])),
      }
    );
    if (!gen.ok) return step("baseline", gen);
    const built = await build(copy);
    if (!built.ok) return step("baseline", built);
    return step(
      "baseline",
      await typeorm(copy, ["schema:sync"], pgliteEnv(dataDir))
    );
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
}

export interface GenerateResult {
  ok: boolean;
  needed: boolean;
  file?: string;
  steps: Step[];
  /** Statements in the generated migration that lose data or fail on rows. */
  findings?: Finding[];
}

/** Generate a migration from the deployed schema (baselineApsorc) to the project's entities. */
export async function generateMigration(
  projectDir: string,
  baselineApsorc: string,
  name: string,
  cliBin: string
): Promise<GenerateResult> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-pglite-"));
  const steps: Step[] = [];
  try {
    const baseline = await buildBaseline(
      projectDir,
      baselineApsorc,
      dataDir,
      cliBin
    );
    steps.push(baseline);
    if (!baseline.ok) return { ok: false, needed: false, steps };
    const built = await build(projectDir);
    steps.push(step("build", built));
    if (!built.ok) return { ok: false, needed: false, steps };

    const migrationsDir = path.join(projectDir, "src", "migrations");
    fs.mkdirSync(migrationsDir, { recursive: true });
    const before = new Set(fs.readdirSync(migrationsDir));
    const gen = await typeorm(
      projectDir,
      ["migration:generate", `./src/migrations/${name}-migration`],
      pgliteEnv(dataDir)
    );
    if (/No changes in database schema were found/.test(gen.output)) {
      steps.push({ name: "generate", ok: true });
      return { ok: true, needed: false, steps };
    }
    const file = fs
      .readdirSync(migrationsDir)
      .find((f) => !before.has(f) && f.endsWith(".ts"));
    const ok = gen.ok && Boolean(file);
    steps.push(step("generate", { ok, output: gen.output }));
    return {
      ok,
      needed: true,
      file: file && path.join("src", "migrations", file),
      steps,
      findings: file
        ? reviewMigration(fs.readFileSync(path.join(migrationsDir, file), "utf8"))
        : undefined,
    };
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

// Runs only the given compiled migration, so migrations the deployed database
// already ran are not replayed on the baseline.
const RUN_ONE_MIGRATION = `
const path = require("path");
const mod = require(path.resolve("dist/orm.config.js"));
const ds = mod.default || mod;
ds.setOptions({ migrations: [path.resolve(process.argv[1])] });
ds.initialize()
  .then(() => ds.runMigrations({ transaction: "all" }))
  .then((ran) => { console.log("ran " + ran.map((m) => m.name).join(", ")); return ds.destroy(); })
  .catch((e) => { console.error(e && e.message ? e.message : e); process.exit(1); });
`;

export interface CheckResult {
  ok: boolean;
  steps: Step[];
  findings?: Finding[];
}

// Row and non-null value counts per table and column of the PGlite database
// at PGLITE_DATA_DIR, after running the SQL file in argv[1] if given, plus each
// column's distinct values (as text) so data moved to another table is found.
const COUNT_ROWS = `
const fs = require("fs");
const { PGlite } = require("@electric-sql/pglite");
const { uuid_ossp } = require("@electric-sql/pglite/contrib/uuid_ossp");
(async () => {
  const db = new PGlite(process.env.PGLITE_DATA_DIR, { extensions: { uuid_ossp } });
  if (process.argv[1]) await db.exec(fs.readFileSync(process.argv[1], "utf8"));
  const cols = (await db.query("SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name <> 'migrations'")).rows;
  const out = {};
  for (const { table_name: t, column_name: c } of cols) {
    const q = '"' + c + '"';
    const r = (await db.query("SELECT count(*)::int AS rows, count(" + q + ")::int AS vals, (SELECT array_agg(v) FROM (SELECT DISTINCT " + q + "::text AS v FROM \\"" + t + "\\" WHERE " + q + " IS NOT NULL LIMIT 1000) d) AS dv FROM \\"" + t + "\\"")).rows[0];
    out[t] = out[t] || { rows: r.rows, values: {}, distinct: {} };
    out[t].values[c] = r.vals;
    out[t].distinct[c] = r.dv || [];
  }
  console.log(JSON.stringify(out));
  await db.close();
})().catch((e) => { console.error(e.message); process.exit(1); });
`;

// Assertions the user wrote for this migration: each SELECT returns rows with a
// boolean "ok" and a "label", the same format as the eval checks.
const RUN_CHECKS = `
const fs = require("fs");
const { PGlite } = require("@electric-sql/pglite");
const { uuid_ossp } = require("@electric-sql/pglite/contrib/uuid_ossp");
(async () => {
  const db = new PGlite(process.env.PGLITE_DATA_DIR, { extensions: { uuid_ossp } });
  const failed = [];
  for (const r of await db.exec(fs.readFileSync(process.argv[1], "utf8")))
    for (const row of r.rows) if ("ok" in row && row.ok !== true) failed.push(row.label || JSON.stringify(row));
  await db.close();
  if (failed.length) { console.error("Failed checks:\\n" + failed.join("\\n")); process.exit(1); }
})().catch((e) => { console.error(e.message); process.exit(1); });
`;

type Counts = Record<
  string,
  { rows: number; values: Record<string, number>; distinct?: Record<string, string[]> }
>;

// Filled in by the database on insert, so a moved row gets new ones.
const GENERATED = new Set(["created_at", "updated_at"]);

/**
 * Rows and values present before the migration and missing after it,
 * following the tables and columns the migration renames. A column or table
 * whose values all turn up in another column after the migration was moved,
 * not lost (a field moved to a new table, a foreign key moved to a join table).
 */
export function dataLoss(before: Counts, after: Counts, source: string): string[] {
  const tables = new Map(
    [...source.matchAll(/ALTER TABLE "([^"]+)" RENAME TO "([^"]+)"/g)].map((m) => [m[1], m[2]])
  );
  const columns = new Map(
    [...source.matchAll(/ALTER TABLE "([^"]+)" RENAME COLUMN "([^"]+)" TO "([^"]+)"/g)].map(
      (m) => [`${m[1]}.${m[2]}`, m[3]]
    )
  );
  // Only tables the migration creates count, and not their ids: small integer
  // values (foreign keys) would otherwise match any existing id column.
  const afterValues = Object.entries(after)
    .filter(([t]) => !before[t] && ![...tables.values()].includes(t))
    .flatMap(([, a]) =>
      Object.entries(a.distinct ?? {})
        .filter(([c]) => c !== "id")
        .map(([, v]) => new Set(v))
    );
  const moved = (t: string, c: string) => {
    const vals = before[t].distinct?.[c] ?? [];
    return vals.length > 0 && afterValues.some((s) => vals.every((v) => s.has(v)));
  };
  const lost: string[] = [];
  for (const [t, { rows, values }] of Object.entries(before)) {
    if (!rows) continue;
    const t2 = tables.get(t) ?? t;
    const now = after[t2];
    if (!now) {
      const gone = Object.keys(values).filter(
        (c) => values[c] > 0 && !GENERATED.has(c) && !moved(t, c)
      );
      if (gone.length > 0) lost.push(`table ${t}: all ${rows} rows`);
      continue;
    }
    if (now.rows < rows) lost.push(`table ${t}: ${rows - now.rows} of ${rows} rows`);
    for (const [c, n] of Object.entries(values)) {
      const c2 = columns.get(`${t}.${c}`) ?? columns.get(`${t2}.${c}`) ?? c;
      const kept = now.values[c2] ?? 0;
      if (n > kept && !(kept === 0 && moved(t, c)))
        lost.push(`${t}.${c}: ${n - kept} of ${n} values`);
    }
  }
  return lost;
}

/** Losses the user accepted by name: a table, or table.column. */
export const unaccepted = (lost: string[], accept: string[]) =>
  lost.filter((l) => !accept.some((a) => l.startsWith(`${a}:`) || l.startsWith(`table ${a}:`)));

/**
 * Projects from the v1 template have no PGlite support in src/orm.config.ts,
 * so the checks cannot run locally. They pass as skipped rather than block a
 * deploy they cannot judge.
 */
const NO_PGLITE: CheckResult = {
  ok: true,
  steps: [
    {
      name: "skipped",
      ok: true,
      output:
        "This project's database config (src/orm.config.ts) can't use a local PGlite database, so this check was skipped. Projects created from the current template support it.",
    },
  ],
};

export function supportsPglite(projectDir: string): boolean {
  try {
    return /typeorm-pglite|PGliteDriver/.test(
      fs.readFileSync(path.join(projectDir, "src", "orm.config.ts"), "utf8")
    );
  } catch {
    return false;
  }
}

/**
 * Run a migration on a fresh copy of the deployed schema, then check that the
 * database matches the project's entities (a second generate finds nothing).
 */
export async function verifyMigration(
  projectDir: string,
  baselineApsorc: string,
  migrationFile: string,
  cliBin: string,
  {
    skipBuild = false,
    seedFile,
    checkFile,
    acceptLoss = [],
  }: { skipBuild?: boolean; seedFile?: string; checkFile?: string; acceptLoss?: string[] } = {}
): Promise<CheckResult> {
  const targetApsorc = path.join(projectDir, ".apsorc");
  if (/\.(py|sql)$/.test(migrationFile) ||
      [baselineApsorc, targetApsorc].some((file) =>
        fs.existsSync(file) && readApsorcFile(file).apsorc.entities?.some((entity: Entity) => entity.partitionBy))) {
    return verifySqlMigration(projectDir, baselineApsorc, migrationFile, cliBin, {
      seedFile,
      checkFile,
      acceptLoss,
    });
  }
  if (!supportsPglite(projectDir)) return NO_PGLITE;
  const source = fs.readFileSync(path.resolve(projectDir, migrationFile), "utf8");
  const findings = reviewMigration(source);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-pglite-"));
  const metadataFile = `${dataDir}-generated.sql`;
  const steps: Step[] = [];
  const done = (s: Step) => {
    steps.push(s);
    return s.ok;
  };
  try {
    if (!done(await buildBaseline(projectDir, baselineApsorc, dataDir, cliBin)))
      return { ok: false, steps, findings };
    const count = async (name: string, sql?: string) => {
      const r = await run(process.execPath, ["-e", COUNT_ROWS, ...(sql ? [sql] : [])], projectDir, pgliteEnv(dataDir));
      done(step(name, r));
      return r.ok ? (JSON.parse(r.output.trim().split("\n").pop()!) as Counts) : undefined;
    };
    // Seed rows make the migration face the data it will meet in production.
    const before = seedFile ? await count("seed", path.resolve(seedFile)) : undefined;
    if (seedFile && !before) return { ok: false, steps, findings };
    const compiled = path
      .join("dist", path.relative("src", migrationFile))
      .replace(/\.ts$/, ".js");
    // --skip-build still builds when the migration isn't compiled yet.
    const needsBuild =
      !skipBuild || !fs.existsSync(path.join(projectDir, compiled));
    if (needsBuild && !done(step("build", await build(projectDir))))
      return { ok: false, steps, findings };
    const migrate = await run(
      process.execPath,
      ["-e", RUN_ONE_MIGRATION, compiled],
      projectDir,
      pgliteEnv(dataDir)
    );
    if (!done({ ...step("migrate", migrate), output: tail(migrate.output) }))
      return { ok: false, steps, findings };
    if (before) {
      const after = await count("count");
      if (!after) return { ok: false, steps, findings };
      const lost = dataLoss(before, after, source);
      const ok = unaccepted(lost, acceptLoss).length === 0;
      done({
        name: "data",
        ok,
        output: lost.length > 0
          ? `The migration lost seeded data:\n${lost.join("\n")}${ok ? "" : "\nFix the migration. If data moved somewhere the check can't follow (e.g. a field split in two), prove it with --check and rerun with --accept-loss <table.column>."}`
          : undefined,
      });
      if (!ok) return { ok: false, steps, findings };
    }
    if (
      checkFile &&
      !done(step("check", await run(process.execPath, ["-e", RUN_CHECKS, path.resolve(checkFile)], projectDir, pgliteEnv(dataDir))))
    )
      return { ok: false, steps, findings };

    const metadata = generatedMetadataSql(path.join(projectDir, ".apsorc"));
    if (metadata) {
      fs.writeFileSync(metadataFile, metadata);
      if (!done(step("generated", await run(process.execPath, ["-e", RUN_CHECKS, metadataFile], projectDir, pgliteEnv(dataDir)))))
        return { ok: false, steps, findings };
    }
    const drift = await typeorm(
      projectDir,
      ["migration:generate", "./src/migrations/drift", "--check"],
      pgliteEnv(dataDir)
    );
    return { ok: done(step("drift", drift)), steps, findings };
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(metadataFile, { force: true });
  }
}

/**
 * TypeORM reads a generated column's expression from its own typeorm_metadata
 * table, which only its schema sync writes. A migration leaves that table
 * alone, so the scratch database gets the rows here before TypeORM compares.
 */
const generatedMetadataSql = (apsorcFile: string): string | undefined => {
  const { entities } = parseApsorcV2(readApsorcFile(apsorcFile).apsorc);
  const rows = entities.flatMap((e) =>
    (e.fields ?? [])
      .filter((f) => f.generated)
      .map((f) => `(current_database(), current_schema(), ${literal(tableName(e))}, 'GENERATED_COLUMN', ${literal(f.name)}, ${literal(f.generated!)})`)
  );
  if (rows.length === 0) return undefined;
  return [
    'CREATE TABLE IF NOT EXISTS "typeorm_metadata" ("type" varchar NOT NULL, "database" varchar, "schema" varchar, "table" varchar, "name" varchar, "value" text)',
    `DELETE FROM "typeorm_metadata" WHERE "type" = 'GENERATED_COLUMN'`,
    `INSERT INTO "typeorm_metadata" ("database", "schema", "table", "type", "name", "value") VALUES ${rows.join(", ")}`,
  ].join(";\n");
};

const ddlOf = (apsorcFile: string) =>
  schemaDdl(parseApsorcV2(readApsorcFile(apsorcFile).apsorc)).join(";\n");

/**
 * Verify a migration against PostgreSQL catalogs. Apso's DDL writer builds the deployed schema, the
 * migration's SQL runs as written, and drift is a catalog diff against a
 * fresh build of the new .apsorc. down then runs and must give back the
 * deployed schema.
 */
async function verifySqlMigration(
  projectDir: string,
  baselineApsorc: string,
  migrationFile: string,
  cliBin: string,
  { seedFile, checkFile, acceptLoss = [] }: { seedFile?: string; checkFile?: string; acceptLoss?: string[] }
): Promise<CheckResult> {
  const { PGlite } = await import("@electric-sql/pglite");
  // eslint-disable-next-line @typescript-eslint/no-var-requires, camelcase, node/no-missing-require
  const { uuid_ossp } = require("@electric-sql/pglite/contrib/uuid_ossp");
  const steps: Step[] = [];
  const done = (s: Step) => {
    steps.push(s);
    return s.ok;
  };
  let sql: { up: string; down?: string };
  try {
    sql = migrationSql(migrationFile, fs.readFileSync(path.resolve(projectDir, migrationFile), "utf8"));
  } catch (error) {
    done({ name: "read", ok: false, output: (error as Error).message });
    return { ok: false, steps };
  }
  const findings = reviewMigration(typeormMigration("Migration", [sql.up], { down: [] }));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-pglite-"));
  // The CLI's own PGlite: the project has no node_modules to load one from.
  const cliRoot = path.dirname(path.dirname(cliBin));
  const script = (name: string, code: string, arg?: string) =>
    run(process.execPath, ["-e", code, ...(arg ? [path.resolve(arg)] : [])], cliRoot, pgliteEnv(dataDir)).then(
      (r) => {
        done(step(name, r));
        return r;
      }
    );
  const exec = async (name: string, statements: string) => {
    // eslint-disable-next-line camelcase
    const db = new PGlite(dataDir, { extensions: { uuid_ossp } });
    try {
      await db.exec(statements);
      return done({ name, ok: true });
    } catch (error) {
      return done({ name, ok: false, output: (error as Error).message });
    } finally {
      await db.close();
    }
  };
  const drift = async (name: string, apsorcFile: string) => {
    // eslint-disable-next-line camelcase
    const db = new PGlite(dataDir, { extensions: { uuid_ossp } });
    // eslint-disable-next-line camelcase
    const fresh = new PGlite({ extensions: { uuid_ossp } });
    try {
      await fresh.exec(ddlOf(apsorcFile));
      const diff = catalogDiff(await readCatalog(fresh), await readCatalog(db));
      return done({
        name,
        ok: diff.length === 0,
        output: diff.length > 0 ? `The database differs from ${path.basename(apsorcFile)} (- missing, + extra):\n${diff.join("\n")}` : undefined,
      });
    } finally {
      await db.close();
      await fresh.close();
    }
  };
  try {
    if (!(await exec("baseline", ddlOf(baselineApsorc)))) return { ok: false, steps, findings };
    const count = async (name: string, file?: string) => {
      const r = await script(name, COUNT_ROWS, file);
      return r.ok ? (JSON.parse(r.output.trim().split("\n").pop()!) as Counts) : undefined;
    };
    const before = seedFile ? await count("seed", seedFile) : undefined;
    if (seedFile && !before) return { ok: false, steps, findings };
    if (!(await exec("migrate", sql.up))) return { ok: false, steps, findings };
    if (before) {
      const after = await count("count");
      if (!after) return { ok: false, steps, findings };
      const lost = dataLoss(before, after, sql.up);
      const ok = unaccepted(lost, acceptLoss).length === 0;
      done({
        name: "data",
        ok,
        output: lost.length > 0
          ? `The migration lost seeded data:\n${lost.join("\n")}${ok ? "" : "\nFix the migration. If data moved somewhere the check can't follow (e.g. a field split in two), prove it with --check and rerun with --accept-loss <table.column>."}`
          : undefined,
      });
      if (!ok) return { ok: false, steps, findings };
    }
    const checked = checkFile ? await script("check", RUN_CHECKS, checkFile) : undefined;
    if (checked && !checked.ok) return { ok: false, steps, findings };
    if (!(await drift("drift", path.join(projectDir, ".apsorc")))) return { ok: false, steps, findings };
    if (sql.down === undefined) done({ name: "down", ok: true, output: "down refuses to run (irreversible), so it was not tested." });
    else if (!(await exec("down", sql.down)) || !(await drift("down drift", baselineApsorc)))
      return { ok: false, steps, findings };
    return { ok: true, steps, findings };
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });

/**
 * The address a started service answers on; its MCP_RESOURCE_URL is built from the same string.
 * @param {number} port - The service's port
 * @returns {string} The base URL
 */
const baseUrl = (port: number) => `http://127.0.0.1:${port}`;

type Res = { status: number; body: string };

// The smoke test's own API key: the service is started with it and every
// request sends it, so the checks pass whatever the project's .env holds.
export const SMOKE_KEY = randomBytes(16).toString("hex");

const request = (method: string, url: string, body?: unknown) =>
  new Promise<Res>((resolve) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const headers: http.OutgoingHttpHeaders = {
      "x-api-key": SMOKE_KEY,
      ...(data && {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(data),
      }),
    };
    http
      .request(url, { method, headers, timeout: 15_000 }, (res) => {
        let text = "";
        res.on("data", (d) => {
          text += d;
        });
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: text })
        );
      })
      .on("timeout", function (this: http.ClientRequest) {
        this.destroy(new Error("No response within 15s"));
      })
      .on("error", (e) => resolve({ status: 0, body: e.message }))
      .end(data);
  });

const get = (url: string) => request("GET", url);

const expectStatus = (res: Res, ...ok: number[]) => ({
  ok: ok.includes(res.status),
  output: ok.includes(res.status)
    ? undefined
    : `${res.status} ${tail(res.body, 500)}`,
});

/**
 * The path segments that address a created row: one per key column, read
 * from the response. Undefined when the response lacks one of them.
 */
const rowPath = (body: string, keys: string[]): string | undefined => {
  try {
    const row = JSON.parse(body);
    const values = keys.map((key) => row[key]);
    return values.some((v) => v === undefined || v === null)
      ? undefined
      : values.map((v) => encodeURIComponent(String(v))).join("/");
  } catch {
    return undefined;
  }
};

const idOf = (body: string, key: string): unknown => {
  try {
    return JSON.parse(body)[key] ?? undefined;
  } catch {
    return undefined;
  }
};

/** The route each language's generated controller serves an entity on. */
export const entityRoute = (language: TargetLanguage, name: string): string => {
  const plural = pluralize(name);
  if (language === "python") return `/api/${plural.toLowerCase()}`;
  if (language === "go") return `/api/${kebabCase(plural)}`;
  return `/${plural}`;
};

/**
 * The created rows the smoke check must not delete, each with the reason.
 * An appendOnly row keeps every row it references, and a kept row keeps the
 * rows it references in turn, to a fixed point. A row is referenced through
 * a foreign key the check filled from a parent, or through a `foreignKeys`
 * entry, which names the created row of the entity in its `to`. When an
 * appendOnly row and a kept row both reference a row, the appendOnly reason
 * is used.
 * @param {Entity[]} entities - The .apsorc entities
 * @param {PlannedEntity[]} order - The planned creates
 * @param {Set<string>} created - The entities with a created row
 * @returns {Map<string, string>} Why each kept row is kept, by entity
 */
export function keptRows(
  entities: Entity[],
  order: PlannedEntity[],
  created: Set<string>
): Map<string, string> {
  const appendOnly = (name: string) =>
    isAppendOnly(entities.find((e) => e.name === name)!);
  const references = (name: string): string[] => [
    ...(order.find((p) => p.name === name)?.parents ?? []).map((p) => p.entity),
    ...(entities.find((e) => e.name === name)?.foreignKeys ?? []).map((k) => k.to),
  ];
  const kept = new Map<string, string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const name of created) {
      const holds = appendOnly(name);
      if (!holds && !kept.has(name)) continue;
      const why = holds
        ? `an appendOnly ${name} row still references it`
        : `a kept ${name} row still references it`;
      for (const target of references(name)) {
        if (!created.has(target) || target === name) continue;
        const current = kept.get(target);
        // The appendOnly reason outranks the reason of a kept row.
        const outranked =
          current === undefined || (holds && !current.startsWith("an appendOnly "));
        if (outranked && current !== why) {
          kept.set(target, why);
          changed = true;
        }
      }
    }
  }
  return kept;
}

/* eslint-disable no-await-in-loop */
/**
 * List every entity, then create, read and delete one row of each: parents
 * before children on the way in, children before parents on the way out.
 * An appendOnly entity has no DELETE route, so its DELETE must fail
 * and its row stays. Every row a kept row references is kept too, through
 * each foreign key the check filled, and reported as a skip.
 */
export async function checkEndpoints(
  base: string,
  language: TargetLanguage,
  entities: Entity[],
  relationships: RelationshipMap,
  done: (s: Step) => boolean
): Promise<void> {
  const route = (name: string) => entityRoute(language, name);
  for (const { name } of entities) {
    done({
      name: `GET ${route(name)}`,
      // 206: a TypeScript service answers a full default page that way.
      ...expectStatus(await get(base + route(name)), 200, 206),
    });
  }

  const plan = planCrud(entities, relationships);
  for (const s of plan.skipped)
    done({ name: `skip ${s.name}`, ok: true, output: s.reason });
  // What a child sends as its foreign key, and the path of each created row.
  const ids = new Map<string, unknown>();
  const paths = new Map<string, string>();
  for (const p of plan.order) {
    const r = route(p.name);
    const failed = p.parents.find((parent) => !ids.has(parent.entity));
    if (failed) {
      done({
        name: `skip ${p.name}`,
        ok: true,
        output: `needs a ${failed.entity} row, which failed to create`,
      });
      continue;
    }
    const body = { ...p.payload };
    if (p.suppliesId) body.id = randomUUID();
    for (const parent of p.parents)
      body[parent.property] = ids.get(parent.entity);
    const created = await request("POST", base + r, body);
    const row = [200, 201].includes(created.status)
      ? rowPath(created.body, p.keys)
      : undefined;
    if (
      !done({
        name: `POST ${r}`,
        ok: row !== undefined,
        output:
          row === undefined
            ? `${created.status} ${tail(created.body, 500)}`
            : undefined,
      })
    )
      continue;
    // A foreign key references a single-column key.
    ids.set(p.name, idOf(created.body, p.keys[0]));
    paths.set(p.name, row!);
    done({
      name: `GET ${r}/${row}`,
      ...expectStatus(await get(`${base}${r}/${row}`), 200),
    });
  }
  await checkNestedInserts(base, language, entities, relationships, plan, ids, done);
  const kept = keptRows(entities, plan.order, new Set(paths.keys()));
  for (const p of [...plan.order].reverse()) {
    if (!paths.has(p.name)) continue;
    const url = `${route(p.name)}/${paths.get(p.name)}`;
    // A FastAPI resource with no DELETE route answers 405.
    if (isAppendOnly(entities.find((e) => e.name === p.name)!)) {
      done({
        name: `DELETE ${url}`,
        ...expectStatus(await request("DELETE", base + url), language === "python" ? 405 : 404),
      });
      continue;
    }
    const why = kept.get(p.name);
    if (why) {
      done({ name: `skip DELETE ${url}`, ok: true, output: why });
      continue;
    }
    done({
      name: `DELETE ${url}`,
      ...expectStatus(await request("DELETE", base + url), 200, 204),
    });
  }
}

/**
 * For each ManyToOne with "cascadeInsert": create the child with a new parent
 * as a nested object and no foreign key, check that the parent row exists and
 * that the child's foreign key is its id, then delete both rows.
 */
async function checkNestedInserts(
  base: string,
  language: TargetLanguage,
  entities: Entity[],
  relationships: RelationshipMap,
  plan: ReturnType<typeof planCrud>,
  ids: Map<string, unknown>,
  done: (s: Step) => boolean
): Promise<void> {
  const route = (name: string) => entityRoute(language, name);
  for (const n of planNestedInserts(entities, relationships, plan)) {
    const r = route(n.child);
    const name = `POST ${r} with a new ${n.parent} in "${n.property}" (cascadeInsert)`;
    const missing = [...n.parents, ...n.parentParents].find((p) => !ids.has(p.entity));
    if (missing) {
      done({
        name: `skip ${name}`,
        ok: true,
        output: `needs a ${missing.entity} row, which failed to create`,
      });
      continue;
    }
    const nested: Record<string, unknown> = {
      ...(n.payload[n.property] as Record<string, unknown>),
    };
    if (n.parentSuppliesId) nested.id = randomUUID();
    for (const p of n.parentParents) nested[p.property] = ids.get(p.entity);
    const body: Record<string, unknown> = { ...n.payload, [n.property]: nested };
    if (n.childSuppliesId) body.id = randomUUID();
    for (const p of n.parents) body[p.property] = ids.get(p.entity);
    const created = await request("POST", base + r, body);
    const childPath =
      created.status === 201 ? rowPath(created.body, n.childKeys) : undefined;
    if (
      !done({
        name,
        ok: childPath !== undefined,
        output:
          childPath === undefined
            ? `${created.status} ${tail(created.body, 500)}`
            : undefined,
      })
    )
      continue;
    const childUrl = `${r}/${childPath}`;
    const stored = await get(base + childUrl);
    const parentId = idOf(stored.body, n.foreignKey);
    const parentUrl = `${route(n.parent)}/${encodeURIComponent(String(parentId))}`;
    const parent = parentId === undefined ? undefined : await get(base + parentUrl);
    const isNew = parent?.status === 200 && parentId !== ids.get(n.parent);
    done({
      name: `GET ${parentUrl} (the new ${n.parent} that ${n.child}.${n.foreignKey} names)`,
      ok: isNew,
      output: isNew
        ? undefined
        : parentId === undefined
        ? `${childUrl} has no ${n.foreignKey}: ${stored.status} ${tail(stored.body, 500)}`
        : `${parent?.status} ${tail(parent?.body ?? "", 500)}`,
    });
    const childAppendOnly = isAppendOnly(entities.find((e) => e.name === n.child)!);
    const parentAppendOnly = isAppendOnly(entities.find((e) => e.name === n.parent)!);
    done({
      name: `DELETE ${childUrl}`,
      ...expectStatus(await request("DELETE", base + childUrl), ...(childAppendOnly ? [404] : [200, 204])),
    });
    if (isNew && (parentAppendOnly || !childAppendOnly))
      done({
        name: `DELETE ${parentUrl}`,
        ...expectStatus(await request("DELETE", base + parentUrl), ...(parentAppendOnly ? [404] : [200, 204])),
      });
  }
}

/** Wait for the server's /health, run check against it, and stop the server. */
async function serve(
  server: ChildProcess,
  port: number,
  timeoutMs: number,
  done: (s: Step) => boolean,
  check: NonNullable<SmokeOptions["check"]>
): Promise<void> {
  let log = "";
  let stdout = "";
  server.stdout?.on("data", (d) => {
    stdout += d;
    log += d;
  });
  server.stderr?.on("data", (d) => {
    log += d;
  });
  // A command that can't start (e.g. no python3) has no pid; keep its error.
  server.on("error", (e) => {
    log += e.message;
  });
  try {
    const base = baseUrl(port);
    const deadline = Date.now() + timeoutMs;
    let health = await get(`${base}/health`);
    while (
      health.status !== 200 &&
      Date.now() < deadline &&
      server.exitCode === null &&
      server.pid !== undefined
    ) {
      await new Promise((r) => {
        setTimeout(r, 500);
      });
      health = await get(`${base}/health`);
    }
    if (
      done({
        name: "start",
        ok: health.status === 200,
        output: health.status === 200 ? undefined : tail(log),
      })
    )
      await check(base, done, () => stdout);
  } finally {
    server.kill();
  }
}
/* eslint-enable no-await-in-loop */

export interface SmokeOptions {
  skipBuild?: boolean;
  timeoutMs?: number;
  language?: TargetLanguage;
  /** Added to the service's environment. */
  env?: NodeJS.ProcessEnv;
  /** Runs against the started service in place of the endpoint checks. */
  check?: (
    base: string,
    done: (s: Step) => boolean,
    readStdout: () => string
  ) => Promise<void>;
}

/**
 * Start the service and call GET /health, every entity's list endpoint, and a
 * create/read/delete of one row per entity. TypeScript services run on a
 * PGlite database synced to their entities; Python and Go services run on the
 * database in DATABASE_URL.
 */
export async function smokeTest(
  projectDir: string,
  entities: Entity[],
  relationships: RelationshipMap = {},
  {
    skipBuild = false,
    timeoutMs = 60_000,
    language = "typescript",
    env: extraEnv = {},
    check = (base, done) =>
      checkEndpoints(base, language, entities, relationships, done),
  }: SmokeOptions = {}
): Promise<CheckResult> {
  if (language !== "typescript")
    return smokeTestOnDatabaseUrl(
      projectDir,
      language,
      timeoutMs,
      extraEnv,
      check
    );
  if (!supportsPglite(projectDir)) return NO_PGLITE;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-pglite-"));
  const steps: Step[] = [];
  const done = (s: Step) => {
    steps.push(s);
    return s.ok;
  };
  try {
    if (!skipBuild && !done(step("build", await build(projectDir))))
      return { ok: false, steps };
    if (
      !done(
        step(
          "schema",
          await typeorm(projectDir, ["schema:sync"], pgliteEnv(dataDir))
        )
      )
    )
      return { ok: false, steps };

    const port = await freePort();
    const server = spawn(process.execPath, ["dist/main"], {
      cwd: projectDir,
      env: {
        ...process.env,
        ...pgliteEnv(dataDir),
        APP_PORT: String(port),
        APSO_API_KEY: SMOKE_KEY,
        // Tokens issued for this address are agent tokens (apsoai/cli#285).
        MCP_RESOURCE_URL: `${baseUrl(port)}/mcp`,
        ...extraEnv,
      },
    });
    await serve(server, port, timeoutMs, done, check);
    return { ok: steps.every((s) => s.ok), steps };
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

/** KEY=value lines of the project's .env; no interpolation. */
export function readDotEnv(projectDir: string): Record<string, string> {
  let text = "";
  try {
    text = fs.readFileSync(path.join(projectDir, ".env"), "utf8");
  } catch {
    return {};
  }
  const env: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([\w.]+)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
  }
  return env;
}

const canConnect = (host: string, port: number) =>
  new Promise<boolean>((resolve) => {
    const s = net.connect({ host, port, timeout: 3000 });
    const end = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    s.on("connect", () => end(true));
    s.on("timeout", () => end(false));
    s.on("error", () => end(false));
  });

const skipped = (output: string): CheckResult => ({
  ok: true,
  steps: [{ name: "skipped", ok: true, output }],
});

/**
 * Python and Go services have no embedded database, so they run against the
 * one in DATABASE_URL (environment first, then .env), as configured: the
 * smoke test never creates tables, and it skips when no database answers.
 */
async function smokeTestOnDatabaseUrl(
  projectDir: string,
  language: TargetLanguage,
  timeoutMs: number,
  extraEnv: NodeJS.ProcessEnv,
  check: NonNullable<SmokeOptions["check"]>
): Promise<CheckResult> {
  const env = { ...readDotEnv(projectDir), ...process.env };
  if (!env.DATABASE_URL)
    return skipped(
      "No DATABASE_URL in the environment or .env, so there is no database to run the service against. Set it and rerun."
    );
  let db: URL;
  try {
    db = new URL(env.DATABASE_URL);
  } catch {
    return {
      ok: false,
      steps: [
        { name: "database", ok: false, output: "DATABASE_URL is not a URL." },
      ],
    };
  }
  const dbPort = Number(db.port) || 5432;
  if (!(await canConnect(db.hostname, dbPort)))
    return skipped(
      `No database is listening at ${db.hostname}:${dbPort} (DATABASE_URL), so the service can't start. Start the database and rerun.`
    );

  const steps: Step[] = [];
  const done = (s: Step) => {
    steps.push(s);
    return s.ok;
  };
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-smoke-"));
  try {
    // A built binary, not `go run`: killing `go run` can leave the server running.
    const bin = path.join(binDir, "server");
    if (
      language === "go" &&
      !done(
        step(
          "build",
          await run("go", ["build", "-o", bin, "./cmd"], projectDir)
        )
      )
    )
      return { ok: false, steps };
    // Pick the port after the build: another process can take a free port during a build.
    const port = await freePort();
    const serverEnv = {
      ...env,
      PORT: String(port),
      APSO_API_KEY: SMOKE_KEY,
      MCP_RESOURCE_URL: `${baseUrl(port)}/mcp`,
      ...extraEnv,
    };
    let server: ChildProcess;
    if (language === "go") {
      server = spawn(bin, [], { cwd: projectDir, env: serverEnv });
    } else {
      const venv = path.join(projectDir, ".venv", "bin", "python");
      const python = fs.existsSync(venv) ? venv : "python3";
      server = spawn(
        python,
        [
          "-m",
          "uvicorn",
          "app.main:app",
          "--host",
          "127.0.0.1",
          "--port",
          String(port),
        ],
        { cwd: projectDir, env: serverEnv }
      );
    }
    await serve(server, port, timeoutMs, done, check);
    return { ok: steps.every((s) => s.ok), steps };
  } finally {
    fs.rmSync(binDir, { recursive: true, force: true });
  }
}

/** The CLI's own entry point, for running `generate` in the baseline copy. */
export const cliBinPath = (root: string): string =>
  path.join(root, "bin", "run");

/** Print a check's steps (or JSON) through the command's logger. */
export function report(
  log: (s: string) => void,
  result: CheckResult,
  json: boolean,
  summary?: string
): void {
  if (json) {
    log(JSON.stringify(result));
    return;
  }
  for (const s of result.steps) {
    log(`${s.ok ? "ok  " : "FAIL"} ${s.name}`);
    if (s.output) log(s.output.replace(/^/gm, "     "));
  }
  for (const f of result.findings ?? []) log(`WARN ${f.code}: ${f.message}`);
  if (summary) log(summary);
}
