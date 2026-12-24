import { expect, describe, test } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import { ApsorcType, parseApsorcV2 } from "../../../src/lib/apsorc-parser";
import { Field } from "../../../src/lib/types";
import { schemaDdl, schemaModel } from "../../../src/lib/ddl";
import { changeDdl, downDdl } from "../../../src/lib/ddl/change";
import { catalogDiff, readCatalog } from "../../../src/lib/ddl/catalog";
import { openQuestions, planMigration } from "../../../src/lib/plan";
import { answeredPlan, answers } from "./answers";

const dir = (c: string) => path.join(__dirname, "../../fixtures/plan", c);
const read = (c: string, f: string) =>
  fs.readFileSync(path.join(dir(c), f)).toString();

const pglite = async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  return new PGlite();
};

describe("changeDdl on the migration eval cases", () => {
  test.each(Object.keys(answers))("%s", async (c) => {
    const before = JSON.parse(read(c, "before.apsorc"));
    const after = JSON.parse(read(c, "after.apsorc"));
    const plan = answeredPlan(c, before, after);
    expect(openQuestions(plan)).toEqual([]);

    const db = await pglite();
    await db.exec(schemaDdl(parseApsorcV2(before)).join(";\n"));
    await db.exec(read(c, "seed.sql"));
    await db.exec(changeDdl(before, after, plan).up.join(";\n"));

    const fresh = await pglite();
    await fresh.exec(schemaDdl(parseApsorcV2(after)).join(";\n"));
    expect(
      catalogDiff(await readCatalog(fresh), await readCatalog(db))
    ).toEqual([]);

    const failed: string[] = [];
    const checks = read(c, "checks.sql")
      .split(";\n")
      .filter((s) => s.trim());
    const results = await Promise.all(
      checks.map((sql) => db.query<{ ok: boolean; label: string }>(sql))
    );
    for (const result of results)
      for (const row of result.rows)
        if (row.ok !== true) failed.push(row.label);
    expect(failed).toEqual([]);
    await db.close();
    await fresh.close();
  });

  test("answering drop instead of rename loses the data, and the checks catch it", async () => {
    const c = "rename-field";
    const before = JSON.parse(read(c, "before.apsorc"));
    const after = JSON.parse(read(c, "after.apsorc"));
    const first = planMigration(before, after);
    first.questions[0].answer = "drop";
    const plan = planMigration(before, after, first);
    const db = await pglite();
    await db.exec(schemaDdl(parseApsorcV2(before)).join(";\n"));
    await db.exec(read(c, "seed.sql"));
    await db.exec(changeDdl(before, after, plan).up.join(";\n"));
    const result = await db.query<{ ok: boolean }>(
      read(c, "checks.sql").split(";\n")[0]
    );
    expect(result.rows[0].ok).toBe(false);
    await db.close();
  });

  test("a plain cast fails on a value that is not a number", async () => {
    const c = "type-change";
    const before = JSON.parse(read(c, "before.apsorc"));
    const after = JSON.parse(read(c, "after.apsorc"));
    const plan = planMigration(before, after);
    plan.questions[0].answer = "cast";
    const db = await pglite();
    await db.exec(schemaDdl(parseApsorcV2(before)).join(";\n"));
    await db.exec(read(c, "seed.sql"));
    await expect(
      db.exec(changeDdl(before, after, plan).up.join(";\n"))
    ).rejects.toThrow(/invalid input syntax/);
    await db.close();
  });
});

test("an .apsorc without a relationships key renders (fresh scaffolds omit it)", () => {
  const label = { name: "label", type: "text" };
  const note = { name: "note", type: "text", nullable: true };
  const before = {
    version: 2,
    entities: [{ name: "SmokeWidget", fields: [label] }],
  } as unknown as ApsorcType;
  const after = {
    version: 2,
    entities: [{ name: "SmokeWidget", fields: [label, note] }],
  } as unknown as ApsorcType;
  const plan = planMigration(before, after);
  expect(changeDdl(before, after, plan).up).toEqual([
    'ALTER TABLE "smoke_widget" ADD "note" text',
  ]);
  expect(downDdl(before, after, plan)).toEqual({
    down: [expect.stringMatching(/"smoke_widget" DROP COLUMN "note"/)],
  });
});

