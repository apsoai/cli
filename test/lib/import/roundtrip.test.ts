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
  test("generated keys and named NOT VALID constraints survive migration and reimport", async () => {
    const original = await database(`
      CREATE TABLE parents (seed integer NOT NULL,
        id integer GENERATED ALWAYS AS (seed * 2) STORED CONSTRAINT parent_key PRIMARY KEY);
      CREATE TABLE children (id serial PRIMARY KEY, seed integer NOT NULL,
        parent_id integer GENERATED ALWAYS AS (seed * 2) STORED);
      ALTER TABLE children ADD CONSTRAINT pending_parent FOREIGN KEY (parent_id)
        REFERENCES parents(id) ON UPDATE RESTRICT DEFERRABLE INITIALLY DEFERRED NOT VALID;
      ALTER TABLE children ADD CONSTRAINT pending_seed CHECK (parent_id > 0) NOT VALID;
      CREATE INDEX child_parent_idx ON children(parent_id);
    `);
    const rebuilt = await database("");
    try {
      const before = pgToApsorc(await introspectClient(original, "public")).apsorc as unknown as ApsorcType;
      const empty = { ...before, entities: [], relationships: [] };
      // Existing rows may violate both constraints. Add them to a populated
      // table so an accidental validation scan fails the migration.
      const initial = structuredClone(before);
      const child = initial.entities.find((e) => e.name === "children")!;
      delete child.checks;
      delete child.foreignKeys;
      const { up } = changeDdl(empty, initial, planMigration(empty, initial));
      await rebuilt.exec(up.join(";\n"));
      await rebuilt.exec("INSERT INTO children(seed) VALUES (-1)");
      const added = changeDdl(initial, before, planMigration(initial, before)).up;
      expect(added).toHaveLength(2);
      expect(added.every((sql) => sql.endsWith(" NOT VALID"))).toBe(true);
      await rebuilt.exec(added.join(";\n"));
      expect(catalogDiff(await readCatalog(original), await readCatalog(rebuilt))).toEqual([]);
      const after = pgToApsorc(await introspectClient(rebuilt, "public")).apsorc as unknown as ApsorcType;
      expect(changeDdl(before, after, planMigration(before, after)).up).toEqual([]);
      await rebuilt.exec("INSERT INTO parents(seed) VALUES (3)");
      const inserted = await rebuilt.query('INSERT INTO children(seed) VALUES (3) RETURNING parent_id AS "parentId"');
      expect(inserted.rows).toEqual([{ parentId: 6 }]);

      // Recomputing a referenced key must also restore its dependencies.
      const next = structuredClone(before);
      for (const entity of next.entities)
        for (const field of entity.fields ?? [])
          if (field.generated) field.generated = "(seed * 3)";
      const migration = changeDdl(before, next, planMigration(before, next));
      expect(migration.up.join("\n")).not.toMatch(/validate constraint/i);
      await rebuilt.exec(migration.up.join(";\n"));
      const updated = await rebuilt.query('SELECT parent_id AS "parentId" FROM children ORDER BY id');
      expect(updated.rows).toEqual([{ parentId: -3 }, { parentId: 9 }]);
      const imported = pgToApsorc(await introspectClient(rebuilt, "public")).apsorc;
      expect(imported).toEqual(next);
    } finally {
      await Promise.all([original.close(), rebuilt.close()]);
    }
  });

  test("an imported range partition layout round-trips on PostgreSQL", async () => {
    const original = await database(`
      CREATE TABLE events (id integer, created_at timestamptz, PRIMARY KEY (id, created_at))
        PARTITION BY RANGE (created_at);
      CREATE TABLE events_dec PARTITION OF events
        FOR VALUES FROM ('2026-12-01T00:00:00Z') TO ('2027-01-01T00:00:00Z');
      CREATE TABLE events_jan PARTITION OF events
        FOR VALUES FROM ('2027-01-01T00:00:00Z') TO ('2027-02-01T00:00:00Z');
      CREATE TABLE events_default PARTITION OF events DEFAULT;
    `);
    const { apsorc } = pgToApsorc(await introspectClient(original, "public"));
    const rebuilt = await database(
      schemaDdl(parseApsorcV2(apsorc as unknown as ApsorcType)).join(";\n")
    );
    try {
      expect(apsorc.entities.map((entity) => entity.name)).toEqual(["events"]);
      const diff = catalogDiff(await readCatalog(original), await readCatalog(rebuilt));
      expect(diff).toEqual([]);
      const before = apsorc as unknown as ApsorcType;
      const after = pgToApsorc(await introspectClient(rebuilt, "public")).apsorc as unknown as ApsorcType;
      expect(changeDdl(before, after, planMigration(before, after)).up).toEqual([]);
      const empty = { ...before, entities: [], relationships: [] };
      expect(changeDdl(empty, before, planMigration(empty, before)).up).toEqual(
        schemaDdl(parseApsorcV2(before))
      );
      await rebuilt.exec(`INSERT INTO events VALUES
        (1, '2026-12-31T23:59:59Z'), (2, '2027-01-01T00:00:00Z'), (3, '2027-02-01T00:00:00Z')`);
      const { rows } = await rebuilt.query("SELECT id, tableoid::regclass::text AS partition FROM events ORDER BY id");
      expect(rows).toEqual([
        { id: 1, partition: "events_dec" },
        { id: 2, partition: "events_jan" },
        { id: 3, partition: "events_default" },
      ]);
    } finally {
      await Promise.all([original.close(), rebuilt.close()]);
    }
  });

  test("partition-specific indexes are reported instead of lost", async () => {
    const original = await database(`
      CREATE TABLE events (id integer, created_at date, PRIMARY KEY (id, created_at))
        PARTITION BY RANGE (created_at);
      CREATE TABLE events_dec PARTITION OF events
        FOR VALUES FROM ('2026-12-01') TO ('2027-01-01');
      CREATE INDEX events_dec_date ON events_dec (created_at);
    `);
    try {
      await expect(introspectClient(original, "public")).rejects.toThrow(
        /events_dec: import supports same-schema leaf partitions/
      );
    } finally {
      await original.close();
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
