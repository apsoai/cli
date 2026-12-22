import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import SchemaLint, { lintApsorc } from "../../../src/commands/schema/lint";
import { ApsorcType } from "../../../src/lib/apsorc-parser";
import { expect, jest, describe, test, beforeEach, afterEach } from "@jest/globals";
import { fieldShorthandChecks } from "../../../src/lib/field-shorthands";
import { constraintName } from "../../../src/lib/ddl";
import { ticketApsorc, ticketProject } from "../../helpers/ticket-apsorc";

const apsorc = {
  version: 2,
  rootFolder: "src",
  entities: [
    { name: "Contact", created_at: true, updated_at: true, fields: [{ name: "notes", type: "text" }] },
    { name: "Note", created_at: true, updated_at: true, fields: [{ name: "body", type: "text" }] },
  ],
  relationships: [{ from: "Note", to: "Contact", type: "ManyToOne", index: true }],
} as unknown as ApsorcType;

describe("apso schema lint", () => {
  let dir: string;
  let configPath: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-lint-"));
    configPath = path.join(dir, ".apsorc");
    fs.writeFileSync(configPath, JSON.stringify(apsorc));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test("reports the collision without touching the file", () => {
    const { result, fixed } = lintApsorc(configPath, apsorc, false);
    expect(result.errorCount).toBe(1);
    expect(result.issues[0]).toMatchObject({ rule: "FIELD_RELATIONSHIP_COLLISION", entity: "Contact", field: "notes", fixable: true });
    expect(fixed).toEqual([]);
    expect(fs.readFileSync(configPath, "utf8")).toBe(JSON.stringify(apsorc));
  });

  test("--fix renames the field, saves .apsorc and keeps a backup", () => {
    const { result, fixed, backupPath } = lintApsorc(configPath, apsorc, true);
    expect(result.errorCount).toBe(0);
    expect(fixed.map((i) => i.rule)).toEqual(["FIELD_RELATIONSHIP_COLLISION"]);
    // eslint-disable-next-line unicorn/prefer-json-parse-buffer -- JSON.parse's TS type requires a string
    const saved = JSON.parse(fs.readFileSync(configPath, "utf8"));
    expect(saved.entities[0].fields[0].name).toBe("notes_text");
    expect(saved.relationships).toEqual(apsorc.relationships);
    expect(fs.readFileSync(backupPath!, "utf8")).toBe(JSON.stringify(apsorc));
  });
});