describe("downDdl reverses each eval case", () => {
  // Split and cast lose detail by design (trimmed whitespace, 'n/a').
  const lossy = new Set(["split-field", "type-change"]);
  test.each(Object.keys(answers))("%s", async (c) => {
    const before = JSON.parse(read(c, "before.apsorc"));
    const after = JSON.parse(read(c, "after.apsorc"));
    const plan = answeredPlan(c, before, after);
    const reverse = downDdl(before, after, plan);
    expect(reverse).toHaveProperty("down");
    const down = (reverse as { down: string[] }).down;

    const db = await pglite();
    await db.exec(schemaDdl(parseApsorcV2(before)).join(";\n"));
    await db.exec(read(c, "seed.sql"));
    const tables = schemaModel(parseApsorcV2(before)).tables.map((t) => t.name);
    const rows = async () =>
      Promise.all(
        tables.map(async (t) => {
          const r = await db.query(`SELECT * FROM "${t}" ORDER BY 1`);
          return r.rows;
        })
      );
    const seeded = await rows();
    await db.exec(changeDdl(before, after, plan).up.join(";\n"));
    await db.exec(down.join(";\n"));

    const fresh = await pglite();
    await fresh.exec(schemaDdl(parseApsorcV2(before)).join(";\n"));
    expect(
      catalogDiff(await readCatalog(fresh), await readCatalog(db))
    ).toEqual([]);
    if (!lossy.has(c)) expect(await rows()).toEqual(seeded);
    await db.close();
    await fresh.close();
  });
});

const ticketStatus = (values: string[], length?: number) =>
  ({
    version: 2,
    rootFolder: "src",
    entities: [{ name: "Ticket", fields: [{ name: "status", type: "varchar", values, ...(length ? { length } : {}) }] }],
    relationships: [],
  }) as unknown as ApsorcType;

/** Runs the change from before to after on PGlite with one row whose status was removed (apsoai/cli#296). */
const migrateStatus = async (before: ApsorcType, after: ApsorcType, removed: string, answer: string) => {
  const plan = planMigration(before, after);
  const id = `enum:Ticket.status:${removed}`;
  expect(plan.questions.map((x) => x.id)).toContain(id);
  for (const x of plan.questions) if (x.id === id) x.answer = answer;
  const db = await pglite();
  await db.exec(schemaDdl(parseApsorcV2(before)).join(";\n"));
  await db.query(`INSERT INTO "ticket" ("status") VALUES ($1)`, [removed]);
  await db.exec(changeDdl(before, after, plan).up.join(";\n"));
  const rows = await db.query<{ status: string }>(`SELECT "status" FROM "ticket"`);
  return { db, rows: rows.rows.map((r) => r.status) };
};

