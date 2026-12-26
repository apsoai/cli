import { expect, describe, test } from "@jest/globals";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ApiType } from "../../../src/lib/apsorc-parser";
import { changeDdl, downDdl } from "../../../src/lib/ddl/change";
import {
  alembicHead,
  alembicMigration,
  gooseMigration,
  migrationSql,
  typeormMigration,
  writePlannedMigration,
} from "../../../src/lib/ddl/migration-file";
import { PythonGenerator } from "../../../src/lib/generators/python";
import { verifyMigration } from "../../../src/lib/verify";
import { answeredPlan, answers } from "./answers";

const fixture = (c: string, f: string) =>
  path.join(__dirname, "../../fixtures/plan", c, f);
const read = (c: string, f: string) =>
  JSON.parse(fs.readFileSync(fixture(c, f)).toString());
const cliBin = path.join(__dirname, "../../../bin/run");

let python = true;
try {
  execFileSync("python3", ["--version"], { stdio: "ignore" });
} catch {
  python = false;
}
/** Python accepts the file. Without python3, every SQL literal must round-trip. */
const compiles = (source: string) => {
  if (!python) {
    for (const m of source.matchAll(/op\.execute\((.*)\)$/gm))
      expect(typeof JSON.parse(m[1])).toBe("string");
    return;
  }
  const file = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "apso-py-")),
    "m.py"
  );
  fs.writeFileSync(file, source);
  execFileSync("python3", ["-m", "py_compile", file]);
};

describe.each(Object.keys(answers))("%s", (c) => {
  const before = read(c, "before.apsorc");
  const after = read(c, "after.apsorc");
  const plan = answeredPlan(c, before, after);
  const { up } = changeDdl(before, after, plan);
  const down = downDdl(before, after, plan);

  test("Alembic revision compiles and gives back its SQL", () => {
    const source = alembicMigration("20231114221320", "20231101000000", up, down);
    expect(source).toMatchSnapshot();
    compiles(source);
    const sql = migrationSql("x.py", source);
    expect(sql.up).toBe(up.join(";\n"));
    expect(sql.down).toBe((down as { down: string[] }).down.join(";\n"));
  });

  test("goose file matches its snapshot", () => {
    expect(gooseMigration(up, down)).toMatchSnapshot();
  });
});

