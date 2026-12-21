import { expect, describe, test } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import { ApsorcNamingError, parseApsorcV2 } from "../../../src/lib/apsorc-parser";
import { constraintName, schemaDdl } from "../../../src/lib/ddl";
import {
  getRelationshipForTemplate,
  parseRelationships,
} from "../../../src/lib/utils/relationships";
import {
  backReference,
  backReferenceFirst,
  createTable,
  pointer,
  pointerFirst,
  workspaceApsorc,
} from "../../helpers/pointer-and-back-reference";
import { catalogDiff, readCatalog } from "../../../src/lib/ddl/catalog";
import { ticketApsorc } from "../../helpers/ticket-apsorc";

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
  // apsoai/cli#308: a pointer declared before its back reference.
  ["two-many-to-one", path.join(fixtures, "ddl", "two-many-to-one.apsorc")],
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

// apsoai/cli#308: a declared ManyToOne wins over the OneToMany inverse that
// another ManyToOne implies with the same key, in either declaration order.
const runs = async (statements: string[]) => {
  const { PGlite } = await import("@electric-sql/pglite");
  const db = new PGlite();
  await db.exec(statements.join(";\n"));
  await db.close();
};
const fk = (from: string, column: string, to: string) =>
  new RegExp(`^ALTER TABLE "${from}" ADD CONSTRAINT "FK_\\w+" FOREIGN KEY \\("${column}"\\) REFERENCES "${to}"\\("id"\\)`);

describe("a pointer and its back reference (apsoai/cli#308)", () => {

  test("[308.1] creates user.workspaceId when the pointer is declared first", async () => {
    const statements = schemaDdl(parseApsorcV2(workspaceApsorc(pointerFirst)));
    await runs(statements);
    expect(createTable(statements, "user")).toContain('"workspaceId" integer NOT NULL');
    expect(createTable(statements, "workspace")).toContain('"ownerId" integer');
    expect(createTable(statements, "workspace")).not.toContain('"ownerId" integer NOT NULL');
    expect(statements.filter((s) => fk("user", "workspaceId", "workspace").test(s))).toHaveLength(1);
    expect(statements.filter((s) => fk("workspace", "ownerId", "user").test(s))).toHaveLength(1);
  });

  test("[308.2] creates both foreign key columns when the back reference is declared first", async () => {
    const statements = schemaDdl(parseApsorcV2(workspaceApsorc(backReferenceFirst)));
    await runs(statements);
    expect(createTable(statements, "user")).toContain('"workspaceId" integer NOT NULL');
    expect(createTable(statements, "workspace")).toContain('"ownerId" integer');
    expect(createTable(statements, "workspace")).not.toContain('"ownerId" integer NOT NULL');
    expect(statements).toEqual(schemaDdl(parseApsorcV2(workspaceApsorc(pointerFirst))));
  });

  test("[308.3] builds an index on the back reference's foreign key column", () => {
    const apsorc = workspaceApsorc(pointerFirst, { indexes: [{ fields: ["workspaceId"] }] });
    expect(() => parseApsorcV2(apsorc)).not.toThrow();
    const statements = schemaDdl(parseApsorcV2(apsorc));
    expect(statements.filter((s) => /^CREATE INDEX "IDX_\w+" ON "user" \("workspaceId"\)$/.test(s))).toHaveLength(1);
    // The fixture is the same schema; its snapshot is checked in "schemaDdl" above.
    const fixture = JSON.parse(fs.readFileSync(path.join(fixtures, "ddl", "two-many-to-one.apsorc")).toString());
    expect(fixture.relationships).toEqual(pointerFirst);
    expect(cases.map(([name]) => name)).toContain("two-many-to-one");
  });

  test("[308.4] keeps one foreign key column when the pointer sets bi_directional to false", () => {
    const oneWay = { ...pointer, bi_directional: false };
    const map = parseRelationships([oneWay, backReference]);
    const forUser = getRelationshipForTemplate("User", map.User);
    expect(forUser.filter((r) => r.name === "Workspace")).toEqual([
      expect.objectContaining({ type: "ManyToOne", name: "Workspace" }),
    ]);
    const statements = schemaDdl(parseApsorcV2(workspaceApsorc([oneWay, backReference])));
    expect(createTable(statements, "user").match(/"workspaceId"/g)).toHaveLength(1);
    expect(statements).toEqual(schemaDdl(parseApsorcV2(workspaceApsorc([backReference, oneWay]))));
  });

  test("[308.5] keeps the owning side of a ManyToMany declared from both entities", () => {
    const relationships = [
      { from: "User", to: "Workspace", type: "ManyToMany", to_name: "memberWorkspaces", bi_directional: true, joinTableName: "workspace_members" },
      { from: "Workspace", to: "User", type: "ManyToMany", to_name: "members", bi_directional: true },
    ] as any;
    const map = parseRelationships(relationships);
    const user = getRelationshipForTemplate("User", map.User).filter((r) => r.name === "Workspace");
    const workspace = getRelationshipForTemplate("Workspace", map.Workspace).filter((r) => r.name === "User");
    expect(user.every((r) => r.joinTable)).toBe(true);
    expect(user.length).toBeGreaterThan(0);
    expect(workspace.every((r) => !r.joinTable)).toBe(true);
    expect(workspace.length).toBeGreaterThan(0);
    const statements = schemaDdl(parseApsorcV2(workspaceApsorc(relationships)));
    expect(statements.filter((s) => s.startsWith('CREATE TABLE "workspace_members" '))).toHaveLength(1);

    const notOwner = { name: "Workspace", type: "ManyToMany" as const, referenceName: "memberWorkspaces", join: false };
    const owner = { ...notOwner, join: true };
    const joinSecond = getRelationshipForTemplate("User", [notOwner, owner]);
    expect(joinSecond).toHaveLength(1);
    expect(joinSecond[0].joinTable).toBe(true);
    expect(getRelationshipForTemplate("User", [owner, notOwner])).toEqual(joinSecond);
  });

  test("[308.6] rejects an index on a column no relationship creates with INDEX_UNKNOWN_FIELD", () => {
    const apsorc = workspaceApsorc(pointerFirst, { indexes: [{ fields: ["ghostId"] }] });
    let error: unknown;
    try {
      parseApsorcV2(apsorc);
    } catch (error_) {
      error = error_;
    }
    expect(error).toBeInstanceOf(ApsorcNamingError);
    expect(error).toMatchObject({ code: "INDEX_UNKNOWN_FIELD", entity: "User", field: "ghostId" });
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