describe("a removed value of a text field with values", () => {

  test("[296.23] a removed value is mapped before a narrower column length is applied", async () => {
    const before = ticketStatus(["pending_approval", "open", "closed"], 25);
    const after = ticketStatus(["open", "closed"], 10);
    const { db, rows } = await migrateStatus(before, after, "pending_approval", "closed");
    expect(rows).toEqual(["closed"]);
    const fresh = await pglite();
    await fresh.exec(schemaDdl(parseApsorcV2(after)).join(";\n"));
    expect(catalogDiff(await readCatalog(fresh), await readCatalog(db))).toEqual([]);
    await db.close();
    await fresh.close();
  });

  test.each([
    [25, ["pending.approval", "open"], "pending.approval", 25, ["open", "closed"], "closed"],
    [10, ["a:b", "open"], "a:b", 10, ["open", "closed"], "open"],
    [1, ["a", "b"], "a", 20, ["approved", "b"], "approved"],
  ])(
    "[296.25] length %i values %j: %s is mapped with length %i values %j to %s",
    async (oldLength, oldValues, removed, newLength, newValues, answer) => {
      const { db, rows } = await migrateStatus(ticketStatus(oldValues, oldLength), ticketStatus(newValues, newLength), removed, answer);
      expect(rows).toEqual([answer]);
      await db.close();
    }
  );
  test("the answered mapping moves rows before the new check is added, and the reverse maps back", async () => {
    const before = ticketStatus(["open", "pending", "closed"]);
    const after = ticketStatus(["open", "closed"]);
    const plan = planMigration(before, after);
    expect(plan.questions.map((x) => x.id)).toEqual(["enum:Ticket.status:pending"]);
    plan.questions[0].answer = "closed";
    const db = await pglite();
    await db.exec(schemaDdl(parseApsorcV2(before)).join(";\n"));
    await db.exec(`INSERT INTO "ticket" ("status") VALUES ('open'), ('pending')`);
    await db.exec(changeDdl(before, after, plan).up.join(";\n"));
    const rows = await db.query<{ status: string }>(`SELECT "status" FROM "ticket" ORDER BY "id"`);
    expect(rows.rows.map((r) => r.status)).toEqual(["open", "closed"]);
    const fresh = await pglite();
    await fresh.exec(schemaDdl(parseApsorcV2(after)).join(";\n"));
    expect(catalogDiff(await readCatalog(fresh), await readCatalog(db))).toEqual([]);
    const reverse = downDdl(before, after, plan);
    expect(reverse).toHaveProperty("down");
    await db.exec((reverse as { down: string[] }).down.join(";\n"));
    await db.close();
    await fresh.close();
  });

  test("the answered mapping also runs when the column length changes in the same migration", async () => {
    const before = ticketStatus(["open", "pending", "closed"], 20);
    const after = ticketStatus(["open", "closed"], 50);
    const plan = planMigration(before, after);
    for (const x of plan.questions) if (x.id === "enum:Ticket.status:pending") x.answer = "closed";
    const db = await pglite();
    await db.exec(schemaDdl(parseApsorcV2(before)).join(";\n"));
    await db.exec(`INSERT INTO "ticket" ("status") VALUES ('open'), ('pending')`);
    await db.exec(changeDdl(before, after, plan).up.join(";\n"));
    const rows = await db.query<{ status: string }>(`SELECT "status" FROM "ticket" ORDER BY "id"`);
    expect(rows.rows.map((r) => r.status)).toEqual(["open", "closed"]);
    await db.close();
  });
});

describe("array fields", () => {
  const schema = (fields: Field[]): ApsorcType => ({
    version: 2,
    rootFolder: "src",
    apiType: "Rest" as ApsorcType["apiType"],
    entities: [{ name: "Email", fields }],
    relationships: [],
  });
  const subject: Field = { name: "subject", type: "text" };

  test("columns are text[] unless elementType is set", () => {
    const [table] = schemaModel(
      parseApsorcV2(
        schema([
          { name: "toAddresses", type: "array" },
          {
            name: "ids",
            type: "array",
            elementType: "integer",
            nullable: true,
          },
        ])
      )
    ).tables;
    expect(table.columns.slice(1).map((c) => c.sql)).toEqual([
      '"toAddresses" text[] NOT NULL',
      '"ids" integer[]',
    ]);
  });

  test("an elementType that is not a type name is refused", () => {
    expect(() =>
      schemaModel(
        parseApsorcV2(
          schema([{ name: "x", type: "array", elementType: "text); DROP" }])
        )
      )
    ).toThrow(/invalid elementType/);
  });

  test("adding one to an existing table, then changing its elementType", async () => {
    const v1 = schema([subject]);
    const v2 = schema([subject, { name: "cc", type: "array", nullable: true }]);
    const v3 = schema([
      subject,
      { name: "cc", type: "array", elementType: "integer", nullable: true },
    ]);
    const db = await pglite();
    await db.exec(schemaDdl(parseApsorcV2(v1)).join(";\n"));
    await db.exec(`INSERT INTO "email" ("subject") VALUES ('hi')`);
    const up = [
      [v1, v2],
      [v2, v3],
    ].flatMap(([from, to]) => {
      const plan = planMigration(from, to);
      for (const x of plan.questions) x.answer = "cast";
      expect(openQuestions(planMigration(from, to, plan))).toEqual([]);
      return changeDdl(from, to, plan).up;
    });
    expect(up).toContain(
      'ALTER TABLE "email" ALTER COLUMN "cc" TYPE integer[] USING "cc"::integer[]'
    );
    await db.exec(up.join(";\n"));
    const fresh = await pglite();
    await fresh.exec(schemaDdl(parseApsorcV2(v3)).join(";\n"));
    expect(
      catalogDiff(await readCatalog(fresh), await readCatalog(db))
    ).toEqual([]);
    await db.close();
    await fresh.close();
  });

  test("a value to an array takes SQL, not a plain cast", async () => {
    const before = schema([{ name: "to", type: "text" }]);
    const after = schema([{ name: "to", type: "array" }]);
    const plan = planMigration(before, after);
    expect(plan.questions.map((x) => x.options)).toEqual([["sql"]]);
    plan.questions[0].answer = "cast";
    expect(openQuestions(planMigration(before, after, plan))).toHaveLength(1);
    expect(() => changeDdl(before, after, plan)).toThrow(/plain cast/);

    plan.questions[0].answer = "sql";
    plan.questions[0].sql = `ARRAY["to"]`;
    const db = await pglite();
    await db.exec(schemaDdl(parseApsorcV2(before)).join(";\n"));
    await db.exec(`INSERT INTO "email" ("to") VALUES ('a@b.co')`);
    await db.exec(changeDdl(before, after, plan).up.join(";\n"));
    const r = await db.query<{ to: string[] }>(`SELECT "to" FROM "email"`);
    expect(r.rows[0].to).toEqual(["a@b.co"]);
    await db.close();
    // Nothing answers the way back, so the reverse is reported, not guessed.
    expect(downDdl(before, after, plan)).toHaveProperty("irreversible");
  });
});

