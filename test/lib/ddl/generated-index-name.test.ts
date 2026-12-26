import { describe, expect, test } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ApsorcType, parseApsorcV2 } from "../../../src/lib/apsorc-parser";
import { constraintName, schemaDdl, schemaModel } from "../../../src/lib/ddl";
import { changeDdl } from "../../../src/lib/ddl/change";
import { writePlannedMigration } from "../../../src/lib/ddl/migration-file";
import { planMigration } from "../../../src/lib/plan";

const generatedName = constraintName.index("billing", ["organizationId"]);

const makeSchema = (
  language: "typescript" | "python" | "go",
  {
    linkIndex,
    indexName = generatedName,
    indexUnique = true,
  }: { linkIndex: boolean; indexName?: string; indexUnique?: boolean }
): ApsorcType =>
  ({
    version: 2,
    rootFolder: "src",
    apiType: "Rest",
    language,
    entities: [
      { name: "Organization", fields: [{ name: "title", type: "text" }] },
      {
        name: "Billing",
        fields: [{ name: "title", type: "text" }],
        indexes: [
          {
            fields: ["organizationId"],
            unique: indexUnique,
            name: indexName,
          },
        ],
      },
    ],
    relationships: [
      {
        from: "Billing",
        to: "Organization",
        type: "ManyToOne",
        ...(linkIndex ? { index: true } : {}),
      },
    ],
  } as unknown as ApsorcType);

describe("generated index name + link index: true merge into one index (apsoai/cli#410)", () => {
  test("merges explicit generated-name index and link index: true into one index, preserving unique", () => {
    const both = makeSchema("go", { linkIndex: true, indexUnique: true });
    const model = schemaModel(parseApsorcV2(both));
    const billingIndexes = model.indexes.filter((i) => i.table === "billing");
    expect(billingIndexes).toHaveLength(1);
    expect(billingIndexes[0].name).toBe(generatedName);
    expect(billingIndexes[0].unique).toBe(true);
  });

  test("an index with a custom name stays a separate index from link index: true", () => {
    const both = makeSchema("go", {
      linkIndex: true,
      indexName: "idx_billing_custom_org",
      indexUnique: true,
    });
    const model = schemaModel(parseApsorcV2(both));
    const billingIndexes = model.indexes.filter((i) => i.table === "billing");
    expect(billingIndexes).toHaveLength(2);
    expect(billingIndexes.map((i) => i.name).sort()).toEqual(
      [generatedName, "idx_billing_custom_org"].sort()
    );
  });

  test.each(["typescript", "python", "go"] as const)(
    "%s: migrate between schema with both and schema with only the named index plans no change",
    (language) => {
      const before = makeSchema(language, { linkIndex: true });
      const after = makeSchema(language, { linkIndex: false });
      const plan = planMigration(before, after);
      expect(changeDdl(before, after, plan).up).toEqual([]);

      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-410-"));
      try {
        fs.writeFileSync(path.join(dir, ".apsorc"), JSON.stringify(after, null, 2));
        const res = writePlannedMigration(
          dir,
          before,
          "NoOp",
          path.join(dir, ".apso", "migration-plan.json")
        );
        expect(res.ok).toBe(true);
        expect(res.needed).toBe(false);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  test("baseline DDL with both executes cleanly on PGlite with one unique index", async () => {
    const { PGlite } = await import("@electric-sql/pglite");
    const both = makeSchema("go", { linkIndex: true, indexUnique: true });
    const ddl = schemaDdl(parseApsorcV2(both));
    const db = new PGlite();
    try {
      await db.exec(ddl.join(";\n"));
      const { rows } = await db.query<{ indexname: string; indexdef: string }>(
        `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'billing' AND indexname = $1`,
        [generatedName]
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].indexdef).toContain("UNIQUE INDEX");
    } finally {
      await db.close();
    }
  });
});
