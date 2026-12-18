import { expect, describe, test } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import { parseApsorcV2 } from "../../../src/lib/apsorc-parser";
import { constraintName, schemaDdl } from "../../../src/lib/ddl";
import { parseRelationships } from "../../../src/lib/utils/relationships";
import { ticketApsorc } from "../../helpers/ticket-apsorc";
import { catalogDiff, readCatalog } from "../../../src/lib/ddl/catalog";

// Correctness against real generated services is checked by
// project-parity.test.ts (opt-in). These run everywhere: the DDL must run on
// Postgres, and any change to what it writes shows up as a snapshot diff.
const fixtures = path.join(__dirname, "../../fixtures");
const cases: [string, string][] = [
  ...fs
    .readdirSync(path.join(fixtures, "plan"))
    .map((c): [string, string] => [
      c,
      path.join(fixtures, "plan", c, "after.apsorc"),
    ]),
  ["inventory-multi-fk", path.join(fixtures, "inventory-multi-fk.apsorc")],
  ["coverage", path.join(fixtures, "ddl", "coverage.apsorc")],
  // apsoai/cli#241, #243: kept foreign key column names and timestamptz.
  ["join-column", path.join(fixtures, "ddl", "join-column.apsorc")],
  ["duplicate-index", path.join(fixtures, "ddl", "duplicate-index.apsorc")],
  ["one-to-one-unique", path.join(fixtures, "ddl", "one-to-one-unique.apsorc")],
  // apsoai/cli#296: field shorthands make check constraints.
  ["shorthands", path.join(fixtures, "ddl", "shorthands.apsorc")],
];
const ddl = (file: string) =>
  schemaDdl(parseApsorcV2(JSON.parse(fs.readFileSync(file).toString())));

// One entity with both timestamp columns, plus the given entity settings.
const note = (entity: object) =>
  schemaDdl(
    parseApsorcV2({ version: 2, rootFolder: "src", entities: [{ name: "Note", created_at: true, updated_at: true, ...entity }], relationships: [] } as any)
  );