describe("wrappers", () => {
  test("generated TypeScript SQL round-trips through its template literals", () => {
    const up = [`SELECT 'a\`b \${c} and d\\e'`, "SELECT\n  2"];
    const down = ["SELECT 3"];
    const source = typeormMigration("Sample", up, { down });
    expect(migrationSql("sample.ts", source)).toEqual({ up: up.join(";\n"), down: down[0] });
    expect(migrationSql("sample.ts", typeormMigration("Sample", up, { irreversible: ["data"] })).down).toBeUndefined();
    expect(() => migrationSql("sample.ts", source.replace("await queryRunner", "custom(); await queryRunner"))).toThrow();
  });

  test("a partitioned TypeScript migration verifies against the PostgreSQL catalog", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-partition-verify-"));
    const baseline = path.join(dir, "before.apsorc");
    const before = { version: 2, rootFolder: "src", apiType: ApiType.Rest, entities: [], relationships: [] };
    const after = {
      ...before,
      entities: [{
        name: "Event",
        fields: [
          { name: "id", type: "integer", primary: true },
          { name: "created_at", type: "date", primary: true },
        ],
        partitionBy: {
          strategy: "range",
          column: "created_at",
          partitions: [{ name: "event_dec", from: "2026-12-01", to: "2027-01-01" }],
        },
      }],
    };
    try {
      fs.writeFileSync(baseline, JSON.stringify(before));
      fs.writeFileSync(path.join(dir, ".apsorc"), JSON.stringify(after));
      const planned = writePlannedMigration(dir, before, "Range", path.join(dir, "plan.json"));
      expect(planned.needed).toBe(true);
      const result = await verifyMigration(dir, baseline, planned.file!, cliBin);
      expect(result.steps).toEqual(["baseline", "migrate", "drift", "down", "down drift"].map((name) => ({ name, ok: true })));
      expect(result.ok).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test("SQL ending in a quoted identifier stays valid Python (#148)", async () => {
    const [file] = await new PythonGenerator({
      language: "python",
    } as any).generateMigration({
      entities: [],
      upSql: ['DROP TABLE "user"'],
      downSql: ['CREATE TABLE "user" ("id" integer, "note" text DEFAULT \'a\\b """\')'],
    } as any);
    compiles(file.content);
    expect(file.content).toContain('op.execute("DROP TABLE \\"user\\"")');
  });

  test("an irreversible down refuses to run", () => {
    const irreversible = { irreversible: ["backfill:Contact.fullName: 100%"] };
    const py = alembicMigration("2", undefined, ["SELECT 1"], irreversible);
    compiles(py);
    expect(py).toContain("raise NotImplementedError(");
    expect(py).toContain("down_revision = None");
    expect(migrationSql("x.py", py).down).toBeUndefined();
    const sql = gooseMigration(["SELECT 1"], irreversible);
    expect(sql).toContain("-- +goose StatementBegin\nDO $$ BEGIN RAISE EXCEPTION");
    expect(sql).toContain("100%%");
    expect(migrationSql("x.sql", sql)).toEqual({ up: "\nSELECT 1;\n\n", down: undefined });
  });

  test("a statement with its own semicolon is fenced for goose", () => {
    expect(gooseMigration(["SELECT ';'", "SELECT 2"], { down: [] })).toContain(
      "-- +goose StatementBegin\nSELECT ';';\n-- +goose StatementEnd\nSELECT 2;"
    );
  });

  test("the Alembic head is the revision nothing revises", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-alembic-"));
    expect(alembicHead(dir)).toBeUndefined();
    const rev = (f: string, r: string, d: string) =>
      fs.writeFileSync(
        path.join(dir, f),
        `revision: str = '${r}'\ndown_revision: Union[str, None] = ${d}\n`
      );
    rev("a_init.py", "aaa", "None");
    rev("c_third.py", "ccc", "'bbb'");
    rev("b_second.py", "bbb", "'aaa'");
    expect(alembicHead(dir)).toBe("ccc");
  });
});

describe.each(["python", "go"])("apso migrate for %s", (language) => {
  const project = (c: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `apso-${language}-`));
    const after = { ...read(c, "after.apsorc"), language };
    fs.writeFileSync(path.join(dir, ".apsorc"), JSON.stringify(after));
    const plan = answeredPlan(c, read(c, "before.apsorc"), after);
    const planPath = path.join(dir, ".apso", "migration-plan.json");
    fs.mkdirSync(path.dirname(planPath));
    fs.writeFileSync(planPath, JSON.stringify(plan));
    return { dir, planPath };
  };

  test("writes the migration where the template keeps them", () => {
    const { dir, planPath } = project("rename-field");
    const result = writePlannedMigration(
      dir,
      read("rename-field", "before.apsorc"),
      "SchemaUpdate",
      planPath,
      1_700_000_000_000
    );
    expect(result.file).toBe(
      language === "python"
        ? "alembic/versions/20231114221320_schema_update.py"
        : "migrations/20231114221320_schema_update.sql"
    );
    expect(result.planFile).toBe(
      result.file!.replace(/\.(py|sql)$/, ".plan.json")
    );
    expect(result.findings).toEqual([]);
  });

  test.each([
    ["rename-field", []],
    ["split-field", ["contact.fullName"]],
    ["extract-entity", []],
    ["rename-entity-and-fields", []],
  ])(
    "%s verifies with its seed and checks",
    async (c, acceptLoss) => {
      const { dir, planPath } = project(c);
      const written = writePlannedMigration(
        dir,
        read(c, "before.apsorc"),
        "SchemaUpdate",
        planPath
      );
      const result = await verifyMigration(
        dir,
        fixture(c, "before.apsorc"),
        written.file!,
        cliBin,
        {
          seedFile: fixture(c, "seed.sql"),
          checkFile: fixture(c, "checks.sql"),
          acceptLoss: acceptLoss as string[],
        }
      );
      expect(result.steps).toEqual(
        ["baseline", "seed", "migrate", "count", "data", "check", "drift", "down", "down drift"].map(
          (name) => expect.objectContaining({ name, ok: true })
        )
      );
      expect(result.ok).toBe(true);
    },
    120_000
  );

  test("drift fails when the migration leaves the schema short", async () => {
    const { dir, planPath } = project("rename-field");
    const written = writePlannedMigration(
      dir,
      read("rename-field", "before.apsorc"),
      "SchemaUpdate",
      planPath
    );
    const file = path.join(dir, written.file!);
    // Drop the rename: the deployed column stays "phone".
    fs.writeFileSync(
      file,
      fs
        .readFileSync(file)
        .toString()
        .replace(/^.*RENAME COLUMN \\?"phone\\?" TO .*$/m, "")
    );
    const result = await verifyMigration(
      dir,
      fixture("rename-field", "before.apsorc"),
      written.file!,
      cliBin
    );
    expect(result.ok).toBe(false);
    expect(result.steps[result.steps.length - 1]).toMatchObject({ name: "drift", ok: false });
  }, 120_000);

  const uuidProject = (before: Record<string, unknown>, after: Record<string, unknown>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `apso-${language}-uuid-`));
    const baselinePath = path.join(dir, "baseline.apsorc");
    const planPath = path.join(dir, ".apso", "migration-plan.json");
    fs.writeFileSync(baselinePath, JSON.stringify(before));
    fs.writeFileSync(path.join(dir, ".apsorc"), JSON.stringify({ ...after, language }));
    const written = writePlannedMigration(dir, before as any, "SchemaUpdate", planPath);
    expect(written.ok).toBe(true);
    expect(written.file).toBeDefined();
    return { dir, baselinePath, written };
  };

  test("[350.3] verifies adding a uuid-keyed entity with ManyToOne to a serial entity", async () => {
    const workspace = {
      name: "Workspace",
      fields: [{ name: "name", type: "text" }],
    };
    const before = {
      version: 2,
      rootFolder: "src",
      apiType: "Rest",
      entities: [workspace],
      relationships: [],
    };
    const after = {
      ...before,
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
    const { dir, baselinePath, written } = uuidProject(before, after);
    try {
      const result = await verifyMigration(dir, baselinePath, written.file!, cliBin);
      expect(result.ok).toBe(true);
      expect(result.steps).toEqual(
        ["baseline", "migrate", "drift", "down", "down drift"].map((name) =>
          expect.objectContaining({ name, ok: true })
        )
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test("[350.4] rejects a uuid-keyed migration that causes schema drift", async () => {
    const workspace = {
      name: "Workspace",
      fields: [{ name: "name", type: "text" }],
    };
    const before = {
      version: 2,
      rootFolder: "src",
      apiType: "Rest",
      entities: [workspace],
      relationships: [],
    };
    const after = {
      ...before,
      entities: [
        workspace,
        {
          name: "Project",
          primaryKeyType: "uuid",
          fields: [{ name: "name", type: "text" }],
        },
      ],
      relationships: [],
    };
    const { dir, baselinePath, written } = uuidProject(before, after);
    try {
      const file = path.join(dir, written.file!);
      const original = fs.readFileSync(file, "utf8");
      const updated = original.replace(/\\?"name\\?"\s+text\s+NOT NULL,\s*/, "");
      expect(updated).not.toBe(original);
      fs.writeFileSync(file, updated);

      const result = await verifyMigration(dir, baselinePath, written.file!, cliBin);
      expect(result.ok).toBe(false);
      expect(result.steps).toContainEqual(expect.objectContaining({ name: "migrate", ok: true }));
      expect(result.steps[result.steps.length - 1]).toMatchObject({ name: "drift", ok: false });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test("[350.5] verifies a migration when the baseline has a uuid-keyed entity", async () => {
    const before = {
      version: 2,
      rootFolder: "src",
      apiType: "Rest",
      entities: [
        {
          name: "Workspace",
          primaryKeyType: "uuid",
          fields: [{ name: "name", type: "text" }],
        },
      ],
      relationships: [],
    };
    const after = {
      ...before,
      entities: [
        {
          name: "Workspace",
          primaryKeyType: "uuid",
          fields: [
            { name: "name", type: "text" },
            { name: "slug", type: "text", nullable: true },
          ],
        },
      ],
    };
    const { dir, baselinePath, written } = uuidProject(before, after);
    try {
      const result = await verifyMigration(dir, baselinePath, written.file!, cliBin);
      expect(result.ok).toBe(true);
      expect(result.steps).toEqual(
        ["baseline", "migrate", "drift", "down", "down drift"].map((name) =>
          expect.objectContaining({ name, ok: true })
        )
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test("[350.6] runs seed and check scripts on a uuid-keyed baseline", async () => {
    const before = {
      version: 2,
      rootFolder: "src",
      apiType: "Rest",
      entities: [
        {
          name: "Workspace",
          primaryKeyType: "uuid",
          fields: [{ name: "name", type: "text" }],
        },
      ],
      relationships: [],
    };
    const after = {
      ...before,
      entities: [
        {
          name: "Workspace",
          primaryKeyType: "uuid",
          fields: [
            { name: "name", type: "text" },
            { name: "slug", type: "text", nullable: true },
          ],
        },
      ],
    };
    const { dir, baselinePath, written } = uuidProject(before, after);
    try {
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

      const result = await verifyMigration(dir, baselinePath, written.file!, cliBin, {
        seedFile,
        checkFile,
      });
      expect(result.ok).toBe(true);
      expect(result.steps).toEqual(
        ["baseline", "seed", "migrate", "count", "data", "check", "drift", "down", "down drift"].map(
          (name) => expect.objectContaining({ name, ok: true })
        )
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

// #377: a down that adds enum values back has a guard with RAISE EXCEPTION of
// its own; only the refusal statement marks a down irreversible.
const member = (role: string[], language?: string) => ({
  version: 2,
  rootFolder: "src",
  apiType: "Rest",
  ...(language && { language }),
  entities: [{ name: "Member", fields: [{ name: "role", type: "enum", values: role }] }],
  relationships: [],
});
describe("a down that restores an enum after added values", () => {
  const refusal = "This migration can't be reversed automatically";

  test.each(["typescript", "python", "go"])(
    "[377.1] the %s migration that writePlannedMigration writes has no refusal",
    (language) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `apso-377-${language}-`));
      try {
        const before = member(["owner", "admin"]);
        fs.writeFileSync(
          path.join(dir, ".apsorc"),
          JSON.stringify(member(["owner", "admin", "manager", "viewer"], language))
        );
        const written = writePlannedMigration(
          dir,
          before as any,
          "SchemaUpdate",
          path.join(dir, ".apso", "migration-plan.json")
        );
        expect(written.ok).toBe(true);
        const source = fs.readFileSync(path.join(dir, written.file!)).toString();
        expect(source).not.toContain(refusal);
        expect(source).not.toContain("can''t be reversed");
        expect(source).toContain("RAISE EXCEPTION");
        if (language !== "typescript")
          expect(migrationSql(written.file!, source).down).toEqual(
            expect.stringContaining("member_role_enum")
          );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  test("[377.1] migrationSql runs a goose down with a guard and skips the refusal", () => {
    const guard = `DO $apso_guard$ BEGIN IF EXISTS (SELECT 1 FROM "member" WHERE "role"::text IN ('viewer')) THEN RAISE EXCEPTION 'member.role holds viewer'; END IF; END $apso_guard$`;
    const guarded = gooseMigration(["SELECT 1"], { down: [guard, "SELECT 2"] });
    expect(migrationSql("x.sql", guarded).down).toContain("SELECT 2;");
    const refused = gooseMigration(["SELECT 1"], { irreversible: ["enum:Member.labels:urgent: 100%"] });
    expect(migrationSql("x.sql", refused).down).toBeUndefined();
  });
});