const lineSchema = (fields: Field[]): ApsorcType => ({
  version: 2,
  rootFolder: "src",
  apiType: "Rest" as ApsorcType["apiType"],
  entities: [{ name: "Line", fields: [{ name: "quantity", type: "integer" }, ...fields] }],
  relationships: [],
});
const totalField = (generated?: string): Field => ({ name: "total", type: "integer", ...(generated && { generated }) });
const lineDdl = (field: Partial<Field>) => () =>
  schemaDdl(parseApsorcV2(lineSchema([{ ...totalField("quantity * 2"), ...field }])));

describe("generated columns", () => {
  test("added, given a new expression, then made a plain column", async () => {
    const versions = [lineSchema([]), lineSchema([totalField("quantity * 2")]), lineSchema([totalField("quantity * 3")]), lineSchema([totalField()])];
    const db = await pglite();
    await db.exec(schemaDdl(parseApsorcV2(versions[0])).join(";\n"));
    await db.exec(`INSERT INTO "line" ("quantity") VALUES (5)`);
    const totalAfter = async (step: number) => {
      const plan = planMigration(versions[step - 1], versions[step]);
      expect(openQuestions(plan)).toEqual([]);
      const { up } = changeDdl(versions[step - 1], versions[step], plan);
      await db.exec(up.join(";\n"));
      const fresh = await pglite();
      await fresh.exec(schemaDdl(parseApsorcV2(versions[step])).join(";\n"));
      expect(catalogDiff(await readCatalog(fresh), await readCatalog(db))).toEqual([]);
      await fresh.close();
      const { rows } = await db.query<{ total: number }>(`SELECT "total" FROM "line"`);
      return { up, total: rows[0].total };
    };
    // NOT NULL needs no backfill: Postgres computes the existing row.
    expect(await totalAfter(1)).toEqual({ up: ['ALTER TABLE "line" ADD "total" integer GENERATED ALWAYS AS (quantity * 2) STORED NOT NULL'], total: 10 });
    expect(await totalAfter(2)).toMatchObject({ total: 15 });
    // The computed value stays once the database stops computing it.
    expect(await totalAfter(3)).toEqual({ up: ['ALTER TABLE "line" ALTER COLUMN "total" DROP EXPRESSION'], total: 15 });
    await db.close();
  });

  test("a default is refused but a generated column can be a primary key", () => {
    expect(lineDdl({ default: "0" })).toThrow(/sets "generated" and "default"/);
    expect(lineDdl({ primary: true })().join("\n")).toContain('PRIMARY KEY ("total")');
  });
});

const vitalSchema = (foreignKeys?: ApsorcType["entities"][number]["foreignKeys"]): ApsorcType => ({
  version: 2,
  rootFolder: "src",
  apiType: "Rest" as ApsorcType["apiType"],
  entities: [
    { name: "Patient", fields: [] },
    { name: "Vital", fields: [{ name: "patient_id", type: "integer" }], ...(foreignKeys && { foreignKeys }) },
  ],
  relationships: [],
});

