import { describe, expect, test, jest } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ApsorcType } from "../../../src/lib/apsorc-parser";
import { writePlannedMigration } from "../../../src/lib/ddl/migration-file";
import { openQuestions, planMigration } from "../../../src/lib/plan";
import { verifyMigration } from "../../../src/lib/verify";

const cliBin = path.resolve(__dirname, "../../../bin/run");

const baseSchema = (
  language: "typescript" | "python" | "go" = "go",
  relationships: any[] = [],
  extraEntities: any[] = []
): ApsorcType =>
  ({
    version: 2,
    rootFolder: "src",
    apiType: "Rest",
    language,
    entities: [
      { name: "Organization", fields: [{ name: "title", type: "text" }] },
      { name: "Billing", fields: [{ name: "title", type: "text" }] },
      ...extraEntities,
    ],
    relationships,
  } as unknown as ApsorcType);

async function runMigrateAndVerify(
  before: ApsorcType,
  after: ApsorcType,
  answer: { answer: string; sql?: string },
  seedSql: string
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-409-"));
  try {
    const baselinePath = path.join(dir, "base.apsorc");
    const targetPath = path.join(dir, ".apsorc");
    const planPath = path.join(dir, ".apso", "migration-plan.json");
    const seedPath = path.join(dir, "seed.sql");
    fs.writeFileSync(baselinePath, JSON.stringify(before, null, 2));
    fs.writeFileSync(targetPath, JSON.stringify(after, null, 2));
    fs.writeFileSync(seedPath, seedSql);

    const plan = planMigration(before, after);
    expect(openQuestions(plan)).toHaveLength(1);
    const q = openQuestions(plan)[0];
    q.answer = answer.answer;
    if (answer.sql) q.sql = answer.sql;
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(planPath, JSON.stringify(plan, null, 2));

    const written = writePlannedMigration(dir, before, "AddOrgLink", planPath);
    expect(written.ok).toBe(true);
    expect(written.needed).toBe(true);
    expect(written.file).toBeDefined();

    const verified = await verifyMigration(dir, baselinePath, written.file!, cliBin, {
      seedFile: seedPath,
    });
    return {
      written,
      verified,
      updatedApsorc: JSON.parse(fs.readFileSync(targetPath).toString()) as ApsorcType,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The verify runs are slow on CI runners, as in wrappers.test.ts.
jest.setTimeout(120_000);

describe("apso migrate asks for backfill when a link makes a key required (apsoai/cli#409)", () => {
  test("new required ManyToOne on a saved entity raises an open backfill question", () => {
    const before = baseSchema("typescript");
    const after = baseSchema("typescript", [
      { from: "Billing", to: "Organization", type: "ManyToOne", index: true },
    ]);
    const plan = planMigration(before, after);
    const open = openQuestions(plan);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      id: "backfill:Billing.organizationId",
      kind: "backfill",
      options: ["sql", "nullable"],
    });
    expect(open[0].subject).toContain("fails on a table with rows");
  });

  test("existing OneToOne replaced with required ManyToOne raises an open backfill question", () => {
    const before = baseSchema("typescript", [
      { from: "Billing", to: "Organization", type: "OneToOne" },
    ]);
    const after = baseSchema("typescript", [
      { from: "Billing", to: "Organization", type: "ManyToOne", index: true },
    ]);
    const plan = planMigration(before, after);
    const open = openQuestions(plan);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      id: "backfill:Billing.organizationId",
      kind: "backfill",
      options: ["sql", "nullable"],
    });
  });

  test("existing nullable ManyToOne becoming required raises an open backfill question", () => {
    const before = baseSchema("typescript", [
      { from: "Billing", to: "Organization", type: "ManyToOne", nullable: true },
    ]);
    const after = baseSchema("typescript", [
      { from: "Billing", to: "Organization", type: "ManyToOne" },
    ]);
    const plan = planMigration(before, after);
    const open = openQuestions(plan);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      id: "backfill:Billing.organizationId",
      kind: "backfill",
      options: ["sql", "nullable"],
    });
  });

  test("new required ManyToOne on a new entity asks no question", () => {
    const before = baseSchema("typescript");
    const after = baseSchema(
      "typescript",
      [{ from: "Invoice", to: "Organization", type: "ManyToOne" }],
      [{ name: "Invoice", fields: [{ name: "amount", type: "integer" }] }]
    );
    const plan = planMigration(before, after);
    expect(openQuestions(plan)).toEqual([]);
  });

  test("with sql answer, verifyMigration passes with one saved row", async () => {
    const before = baseSchema("go");
    const after = baseSchema("go", [
      { from: "Billing", to: "Organization", type: "ManyToOne", index: true },
    ]);
    const seed = `
      INSERT INTO "organization" ("title") VALUES ('Acme');
      INSERT INTO "billing" ("title") VALUES ('saved row');
    `;
    const { verified } = await runMigrateAndVerify(
      before,
      after,
      { answer: "sql", sql: "(SELECT id FROM organization LIMIT 1)" },
      seed
    );
    expect(verified.steps.filter((s) => !s.ok)).toEqual([]);
    expect(verified.ok).toBe(true);
  });

  test("with nullable answer, .apsorc becomes nullable and verifyMigration passes with one saved row", async () => {
    const before = baseSchema("go");
    const after = baseSchema("go", [
      { from: "Billing", to: "Organization", type: "ManyToOne", index: true },
    ]);
    const seed = `
      INSERT INTO "billing" ("title") VALUES ('saved row');
    `;
    const { verified, updatedApsorc } = await runMigrateAndVerify(
      before,
      after,
      { answer: "nullable" },
      seed
    );
    expect(verified.steps.filter((s) => !s.ok)).toEqual([]);
    expect(verified.ok).toBe(true);
    expect(updatedApsorc.relationships[0].nullable).toBe(true);
  });

  test("OneToOne -> ManyToOne passes verifyMigration with a null saved row for both answers", async () => {
    const before = baseSchema("python", [
      { from: "Billing", to: "Organization", type: "OneToOne" },
    ]);
    const after = baseSchema("python", [
      { from: "Billing", to: "Organization", type: "ManyToOne", index: true },
    ]);
    const seed = `
      INSERT INTO "organization" ("title") VALUES ('Acme');
      INSERT INTO "billing" ("title") VALUES ('saved row');
    `;

    const sqlRes = await runMigrateAndVerify(
      before,
      after,
      { answer: "sql", sql: "(SELECT id FROM organization LIMIT 1)" },
      seed
    );
    expect(sqlRes.verified.steps.filter((s) => !s.ok)).toEqual([]);
    expect(sqlRes.verified.ok).toBe(true);

    const nullRes = await runMigrateAndVerify(
      before,
      after,
      { answer: "nullable" },
      seed
    );
    expect(nullRes.verified.steps.filter((s) => !s.ok)).toEqual([]);
    expect(nullRes.verified.ok).toBe(true);
    expect(nullRes.updatedApsorc.relationships[0].nullable).toBe(true);
  });
});