describe("apso schema lint on entities that share a table", () => {
  const cwd = process.cwd();
  let dir: string;
  afterEach(() => {
    process.chdir(cwd);
    fs.rmSync(dir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  test("[295.8] apso schema lint exits 1 on Member and member and leaves .apsorc unchanged", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-lint-"));
    const configPath = path.join(dir, ".apsorc");
    fs.writeFileSync(configPath, JSON.stringify({
      version: 2,
      rootFolder: "src",
      apiType: "Rest",
      entities: [
        { name: "Member", created_at: true, updated_at: true, fields: [{ name: "title", type: "text" }] },
        { name: "member", created_at: true, updated_at: true, fields: [{ name: "title", type: "text" }] },
      ],
      relationships: [],
    }));
    const before = fs.readFileSync(configPath);
    process.chdir(dir);
    const logged: string[] = [];
    jest.spyOn(SchemaLint.prototype, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
    const error = await SchemaLint.run([]).then(
      () => null,
      (error_: unknown) => error_
    );
    expect(error).toMatchObject({ oclif: { exit: 1 } });
    expect(logged.join("\n")).toContain("ENTITY_TABLE_COLLISION");
    expect(fs.readFileSync(configPath).equals(before)).toBe(true);
  });
});

// apsoai/cli#328: the Background of features/328.feature.
const booking = (expression: string, name = "booking_dates") => ({
  version: 2,
  rootFolder: "src",
  apiType: "Rest",
  entities: [
    { name: "Room", created_at: true, updated_at: true, fields: [{ name: "name", type: "text" }] },
    {
      name: "Booking",
      created_at: true,
      updated_at: true,
      fields: [
        { name: "start_date", type: "date" },
        { name: "end_date", type: "date" },
      ],
      checks: [{ name, expression }],
    },
  ],
  relationships: [{ from: "Booking", to: "Room", type: "ManyToOne" }],
});

describe("apso schema lint on check expressions", () => {
  const cwd = process.cwd();
  let dir: string;
  let configPath: string;
  const inProject = (schema: object) => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-lint-"));
    configPath = path.join(dir, ".apsorc");
    fs.writeFileSync(configPath, JSON.stringify(schema));
    return schema as unknown as ApsorcType;
  };
  afterEach(() => {
    process.chdir(cwd);
    fs.rmSync(dir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  test("[328.1] passes when every column in a check expression exists on the entity", () => {
    const schema = inProject(booking("end_date IS NULL OR end_date >= start_date"));
    const { result } = lintApsorc(configPath, schema, false);
    expect(result.errorCount).toBe(0);
    expect(result.issues.filter((i) => i.rule === "CHECK_UNKNOWN_COLUMN")).toEqual([]);
  });

  test("[328.2] apso schema lint exits 1 when a check expression names a column the entity does not have", async () => {
    inProject(booking("finish_date >= start_date"));
    const before = fs.readFileSync(configPath);
    process.chdir(dir);
    const logged: string[] = [];
    jest.spyOn(SchemaLint.prototype, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
    const error = await SchemaLint.run([]).then(
      () => null,
      (error_: unknown) => error_
    );
    expect(error).toMatchObject({ oclif: { exit: 1 } });
    const output = logged.join("\n");
    expect(output).toContain("CHECK_UNKNOWN_COLUMN");
    expect(output).toContain("finish_date");
    expect(fs.readFileSync(configPath).equals(before)).toBe(true);
  });

  test("[328.6] accepts a quoted relationship key column in a check expression", () => {
    const schema = inProject(booking('"roomId" IS NOT NULL AND end_date >= start_date', "booking_room"));
    const { result } = lintApsorc(configPath, schema, false);
    expect(result.issues.filter((i) => i.rule === "CHECK_UNKNOWN_COLUMN")).toEqual([]);
  });

  test("[328.8] reports an unquoted mixed-case relationship key column and tells the user to quote it", () => {
    const schema = inProject(booking("roomId IS NOT NULL", "booking_room"));
    const { result } = lintApsorc(configPath, schema, false);
    expect(result.errorCount).toBe(1);
    const issue = result.issues.find((i) => i.severity === "error");
    expect(issue).toMatchObject({ rule: "CHECK_UNKNOWN_COLUMN", entity: "Booking", field: "roomId" });
    expect(issue?.message).toContain('Write it as "roomId" in double quotes.');
  });
});
// apsoai/cli#296
describe("apso schema lint on field shorthands", () => {
  const cwd = process.cwd();
  let dir: string;
  afterEach(() => {
    process.chdir(cwd);
    fs.rmSync(dir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });
  const lint = async (fields: unknown[], entity: Record<string, unknown> = {}, args: string[] = []) => {
    dir = ticketProject(ticketApsorc(fields, entity));
    const configPath = path.join(dir, ".apsorc");
    const before = fs.readFileSync(configPath);
    process.chdir(dir);
    const logged: string[] = [];
    jest.spyOn(SchemaLint.prototype, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
    const error = await SchemaLint.run(args).then(
      () => null,
      (error_: unknown) => error_
    );
    const backups = fs.readdirSync(dir).filter((f) => f !== ".apsorc");
    return { error, output: logged.join("\n"), unchanged: fs.readFileSync(configPath).equals(before), backups };
  };

  test("[296.8] min on a text field exits 1 with FIELD_SHORTHAND_TYPE and leaves .apsorc unchanged", async () => {
    const { error, output, unchanged } = await lint([{ name: "title", type: "text", min: 1 }]);
    expect(error).toMatchObject({ oclif: { exit: 1 } });
    expect(output).toContain("FIELD_SHORTHAND_TYPE");
    expect(output).toContain("Ticket.title");
    expect(unchanged).toBe(true);
  });

  test("[296.9] an empty values list exits 1 with FIELD_SHORTHAND_EMPTY_VALUES", async () => {
    const { error, output } = await lint([{ name: "status", type: "varchar", values: [] }]);
    expect(error).toMatchObject({ oclif: { exit: 1 } });
    expect(output).toContain("FIELD_SHORTHAND_EMPTY_VALUES");
    expect(output).toContain("Ticket.status");
  });

  test.each([
    [{ name: "quantity", type: "integer", min: 10, max: 5 }],
    [{ name: "title", type: "varchar", minLength: 80, maxLength: 3 }],
  ])("[296.10] a lower bound above the upper bound exits 1 with FIELD_SHORTHAND_RANGE: %j", async (field) => {
    const { error, output } = await lint([field]);
    expect(error).toMatchObject({ oclif: { exit: 1 } });
    expect(output).toContain("FIELD_SHORTHAND_RANGE");
    expect(output).toContain(`Ticket.${field.name}`);
  });

  test.each([
    [{ name: "quantity", type: "integer", min: "0; DROP TABLE ticket" }],
    [{ name: "quantity", type: "integer", max: null }],
    [{ name: "status", type: "varchar", values: [1, 2] }],
    [{ name: "title", type: "varchar", maxLength: 2.5 }],
  ])("[296.15] a shorthand value of the wrong JSON type exits 1 with FIELD_SHORTHAND_TYPE: %j", async (field) => {
    const { error, output } = await lint([field]);
    expect(error).toMatchObject({ oclif: { exit: 1 } });
    expect(output).toContain("FIELD_SHORTHAND_TYPE");
    expect(fieldShorthandChecks(ticketApsorc([field]).entities[0] as never)).toEqual([]);
  });

  test.each([
    [
      [
        { name: "status", type: "varchar", values: ["open"], checkName: "ticket_ck" },
        { name: "title", type: "varchar", maxLength: 9, checkName: "ticket_ck" },
      ],
      {},
    ],
    [[{ name: "status", type: "varchar", values: ["open"], checkName: "ticket_ck" }], { checks: [{ name: "ticket_ck", expression: "true" }] }],
    [[{ name: "status", type: "varchar", values: ["open"], checkName: "c".repeat(64) }], {}],
    [[{ name: "status", type: "varchar", checkName: "ticket_ck" }], {}],
  ])("[296.16] a checkName Postgres cannot keep exits 1 with FIELD_SHORTHAND_NAME: %j %j", async (fields, entity) => {
    const { error, output } = await lint(fields, entity);
    expect(error).toMatchObject({ oclif: { exit: 1 } });
    expect(output).toContain("FIELD_SHORTHAND_NAME");
  });

  test.each([
    [{ name: "quantity", type: "integer", min: 0.5 }, "FIELD_SHORTHAND_TYPE"],
    [{ name: "status", type: "varchar", values: ["long", "a"], maxLength: 1 }, "FIELD_SHORTHAND_RANGE"],
    [{ name: "status", type: "varchar", values: ["a", "bb"], minLength: 2 }, "FIELD_SHORTHAND_RANGE"],
  ])("[296.19] settings no value can meet exit 1: %j gives %s", async (field, code) => {
    const { error, output } = await lint([field]);
    expect(error).toMatchObject({ oclif: { exit: 1 } });
    expect(output).toContain(code);
    expect(output).toContain(`Ticket.${field.name}`);
  });

  test("[296.21] lint --fix keeps the file when it would remove an id field that has a shorthand", async () => {
    const { error, output, unchanged, backups } = await lint([{ name: "id", type: "integer", min: 0 }, { name: "title", type: "text" }], {}, ["--fix"]);
    expect(error).toMatchObject({ oclif: { exit: 1 } });
    expect(output).toContain("FIELD_SHORTHAND_TYPE");
    expect(output).toContain("Ticket.id");
    expect(unchanged).toBe(true);
    expect(backups).toEqual([]);
  });

  test("a checkName equal to the table's derived primary key name exits 1 with FIELD_SHORTHAND_NAME", async () => {
    const pk = constraintName.primaryKey("ticket", ["id"]);
    const { error, output } = await lint([{ name: "status", type: "varchar", values: ["open"], checkName: pk }]);
    expect(error).toMatchObject({ oclif: { exit: 1 } });
    expect(output).toContain("FIELD_SHORTHAND_NAME");
  });

  test("a values entry counts its length in code points", async () => {
    const { error } = await lint([{ name: "mark", type: "varchar", values: ["ü", "😀"], maxLength: 1 }]);
    expect(error).toBeNull();
  });
});
