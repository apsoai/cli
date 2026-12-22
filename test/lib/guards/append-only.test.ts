import { describe, expect, test } from "@jest/globals";
import {
  appendOnlyErrors,
  checkAppendOnly,
  getPermissionConfig,
  isAppendOnly,
  mcpOperations,
} from "../../../src/lib/guards";
import { Entity } from "../../../src/lib/types";
import { parseApsorcV2, ApsorcType } from "../../../src/lib/apsorc-parser";

// apsoai/cli#291: an appendOnly entity serves list, get and create only.
const auditEvent = (extra: Record<string, unknown> = {}): Entity =>
  ({
    name: "AuditEvent",
    created_at: true,
    fields: [{ name: "action", type: "text" }],
    ...extra,
  } as unknown as Entity);

const workspace: Entity = {
  name: "Workspace",
  created_at: true,
  updated_at: true,
  fields: [{ name: "name", type: "text" }],
};

const parse = (entities: Entity[], relationships: unknown[]) =>
  parseApsorcV2({ version: 2, entities, relationships } as unknown as ApsorcType);

describe("isAppendOnly", () => {
  test("is true for the boolean true and false for false or no key", () => {
    expect(isAppendOnly(auditEvent({ appendOnly: true }))).toBe(true);
    expect(isAppendOnly(auditEvent({ appendOnly: false }))).toBe(false);
    expect(isAppendOnly(auditEvent())).toBe(false);
  });

  test.each([["true"], [1]])("[291.5] refuses %p, which is not a boolean", (value) => {
    expect(() => isAppendOnly(auditEvent({ appendOnly: value }))).toThrow(
      "AuditEvent.appendOnly must be true or false"
    );
  });
});

describe("mcpOperations on an appendOnly entity", () => {
  test("[291.4] mcp: true gives read and create only", () => {
    expect(mcpOperations(auditEvent({ appendOnly: true, mcp: true }))).toEqual(["read", "create"]);
  });

  test("an entity without appendOnly still gets every operation", () => {
    expect(mcpOperations(auditEvent({ mcp: true }))).toEqual(["read", "create", "update", "delete"]);
  });

  test.each([[["read", "update"]], [["delete"]]])(
    "[291.9] a list that names update or delete fails: %p",
    (mcp) => {
      expect(() => mcpOperations(auditEvent({ appendOnly: true, mcp }))).toThrow(
        "AuditEvent.mcp: AuditEvent is appendOnly, so it has no update or delete tool. Remove update and delete from mcp."
      );
    }
  );

  test("a list of read and create is kept", () => {
    expect(mcpOperations(auditEvent({ appendOnly: true, mcp: ["read", "create"] }))).toEqual([
      "read",
      "create",
    ]);
  });
});

describe("getPermissionConfig on an appendOnly entity", () => {
  test.each([["update"], ["delete"]])("[291.8] permissions.%s fails", (op) => {
    const entity = auditEvent({ appendOnly: true, permissions: { [op]: ["admin"] } });
    const message = `AuditEvent.permissions.${op}: AuditEvent is appendOnly, so it has no ${op} route. Remove permissions.${op}.`;
    expect(() => getPermissionConfig([entity])).toThrow(message);
    expect(appendOnlyErrors([entity], {})).toEqual([message]);
  });

  test("read and create rules are kept", () => {
    const entity = auditEvent({ appendOnly: true, permissions: { read: ["member"], create: ["admin"] } });
    expect(getPermissionConfig([entity])?.routes.auditevents).toEqual({
      read: { permission: "auditEvent:read", roles: ["member"] },
      create: { permission: "auditEvent:create", roles: ["admin"] },
    });
  });
});

const message = (sql: string) =>
  `AuditEvent.appendOnly: the foreign key to Workspace uses ON DELETE ${sql}, which changes or removes AuditEvent rows. Use RESTRICT or NO ACTION.`;

describe("checkAppendOnly", () => {
  test.each([
    ["CASCADE", { cascadeDelete: true }],
    ["SET NULL", { onDelete: "SET NULL", nullable: true }],
    ["SET DEFAULT", { onDelete: "SET DEFAULT" }],
  ])("[291.14] a ManyToOne with ON DELETE %s fails", (sql, rule) => {
    const { entities, relationshipMap } = parse(
      [workspace, auditEvent({ appendOnly: true })],
      [{ from: "AuditEvent", to: "Workspace", type: "ManyToOne", index: true, ...rule }]
    );
    expect(() => checkAppendOnly(entities, relationshipMap)).toThrow(message(sql));
    expect(appendOnlyErrors(entities, relationshipMap)).toEqual([message(sql)]);
  });

  test("[291.14] the same key declared as the parent's OneToMany fails", () => {
    const { entities, relationshipMap } = parse(
      [workspace, auditEvent({ appendOnly: true })],
      [{ from: "Workspace", to: "AuditEvent", type: "OneToMany", cascadeDelete: true }]
    );
    expect(() => checkAppendOnly(entities, relationshipMap)).toThrow(message("CASCADE"));
  });

  test.each(["CASCADE", "SET NULL", "SET DEFAULT"])(
    "[344.1] an append-only foreign key refuses ON UPDATE %s",
    (onUpdate) => {
      const { entities, relationshipMap } = parse(
        [workspace, auditEvent({ appendOnly: true })],
        [{ from: "AuditEvent", to: "Workspace", type: "ManyToOne", nullable: true, onUpdate }]
      );
      const error = message(onUpdate).replace("ON DELETE", "ON UPDATE");
      expect(appendOnlyErrors(entities, relationshipMap)).toEqual([error]);
      const explicit = auditEvent({ appendOnly: true, foreignKeys: [{ to: "Workspace", onUpdate }] });
      expect(appendOnlyErrors([explicit], {})).toEqual([error]);
    }
  );

  test.each([[{}], [{ onDelete: "RESTRICT", onUpdate: "NO ACTION" }], [{ onUpdate: "RESTRICT" }]])(
    "a ManyToOne with %p passes",
    (rule) => {
      const { entities, relationshipMap } = parse(
        [workspace, auditEvent({ appendOnly: true })],
        [{ from: "AuditEvent", to: "Workspace", type: "ManyToOne", index: true, ...rule }]
      );
      expect(() => checkAppendOnly(entities, relationshipMap)).not.toThrow();
      expect(appendOnlyErrors(entities, relationshipMap)).toEqual([]);
    }
  );

  test("a cascading key on an entity without appendOnly passes", () => {
    const { entities, relationshipMap } = parse(
      [workspace, auditEvent()],
      [{ from: "AuditEvent", to: "Workspace", type: "ManyToOne", cascadeDelete: true }]
    );
    expect(() => checkAppendOnly(entities, relationshipMap)).not.toThrow();
  });
});