describe("schemaDdl", () => {
  test("names match TypeORM's DefaultNamingStrategy", () => {
    // Names from a migration TypeORM generated for contact.companyId.
    expect(constraintName.foreignKey("contact", ["companyId"])).toBe(
      "FK_196374b312744cf2c400c962383"
    );
    expect(constraintName.index("contact", ["companyId"])).toBe(
      "IDX_196374b312744cf2c400c96238"
    );
    expect(constraintName.primaryKey("organization", ["id"])).toBe(
      "PK_472c1f99a32def1b0abb219cd67"
    );
  });

  test.each(cases)(
    "%s runs on Postgres and matches its snapshot",
    async (_name, file) => {
      const statements = ddl(file);
      const { PGlite } = await import("@electric-sql/pglite");
      const db = new PGlite();
      await db.exec(statements.join(";\n"));
      await db.close();
      expect(statements).toMatchSnapshot();
    }
  );

  // apsoai/cli#243: timestamp stays the default; timestampType matches a
  // database whose columns already carry a time zone, so migrate plans nothing.
  test("timestampType sets the created_at and updated_at column type, timestamp by default", async () => {
    const plain = note({});
    expect(plain.join("\n")).toContain('"created_at" TIMESTAMP NOT NULL DEFAULT now()');
    expect(plain.join("\n")).toContain('"updated_at" TIMESTAMP NOT NULL DEFAULT now()');

    const { PGlite } = await import("@electric-sql/pglite");
    const build = async (...batches: string[][]) => {
      const db = new PGlite();
      // eslint-disable-next-line no-await-in-loop
      for (const b of batches) await db.exec(b.join(";\n"));
      const catalog = await readCatalog(db);
      await db.close();
      return catalog;
    };
    // An existing database: the same table with time zones on both columns.
    const existing = await build(plain, [
      "ALTER TABLE note ALTER COLUMN created_at TYPE timestamptz",
      "ALTER TABLE note ALTER COLUMN updated_at TYPE timestamptz",
    ]);
    expect(catalogDiff(existing, await build(note({ timestampType: "timestamptz" })))).toEqual([]);
    expect(catalogDiff(existing, await build(plain))).not.toEqual([]);
  });

  // apsoai/cli#241
  test("joinColumnName names the foreign key column, and indexes may name it three ways", () => {
    // Parsed without the linter: @apso/schema-tools accepts the column name
    // in "indexes" only after its own release (apsoai/cli#244).
    const statements = schemaDdl({
        entities: [
          { name: "Patient", primaryKeyType: "uuid" },
          {
            name: "Enrollment",
            fields: [{ name: "year", type: "integer" }, { name: "kind", type: "text" }, { name: "seat", type: "integer" }],
            uniques: [{ fields: ["patient", "year"], name: "enrollment_patient_year_uq" }],
            indexes: [{ fields: ["patientId", "kind"] }, { fields: ["patient_id", "seat"] }],
          },
        ],
        relationshipMap: parseRelationships([
          { from: "Enrollment", to: "Patient", type: "ManyToOne", joinColumnName: "patient_id" },
        ]),
      } as any).join("\n");
    expect(statements).toContain('"patient_id" uuid NOT NULL');
    expect(statements).not.toContain('"patientId"');
    expect(statements).toContain('CONSTRAINT "enrollment_patient_year_uq" UNIQUE ("patient_id", "year")');
    expect(statements).toContain('("patient_id", "kind")');
    expect(statements).toContain('("patient_id", "seat")');
    expect(statements).toContain('FOREIGN KEY ("patient_id") REFERENCES "patient"("id")');
  });

  test("an index declared twice is created once (it would fail on deploy)", () => {
    const creates = ddl(path.join(fixtures, "ddl", "duplicate-index.apsorc")).filter((s) => / INDEX /.test(s));
    expect(creates.filter((s) => s.includes('("projectId")'))).toHaveLength(1);
    expect(creates.filter((s) => s.includes('("title")'))).toEqual([expect.stringContaining("UNIQUE INDEX")]);
  });
});

// apsoai/cli#296
const ticketDdl = (fields: unknown[]) => schemaDdl(parseApsorcV2(ticketApsorc(fields) as never));
const ticketTable = (fields: unknown[]) => ticketDdl(fields).find((s) => s.startsWith('CREATE TABLE "ticket"'))!;

describe("field shorthands in the DDL", () => {
  test("[296.4] the table has the check constraint under its checkName", () => {
    expect(ticketTable([{ name: "status", type: "varchar", values: ["open", "closed"], checkName: "ticket_status_ck" }])).toContain(
      `CONSTRAINT "ticket_status_ck" CHECK ("status" IN ('open', 'closed'))`
    );
  });

  test("[296.5] a check with no checkName is named as TypeORM names it", () => {
    const name = constraintName.check("ticket", `"quantity" >= 0`);
    expect(ticketTable([{ name: "quantity", type: "integer", min: 0 }])).toContain(`CONSTRAINT "${name}" CHECK ("quantity" >= 0)`);
  });

  test("[296.6] a nullable field with values accepts NULL and refuses a value outside the list", async () => {
    const { PGlite } = await import("@electric-sql/pglite");
    const db = new PGlite();
    try {
      await db.exec(ticketDdl([{ name: "status", type: "varchar", nullable: true, values: ["open", "closed"] }]).join(";\n"));
      await db.query("INSERT INTO ticket (status) VALUES (NULL)");
      await expect(db.query("INSERT INTO ticket (status) VALUES ('archived')")).rejects.toThrow(/check constraint/);
      const count = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM ticket");
      expect(count.rows[0].n).toBe(1);
    } finally {
      await db.close();
    }
  });

  test("[296.7] a single quote in a values entry is doubled in the check", () => {
    expect(ticketTable([{ name: "resolution", type: "varchar", values: ["won't fix", "done"] }])).toContain(
      `CHECK ("resolution" IN ('won''t fix', 'done'))`
    );
  });
});
