import { expect, describe, test } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import { changeDdl } from "../../../src/lib/ddl/change";
import { planMigration } from "../../../src/lib/plan";
import { ApsorcType, parseApsorcV2 } from "../../../src/lib/apsorc-parser";
import { schemaDdl } from "../../../src/lib/ddl";
import { catalogDiff, readCatalog } from "../../../src/lib/ddl/catalog";
import { introspectClient } from "../../../src/lib/import/introspect";
import { pgToApsorc } from "../../../src/lib/import/pg-to-apsorc";

// apsoai/cli#242: import an existing database, build the schema the imported
// .apsorc describes, and compare the two catalogs. Every line of the snapshot
// is something the import changes today ("-" is the source database, "+" is
// what Apso would build). A fix removes its lines; nothing may add one.
const source = fs
  .readFileSync(path.join(__dirname, "../../fixtures/import/roundtrip.sql"))
  .toString();

const database = async (sql: string) => {
  const { PGlite } = await import("@electric-sql/pglite");
  // eslint-disable-next-line @typescript-eslint/no-var-requires, camelcase, node/no-missing-require
  const { uuid_ossp } = require("@electric-sql/pglite/contrib/uuid_ossp");
  // eslint-disable-next-line camelcase
  const db = new PGlite({ extensions: { uuid_ossp } });
  await db.exec(sql);
  return db;
};

describe("import round trip", () => {
  test("the catalog detects partition metadata lost during a round trip", async () => {
    const original = await database(`
      CREATE TABLE events (id integer, created_at date, PRIMARY KEY (id, created_at))
        PARTITION BY RANGE (created_at);
      CREATE TABLE events_dec PARTITION OF events
        FOR VALUES FROM ('2026-12-01') TO ('2027-01-01');
    `);
    const { apsorc } = pgToApsorc(await introspectClient(original, "public"));
    const rebuilt = await database(
      schemaDdl(parseApsorcV2(apsorc as unknown as ApsorcType)).join(";\n")
    );
    try {
      const diff = catalogDiff(await readCatalog(original), await readCatalog(rebuilt));
      expect(diff).toEqual([
        "- partitions: public.events PARTITION BY RANGE (created_at)",
        "- partitions: public.events_dec PARTITION OF public.events FOR VALUES FROM ('2026-12-01') TO ('2027-01-01')",
      ]);
    } finally {
      await Promise.all([original.close(), rebuilt.close()]);
    }
  });

  test("the rebuilt schema differs from the source only in the known ways", async () => {
    const original = await database(source);
    const { apsorc, report } = pgToApsorc(await introspectClient(original, "public"));
    const enrollment = apsorc.entities.find((e) => e.name === "enrollments")!;
    expect(enrollment.fields).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "status", values: ["pending", "active", "revoked"], checkName: "enrollments_status_check" }),
      expect.objectContaining({ name: "channel", values: ["phone", "in person", "other's"], checkName: "enrollments_channel_check" }),
      expect.objectContaining({ name: "minutes", min: 0, checkName: "enrollments_minutes_positive" }),
      expect.objectContaining({ name: "note", minLength: 2, maxLength: 80, checkName: "note_size" }),
      expect.objectContaining({ name: "score", min: -1.5, max: 10, checkName: "enrollments_score_check" }),
    ]));
    expect(enrollment.checks).toEqual([
      expect.objectContaining({ name: "enrollments_end_after_start" }),
      expect.objectContaining({ name: "enrollments_minutes_cap", validate: false }),
    ]);
    // A second foreign key on a column is kept, as a constraint only.
    expect(apsorc.entities.find((e) => e.name === "enrollments")?.foreignKeys).toEqual([{ name: "enrollments_patient_id_fkey2", column: "patient_id", to: "patients", onDelete: "CASCADE", validate: false }]);
    // A key keeps its ON UPDATE rule, SET DEFAULT and DEFERRABLE, and a table
    // keyed by a foreign key can be referenced.
    expect(apsorc.relationships.find((r) => r.foreignKeyName === "setting_notes_setting_fk")).toEqual({
      from: "setting_notes", to: "tenant_settings", type: "ManyToOne", to_name: "setting", joinColumnName: "setting_id",
      foreignKeyName: "setting_notes_setting_fk", onDelete: "SET DEFAULT", onUpdate: "CASCADE", deferrable: "INITIALLY DEFERRED",
      joinColumnDefault: "'none'::character varying",
    });
    expect(apsorc.entities.find((e) => e.name === "setting_notes")?.foreignKeys).toEqual([
      { name: "setting_notes_facility_fk2", column: "facility_id", to: "facilities", onUpdate: "RESTRICT", deferrable: "INITIALLY IMMEDIATE" },
    ]);
    expect(report.warnings.foreignKeysNotCarried).toEqual([]);
    // A generated column keeps its expression; it is not imported as a plain column.
    expect(apsorc.entities.find((e) => e.name === "enrollments")?.fields).toContainEqual({ name: "minutes_doubled", type: "integer", nullable: true, generated: "(minutes * 2)" });
    expect(report.warnings.arraysLossy).toEqual([]);
    expect(apsorc.entities.find((e) => e.name === "patients")?.indexes).toContainEqual({ fields: ["mrn"], unique: true, name: "patients_mrn_plain_uq" });
    // What .apsorc cannot express is reported, never imported as something stricter.
    expect(report.warnings.indexesNotCarried).toEqual([]);
    expect(apsorc.entities.find((e) => e.name === "patients")?.sqlIndexes).toEqual([
      {
        name: "patients_mrn_uq",
        columns: "organization_id, lower(btrim(mrn))",
        unique: true,
        where: "(mrn IS NOT NULL)",
      },
    ]);
    const rebuilt = await database(
      schemaDdl(parseApsorcV2(apsorc as any)).join(";\n")
    );
    const before = apsorc as unknown as ApsorcType;
    const after = pgToApsorc(await introspectClient(rebuilt, "public")).apsorc as unknown as ApsorcType;
    const migration = changeDdl(before, after, planMigration(before, after));
    expect(migration.up.filter((sql) => /constraint|check/i.test(sql))).toEqual([]);
    const diff = catalogDiff(await readCatalog(original), await readCatalog(rebuilt));
    await Promise.all([original.close(), rebuilt.close()]);
    expect(diff).toMatchSnapshot();
  });
});
