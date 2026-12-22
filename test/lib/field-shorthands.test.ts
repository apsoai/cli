import { describe, expect, test } from "@jest/globals";
import {
  fieldShorthandChecks,
  fieldShorthandIssues,
  lintApsorcSchema,
  shorthandKind,
} from "../../src/lib/field-shorthands";
import { constraintName } from "../../src/lib/ddl";
import { Entity } from "../../src/lib/types";
import { ticketApsorc } from "../helpers/ticket-apsorc";

const ticket = (fields: unknown[], extra: Record<string, unknown> = {}) =>
  ({ name: "Ticket", fields, ...extra } as unknown as Entity);
const rules = (fields: unknown[], extra: Record<string, unknown> = {}) =>
  fieldShorthandIssues(ticketApsorc(fields, extra) as never).map((i) => `${i.rule} ${i.entity}.${i.field}`);

describe("field shorthands (apsoai/cli#296)", () => {
  test("shorthandKind sorts field types into text, numeric and enum", () => {
    expect(["text", "varchar", "string", "character varying"].map((t) => shorthandKind(t))).toEqual(["text", "text", "text", "text"]);
    expect(["integer", "float", "decimal", "numeric"].map((t) => shorthandKind(t))).toEqual(["numeric", "numeric", "numeric", "numeric"]);
    expect(shorthandKind("enum")).toBe("enum");
    expect(shorthandKind("boolean")).toBeUndefined();
  });

  test("[296.1] values makes an IN check under its checkName", () => {
    expect(fieldShorthandChecks(ticket([{ name: "status", type: "varchar", values: ["open", "closed"], checkName: "ticket_status_ck" }]))).toEqual([
      { name: "ticket_status_ck", expression: `"status" IN ('open', 'closed')` },
    ]);
  });

  test("[296.2] min and max make one range check, and a bound of 0 is kept", () => {
    expect(fieldShorthandChecks(ticket([{ name: "quantity", type: "integer", min: 0, max: 100 }]))).toEqual([
      { expression: `"quantity" >= 0 AND "quantity" <= 100` },
    ]);
  });

  test.each([
    [{ minLength: 3, maxLength: 80 }, `char_length("title") >= 3 AND char_length("title") <= 80`],
    [{ minLength: 3 }, `char_length("title") >= 3`],
    [{ maxLength: 80 }, `char_length("title") <= 80`],
  ])("[296.3] %j makes one length check", (settings, expression) => {
    expect(fieldShorthandChecks(ticket([{ name: "title", type: "varchar", ...settings }]))).toEqual([{ expression }]);
  });

  test("[296.5] a check with no checkName gets the name TypeORM derives", () => {
    const [check] = fieldShorthandChecks(ticket([{ name: "quantity", type: "integer", min: 0 }]));
    expect(check).toEqual({ expression: `"quantity" >= 0` });
    expect(constraintName.check("ticket", check.expression)).toMatch(/^CHK_[\da-f]{26}$/);
  });

  test("[296.7] a single quote in a values entry is doubled", () => {
    expect(fieldShorthandChecks(ticket([{ name: "resolution", type: "varchar", values: ["won't fix", "done"] }]))[0].expression).toBe(
      `"resolution" IN ('won''t fix', 'done')`
    );
  });

  test("[296.17] values on an enum field makes no check and no issue", () => {
    const fields = [{ name: "priority", type: "enum", values: ["low", "high"] }];
    expect(fieldShorthandChecks(ticket(fields))).toEqual([]);
    expect(rules(fields)).toEqual([]);
  });

  test("[296.18] values and a length bound on one field join into one check", () => {
    expect(fieldShorthandChecks(ticket([{ name: "code", type: "varchar", values: ["a", "bb"], maxLength: 2 }]))).toEqual([
      { expression: `"code" IN ('a', 'bb') AND char_length("code") <= 2` },
    ]);
  });

  test("[296.8] min on a text field is FIELD_SHORTHAND_TYPE", () => {
    expect(rules([{ name: "title", type: "text", min: 1 }])).toEqual(["FIELD_SHORTHAND_TYPE Ticket.title"]);
  });

  test("[296.9] an empty values list is FIELD_SHORTHAND_EMPTY_VALUES", () => {
    expect(rules([{ name: "status", type: "varchar", values: [] }])).toEqual(["FIELD_SHORTHAND_EMPTY_VALUES Ticket.status"]);
  });

  test.each([
    [{ name: "quantity", type: "integer", min: 10, max: 5 }],
    [{ name: "title", type: "varchar", minLength: 80, maxLength: 3 }],
  ])("[296.10] a lower bound above the upper bound is FIELD_SHORTHAND_RANGE: %j", (field) => {
    expect(rules([field])).toEqual([`FIELD_SHORTHAND_RANGE Ticket.${field.name}`]);
  });

  test("[296.12] values on an integer field is FIELD_SHORTHAND_TYPE", () => {
    expect(rules([{ name: "quantity", type: "integer", values: ["1", "2"] }])).toEqual(["FIELD_SHORTHAND_TYPE Ticket.quantity"]);
  });

  test.each([
    [{ name: "quantity", type: "integer", min: "0; DROP TABLE ticket" }],
    [{ name: "quantity", type: "integer", max: null }],
    [{ name: "status", type: "varchar", values: [1, 2] }],
    [{ name: "title", type: "varchar", maxLength: 2.5 }],
    [{ name: "quantity", type: "integer", min: Number.POSITIVE_INFINITY }],
    [{ name: "status", type: "varchar", values: ["open", ""] }],
    [{ name: "title", type: "varchar", minLength: -1 }],
  ])("[296.15] a shorthand value of the wrong JSON type makes no check: %j", (field) => {
    expect(rules([field])).toEqual([`FIELD_SHORTHAND_TYPE Ticket.${field.name}`]);
    expect(fieldShorthandChecks(ticket([field]))).toEqual([]);
  });

  test.each([
    [
      "two fields that share a checkName",
      [
        { name: "status", type: "varchar", values: ["open"], checkName: "ticket_ck" },
        { name: "title", type: "varchar", maxLength: 9, checkName: "ticket_ck" },
      ],
      {},
    ],
    [
      "a checkName that a checks entry uses",
      [{ name: "status", type: "varchar", values: ["open"], checkName: "ticket_ck" }],
      { checks: [{ name: "ticket_ck", expression: "true" }] },
    ],
    ["a checkName of 64 characters", [{ name: "status", type: "varchar", values: ["open"], checkName: "c".repeat(64) }], {}],
    ["a checkName with no shorthand", [{ name: "status", type: "varchar", checkName: "ticket_ck" }], {}],
    ["a checkName with outer whitespace", [{ name: "status", type: "varchar", values: ["open"], checkName: " ticket_ck" }], {}],
  ])("[296.16] %s is FIELD_SHORTHAND_NAME", (_case, fields, extra) => {
    expect(rules(fields, extra)).toContain(`FIELD_SHORTHAND_NAME Ticket.${(fields[fields.length - 1] as { name: string }).name}`);
  });

  test("lintApsorcSchema adds the shorthand issues to the schema-tools issues and recounts", () => {
    const result = lintApsorcSchema(ticketApsorc([{ name: "title", type: "text", min: 1 }]) as never);
    expect(result.issues.map((i) => i.rule)).toContain("FIELD_SHORTHAND_TYPE");
    expect(result.errorCount).toBe(result.issues.filter((i) => i.severity === "error").length);
    expect(result.warningCount).toBe(result.issues.length - result.errorCount);
    expect(result.issues.find((i) => i.rule === "FIELD_SHORTHAND_TYPE")).toMatchObject({ entity: "Ticket", field: "title", fixable: false });
  });

  test("[387.2] varchar values fit the database column width in code points", () => {
    expect(rules([{ name: "code", type: "varchar", length: 2, values: ["ok", "a😀b"] }]))
      .toEqual(["FIELD_SHORTHAND_RANGE Ticket.code"]);
    expect(rules([{ name: "code", type: "character varying", length: 2, values: ["a😀"] }])).toEqual([]);
    expect(rules([{ name: "code", type: "varchar", values: ["a".repeat(256)] }]))
      .toEqual(["FIELD_SHORTHAND_RANGE Ticket.code"]);
    expect(rules([{ name: "code", type: "text", length: 2, values: ["long"] }])).toEqual([]);
  });

  test("an empty values list on a field that is not text stays ignored, as older generators wrote it", () => {
    const fields = [
      { name: "done", type: "boolean", values: [] },
      { name: "count", type: "integer", values: [] },
    ];
    expect(rules(fields)).toEqual([]);
    expect(fieldShorthandChecks(ticket(fields))).toEqual([]);
    expect(rules([{ name: "done", type: "boolean", values: ["yes"] }])).toEqual(["FIELD_SHORTHAND_TYPE Ticket.done"]);
  });

  test("a valid schema has no shorthand issues", () => {
    expect(
      rules([
        { name: "status", type: "varchar", values: ["open", "closed"], checkName: "ticket_status_ck" },
        { name: "quantity", type: "integer", min: 0, max: 100 },
        { name: "score", type: "decimal", min: -1.5 },
        { name: "title", type: "string", minLength: 0, maxLength: 80 },
      ])
    ).toEqual([]);
  });
});