describe("a second foreign key on a column", () => {
  test("added, then removed", async () => {
    const key = { name: "vital_patient_fk2", column: "patient_id", to: "Patient", onDelete: "CASCADE" as const };
    const versions = [vitalSchema(), vitalSchema([key]), vitalSchema()];
    const db = await pglite();
    await db.exec(schemaDdl(parseApsorcV2(versions[0])).join(";\n"));
    const upAfter = async (step: number) => {
      const plan = planMigration(versions[step - 1], versions[step]);
      expect(openQuestions(plan)).toEqual([]);
      const { up } = changeDdl(versions[step - 1], versions[step], plan);
      await db.exec(up.join(";\n"));
      const fresh = await pglite();
      await fresh.exec(schemaDdl(parseApsorcV2(versions[step])).join(";\n"));
      expect(catalogDiff(await readCatalog(fresh), await readCatalog(db))).toEqual([]);
      await fresh.close();
      return up;
    };
    expect(await upAfter(1)).toEqual(['ALTER TABLE "vital" ADD CONSTRAINT "vital_patient_fk2" FOREIGN KEY ("patient_id") REFERENCES "patient"("id") ON DELETE CASCADE ON UPDATE NO ACTION']);
    expect(await upAfter(2)).toEqual(['ALTER TABLE "vital" DROP CONSTRAINT "vital_patient_fk2"']);
    await db.close();
  });

  test("renaming the entity or the column it names carries the entry along", async () => {
    const key = { name: "vital_patient_fk2", column: "patient_id", to: "Patient" };
    const before = vitalSchema([key]);
    const after: ApsorcType = {
      ...before,
      entities: [
        { name: "Person", fields: [] },
        { name: "Vital", fields: [{ name: "person_id", type: "integer" }], foreignKeys: [{ ...key, column: "person_id", to: "Person" }] },
      ],
    };
    const plan = planMigration(before, after);
    for (const x of plan.questions)
      x.answer = x.kind === "removedEntity" ? "rename:Person" : "rename:person_id";
    expect(plan.questions.map((x) => x.kind).sort()).toEqual(["removedEntity", "removedField"]);
    const db = await pglite();
    await db.exec(schemaDdl(parseApsorcV2(before)).join(";\n"));
    const { up } = changeDdl(before, after, plan);
    expect(up).toEqual(expect.arrayContaining([
      'ALTER TABLE "patient" RENAME TO "person"',
      'ALTER TABLE "vital" RENAME COLUMN "patient_id" TO "person_id"',
    ]));
    await db.exec(up.join(";\n"));
    const fresh = await pglite();
    await fresh.exec(schemaDdl(parseApsorcV2(after)).join(";\n"));
    expect(catalogDiff(await readCatalog(fresh), await readCatalog(db))).toEqual([]);
    expect(() => downDdl(before, after, plan)).not.toThrow();
    await fresh.close();
    await db.close();
  });

  test("a changed rule drops the key and adds it back with the new rule", () => {
    const key = { name: "fk2", column: "patient_id", to: "Patient" };
    const versions = [vitalSchema([key]), vitalSchema([{ ...key, onUpdate: "CASCADE", deferrable: "INITIALLY DEFERRED" }])];
    const plan = planMigration(versions[0], versions[1]);
    expect(openQuestions(plan)).toEqual([]);
    expect(changeDdl(versions[0], versions[1], plan).up).toEqual([
      'ALTER TABLE "vital" DROP CONSTRAINT "fk2"',
      'ALTER TABLE "vital" ADD CONSTRAINT "fk2" FOREIGN KEY ("patient_id") REFERENCES "patient"("id") ON DELETE NO ACTION ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED',
    ]);
  });

  test("a name another foreign key on the table already has is refused", () => {
    const key = { name: "fk2", column: "patient_id", to: "Patient" };
    expect(() => schemaDdl(parseApsorcV2(vitalSchema([key, key])))).toThrow(
      'Vital "foreignKeys" entry "fk2" repeats the name of another foreign key on Vital.'
    );
  });

  test("an entry on a column the entity does not have is refused", () => {
    const apsorc = parseApsorcV2({
      version: 2,
      rootFolder: "src",
      apiType: "Rest" as ApsorcType["apiType"],
      entities: [{ name: "Vital", fields: [], foreignKeys: [{ name: "fk2", column: "nope", to: "Vital" }] }],
      relationships: [],
    });
    expect(() => schemaDdl(apsorc)).toThrow('names column "nope", which Vital does not have');
  });
});

