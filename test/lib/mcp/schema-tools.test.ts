import { describe, expect, test } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { applySchemaToolToFile, registerSchemaTools } from "../../../src/lib/mcp-schema-tools";
import { ticketApsorc } from "../../helpers/ticket-apsorc";

const apsorc = {
  version: 2,
  rootFolder: "src",
  entities: [
    { name: "Contact", created_at: true, updated_at: true, fields: [{ name: "notes", type: "text", nullable: true }] },
    { name: "Note", created_at: true, updated_at: true, fields: [{ name: "body", type: "text" }] },
  ],
  relationships: [],
};

function tempApsorc(content: unknown = apsorc): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-mcp-"));
  const file = path.join(dir, ".apsorc");
  fs.writeFileSync(file, JSON.stringify(content, null, 2));
  return file;
}

// eslint-disable-next-line unicorn/prefer-json-parse-buffer -- JSON.parse's TS type requires a string
const read = (file: string) => JSON.parse(fs.readFileSync(file, "utf-8"));

describe("MCP schema tools", () => {
  test("registers every schema-tools operation with a zod input shape and read-only hint", () => {
    const calls: unknown[][] = [];
    registerSchemaTools({ tool: (...args: unknown[]) => calls.push(args) });
    const names = calls.map((c) => c[0]);
    expect(names).toEqual(expect.arrayContaining(["get_schema", "add_field", "rename_field", "remove_relationship", "lint_schema"]));
    expect(names).toHaveLength(13);
    const addField = calls.find((c) => c[0] === "add_field")!;
    const shape = addField[2] as Record<string, { safeParse: (v: unknown) => { success: boolean } }>;
    expect(shape.entity.safeParse("Contact").success).toBe(true);
    expect(shape.field.safeParse({ name: "phone" }).success).toBe(false); // type is required
    expect(addField[3]).toEqual({ readOnlyHint: false });
    expect(calls.find((c) => c[0] === "describe_entity")![3]).toEqual({ readOnlyHint: true });
  });

  test("a write applies the op, saves .apsorc and returns the lint result", () => {
    const file = tempApsorc();
    const result = applySchemaToolToFile(file, "add_field", { entity: "Contact", field: { name: "phone", type: "text", nullable: true } });
    expect(result).toMatchObject({ ok: true, saved: true, lint: { errorCount: 0 } });
    expect(read(file).entities[0].fields.map((f: { name: string }) => f.name)).toEqual(["notes", "phone"]);
    expect(read(file).version).toBe(2);
  });

  test("a write that would add a lint error is rejected and the file is untouched", () => {
    const file = tempApsorc();
    const before = fs.readFileSync(file, "utf-8");
    const result = applySchemaToolToFile(file, "add_relationship", { from: "Note", to: "Contact", type: "ManyToOne" });
    expect(result.ok).toBe(false);
    expect(result.saved).toBe(false);
    expect(result.message).toContain("FIELD_RELATIONSHIP_COLLISION");
    expect(fs.readFileSync(file, "utf-8")).toBe(before);
  });

  test("reads return data without writing; v1 files are refused", () => {
    const file = tempApsorc();
    const result = applySchemaToolToFile(file, "describe_entity", { entity: "Note" });
    expect(result).toMatchObject({ ok: true, saved: false });
    expect((result.data as { entity: { name: string } }).entity.name).toBe("Note");
    expect(() => applySchemaToolToFile(tempApsorc({ ...apsorc, version: 1 }), "get_schema", {})).toThrow("version 2");
  });

  test("[295.9] lint_schema reports ENTITY_TABLE_COLLISION on Member and member", () => {
    const file = tempApsorc({
      version: 2,
      rootFolder: "src",
      entities: [
        { name: "Member", created_at: true, updated_at: true, fields: [{ name: "title", type: "text" }] },
        { name: "member", created_at: true, updated_at: true, fields: [{ name: "title", type: "text" }] },
      ],
      relationships: [],
    });
    const before = fs.readFileSync(file, "utf-8");
    const result = applySchemaToolToFile(file, "lint_schema", {});
    expect(result.lint.errorCount).toBe(1);
    expect(result.lint.report).toContain("ENTITY_TABLE_COLLISION");
    expect(result.saved).toBe(false);
    expect(fs.readFileSync(file, "utf-8")).toBe(before);
  });

  test("[296.12] lint_schema reports FIELD_SHORTHAND_TYPE for values on an integer field", () => {
    const file = tempApsorc(ticketApsorc([{ name: "quantity", type: "integer", values: ["1", "2"] }]));
    const before = fs.readFileSync(file, "utf-8");
    const result = applySchemaToolToFile(file, "lint_schema", {});
    expect(result.lint.report).toContain("FIELD_SHORTHAND_TYPE");
    expect(result.lint.errorCount).toBeGreaterThan(0);
    // The message and data agree with the lint report.
    expect(result.message).toContain("FIELD_SHORTHAND_TYPE");
    expect(result.message).not.toContain("No schema issues found");
    expect((result.data as { errorCount: number }).errorCount).toBe(result.lint.errorCount);
    expect(result.saved).toBe(false);
    expect(fs.readFileSync(file, "utf-8")).toBe(before);
  });

  test("[296.22] update_field keeps the values of a text field when it changes another setting", () => {
    const file = tempApsorc(ticketApsorc([{ name: "status", type: "varchar", values: ["open", "closed"] }]));
    const result = applySchemaToolToFile(file, "update_field", { entity: "Ticket", field: "status", changes: { nullable: true } });
    expect(result.saved).toBe(true);
    const saved = JSON.parse(String(fs.readFileSync(file)));
    const status = saved.entities[0].fields.find((f: { name: string }) => f.name === "status");
    expect(status.nullable).toBe(true);
    expect(status.values).toEqual(["open", "closed"]);
  });

  test("a change that swaps one field shorthand error for another is refused, though the count stays the same", () => {
    const file = tempApsorc(ticketApsorc([{ name: "title", type: "text", min: 1 }]));
    const before = fs.readFileSync(file, "utf-8");
    // The error on Ticket.title goes, and the same error on Ticket.heading comes.
    const result = applySchemaToolToFile(file, "rename_field", { entity: "Ticket", field: "title", newName: "heading" });
    expect(result.saved).toBe(false);
    expect(result.ok).toBe(false);
    expect(fs.readFileSync(file, "utf-8")).toBe(before);
  });

  test("a write that adds a field shorthand error is refused and the file is untouched", () => {
    const file = tempApsorc(ticketApsorc([{ name: "quantity", type: "integer", min: 0 }]));
    const before = fs.readFileSync(file, "utf-8");
    // min stays on the field, which is now text.
    const result = applySchemaToolToFile(file, "update_field", { entity: "Ticket", field: "quantity", changes: { type: "text" } });
    expect(result.ok).toBe(false);
    expect(result.saved).toBe(false);
    expect(result.message).toContain("FIELD_SHORTHAND_TYPE");
    expect(fs.readFileSync(file, "utf-8")).toBe(before);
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

describe("MCP schema tools on check expressions", () => {
  test("[328.5] refuses an operation that leaves a check expression with a missing column", () => {
    const file = tempApsorc(booking("end_date >= start_date"));
    const before = fs.readFileSync(file, "utf-8");
    const result = applySchemaToolToFile(file, "rename_field", { entity: "Booking", field: "end_date", newName: "finish_date" });
    expect(result.ok).toBe(false);
    expect(result.saved).toBe(false);
    expect(result.message).toContain("CHECK_UNKNOWN_COLUMN");
    expect(fs.readFileSync(file, "utf-8")).toBe(before);

    const broken = tempApsorc(booking("finish_date >= start_date"));
    const lint = applySchemaToolToFile(broken, "lint_schema", {});
    expect(lint.lint.errorCount).toBe(1);
    expect(lint.lint.report).toContain("CHECK_UNKNOWN_COLUMN");
  });
});