describe("extensions", () => {
  test("adding a uuid-keyed entity creates uuid-ossp before the table", async () => {
    const base = {
      version: 2,
      rootFolder: "src",
      apiType: "Rest" as ApsorcType["apiType"],
      relationships: [],
    };
    const note = {
      name: "Note",
      fields: [{ name: "body", type: "text" } as Field],
    };
    const v1: ApsorcType = { ...base, entities: [note] };
    const v2: ApsorcType = {
      ...base,
      entities: [
        note,
        {
          name: "Event",
          primaryKeyType: "uuid",
          fields: [{ name: "kind", type: "text" } as Field],
        } as never,
      ],
    };
    const { up } = changeDdl(v1, v2, planMigration(v1, v2));
    const ext = up.indexOf('CREATE EXTENSION IF NOT EXISTS "uuid-ossp"');
    expect(ext).toBe(0);
    expect(
      up.findIndex((x) => x.startsWith('CREATE TABLE "event"'))
    ).toBeGreaterThan(ext);
    const { PGlite } = await import("@electric-sql/pglite");
    // eslint-disable-next-line @typescript-eslint/no-var-requires, camelcase, node/no-missing-require
    const { uuid_ossp } = require("@electric-sql/pglite/contrib/uuid_ossp");
    // eslint-disable-next-line camelcase
    const db = new PGlite({ extensions: { uuid_ossp } });
    await db.exec(schemaDdl(parseApsorcV2(v1)).join(";\n"));
    await db.exec(up.join(";\n"));
    const r = await db.query<{ id: string }>(
      `INSERT INTO "event" ("kind") VALUES ('x') RETURNING "id"`
    );
    expect(r.rows[0].id).toMatch(/^[\da-f-]{36}$/);
    await db.close();
  });

  test("a change that adds no uuid table adds no extension", () => {
    const base = {
      version: 2,
      rootFolder: "src",
      apiType: "Rest" as ApsorcType["apiType"],
      relationships: [],
    };
    const v1: ApsorcType = {
      ...base,
      entities: [{ name: "Note", fields: [{ name: "body", type: "text" }] }],
    };
    const v2: ApsorcType = {
      ...base,
      entities: [
        {
          name: "Note",
          fields: [
            { name: "body", type: "text" },
            { name: "title", type: "text", nullable: true },
          ],
        },
      ],
    };
    expect(
      changeDdl(v1, v2, planMigration(v1, v2)).up.some((x) =>
        x.startsWith("CREATE EXTENSION")
      )
    ).toBe(false);
  });
});

const ledgerSchema = (primaryKeyType?: string) =>
  ({
    version: 2,
    entities: [{ name: "Ledger", ...(primaryKeyType && { primaryKeyType }), fields: [{ name: "label", type: "text" }] }],
  } as unknown as ApsorcType);

test("serial to bigserial widens the sequence as well as the column", async () => {
  const [before, after] = [ledgerSchema(), ledgerSchema("bigserial")];
  const plan = planMigration(before, after);
  const db = await pglite();
  await db.exec(schemaDdl(parseApsorcV2(before)).join(";\n"));
  const types = async () => {
    const res = await db.query<{ t: string }>(
      `select data_type::text as t from information_schema.columns where table_name = 'ledger' and column_name = 'id'
       union all select data_type::text from pg_sequences where sequencename = 'ledger_id_seq'`
    );
    return res.rows.map((r) => r.t);
  };
  await db.exec(changeDdl(before, after, plan).up.join(";\n"));
  expect(await types()).toEqual(["bigint", "bigint"]);
  const { down } = downDdl(before, after, plan) as { down: string[] };
  await db.exec(down.join(";\n"));
  expect(await types()).toEqual(["integer", "integer"]);
});

// #377: a migration that only adds enum values gets a down that restores the
// old type, guarded so it refuses to run while a row holds an added value.
type Db = Awaited<ReturnType<typeof pglite>>;
const memberSchema = (role: string[], more: Field[] = [], others: ApsorcType["entities"] = []): ApsorcType => ({
  version: 2,
  rootFolder: "src",
  apiType: "Rest" as ApsorcType["apiType"],
  entities: [
    { name: "Member", fields: [{ name: "role", type: "enum", values: role } as Field, ...more] },
    ...others,
  ],
  relationships: [],
});
const projectEntity = (status: string[]) => [
  { name: "Project", fields: [{ name: "status", type: "enum", values: status } as Field] },
];
const reversible = (b: ApsorcType, a: ApsorcType, plan = planMigration(b, a)) => {
  expect(openQuestions(plan)).toEqual([]);
  const { up } = changeDdl(b, a, plan);
  const reverse = downDdl(b, a, plan);
  expect(reverse).not.toHaveProperty("irreversible");
  return { up, down: (reverse as { down: string[] }).down };
};
const built = async (schema: ApsorcType) => {
  const db = await pglite();
  await db.exec(schemaDdl(parseApsorcV2(schema)).join(";\n"));
  return db;
};
const enumLabels = async (db: Db, type: string) => {
  const { rows } = await db.query<{ r: string[] }>(`SELECT enum_range(NULL::"${type}")::text[] AS r`);
  return rows[0].r;
};
const memberRoles = async (db: Db) => {
  const { rows } = await db.query<{ role: string }>(`SELECT "role"::text AS role FROM "member" ORDER BY "id"`);
  return rows.map((r) => r.role);
};
const noDrift = async (db: Db, schema: ApsorcType) => {
  const fresh = await built(schema);
  expect(catalogDiff(await readCatalog(fresh), await readCatalog(db))).toEqual([]);
  await fresh.close();
};
const failureOf = (run: Promise<unknown>) =>
  run.then(
    () => "",
    (error: Error) => error.message
  );
const tagsField = (type: "text" | "array") => ({ name: "tags", type, nullable: true } as Field);
const labelsField = (values: string[]) => ({ name: "labels", type: "array", values, nullable: true } as Field);

describe("adding enum values", () => {
  const oldRoles = ["owner", "admin"];
  const newRoles = ["owner", "admin", "manager", "viewer"];
  const before = memberSchema(oldRoles);
  const after = memberSchema(newRoles);

  test("[377.1] downDdl gives a down and no irreversible", () => {
    const plan = planMigration(before, after);
    const reverse = downDdl(before, after, plan);
    expect(reverse).toHaveProperty("down");
    expect(reverse).not.toHaveProperty("irreversible");
  });

  test("[377.2] up then down restores the initial enum labels", async () => {
    const { up, down } = reversible(before, after);
    const db = await built(before);
    await db.exec(`INSERT INTO "member" ("role") VALUES ('admin')`);
    await db.exec(up.join(";\n"));
    await db.exec(down.join(";\n"));
    expect(await enumLabels(db, "member_role_enum")).toEqual(["owner", "admin"]);
    await noDrift(db, before);
    expect(await memberRoles(db)).toEqual(["admin"]);
    await db.close();
  });

  test("[377.3] down fails while a row holds an added enum value", async () => {
    const { up, down } = reversible(before, after);
    const db = await built(before);
    await db.exec(up.join(";\n"));
    await db.exec(`INSERT INTO "member" ("role") VALUES ('viewer'), ('owner')`);
    const failure = await failureOf(db.exec(down.join(";\n")));
    expect(failure).toEqual(expect.stringContaining("viewer"));
    expect(failure).toEqual(expect.stringContaining("member"));
    expect(failure).toEqual(expect.stringContaining("role"));
    expect(await memberRoles(db)).toEqual(["viewer", "owner"]);
    expect(await enumLabels(db, "member_role_enum")).toEqual(expect.arrayContaining(["manager", "viewer"]));
    await db.close();
  });

  test("[377.4] values added to two enum types are reversed on both types", async () => {
    const b = memberSchema(oldRoles, [], projectEntity(["active", "archived"]));
    const a = memberSchema(newRoles, [], projectEntity(["active", "archived", "paused"]));
    const { up, down } = reversible(b, a);
    const db = await built(b);
    await db.exec(up.join(";\n"));
    await db.exec(down.join(";\n"));
    expect(await enumLabels(db, "member_role_enum")).toEqual(["owner", "admin"]);
    expect(await enumLabels(db, "project_status_enum")).toEqual(["active", "archived"]);
    await noDrift(db, b);
    await db.close();
  });

  test("[377.6] a replaced enum value keeps its reverse mapping", async () => {
    const a = memberSchema(["owner", "manager", "viewer"]);
    const first = planMigration(before, a);
    expect(first.questions.map((x) => x.id)).toEqual(["enum:Member.role:admin"]);
    first.questions[0].answer = "manager";
    const plan = planMigration(before, a, first);
    const { up, down } = reversible(before, a, plan);
    const guards = down.filter((s) => s.startsWith("DO "));
    expect(guards).toHaveLength(1);
    expect(guards[0]).toContain("'viewer'");
    expect(guards[0]).not.toContain("manager");
    const db = await built(before);
    await db.exec(`INSERT INTO "member" ("role") VALUES ('admin')`);
    await db.exec(up.join(";\n"));
    expect(await memberRoles(db)).toEqual(["manager"]);
    await db.exec(down.join(";\n"));
    expect(await memberRoles(db)).toEqual(["admin"]);
    await noDrift(db, before);
    await db.close();
  });

  test("[377.7] another unanswered reverse question keeps the down irreversible", () => {
    const b = memberSchema(oldRoles, [tagsField("text")]);
    const a = memberSchema(newRoles, [tagsField("array")]);
    const first = planMigration(b, a);
    const cast = first.questions.find((x) => x.id === "cast:Member.tags")!;
    cast.answer = "sql";
    cast.sql = 'ARRAY["tags"]';
    const plan = planMigration(b, a, first);
    expect(openQuestions(plan)).toEqual([]);
    const reverse = downDdl(b, a, plan) as { irreversible: string[] };
    expect(reverse).toHaveProperty("irreversible");
    expect(reverse.irreversible).toEqual(
      expect.arrayContaining([expect.stringMatching(/^cast:Member\.tags\b/)])
    );
    expect(reverse.irreversible.filter((x) => x.startsWith("enum:"))).toEqual([]);
  });

  test("[377.9] an added value in an enum array keeps the down irreversible", () => {
    const b = memberSchema(oldRoles, [labelsField(["low", "high"])]);
    const a = memberSchema(oldRoles, [labelsField(["low", "high", "urgent"])]);
    const plan = planMigration(b, a);
    expect(openQuestions(plan)).toEqual([]);
    const reverse = downDdl(b, a, plan) as { irreversible: string[] };
    expect(reverse).toHaveProperty("irreversible");
    expect(reverse.irreversible).toEqual([
      expect.stringMatching(/^enum:Member\.labels:urgent\b/),
    ]);
  });

  test("[377.3] down fails with the whole label when an added label holds a colon or a dot", async () => {
    const labels = ["in:progress", "v1.2"];
    const a = memberSchema([...oldRoles, ...labels]);
    const reverse = downDdl(before, a, planMigration(before, a));
    expect(reverse).not.toHaveProperty("irreversible");
    const { up, down } = reversible(before, a);
    const guards = down.filter((s) => s.startsWith("DO "));
    expect(guards).toHaveLength(1);
    for (const l of labels) expect(guards[0]).toContain(`'${l}'`);
    const check = async (l: string) => {
      const db = await built(before);
      await db.exec(up.join(";\n"));
      await db.query(`INSERT INTO "member" ("role") VALUES ($1)`, [l]);
      const failure = await failureOf(db.exec(down.join(";\n")));
      expect(failure).toEqual(expect.stringContaining(l));
      expect(await memberRoles(db)).toEqual([l]);
      await db.close();
    };
    await Promise.all(labels.map((l) => check(l)));
  });

  test("[377.10] the guard runs with a quote, a percent sign and a dollar quote in the label", async () => {
    const label = "it's 100% $$x$$";
    const a = memberSchema([...oldRoles, label]);
    const { up, down } = reversible(before, a);
    const db = await built(before);
    await db.exec(up.join(";\n"));
    await db.query(`INSERT INTO "member" ("role") VALUES ($1)`, [label]);
    const failure = await failureOf(db.exec(down.join(";\n")));
    expect(failure).toEqual(expect.stringContaining(label));
    expect(await memberRoles(db)).toEqual([label]);
    await db.close();
  });
});
