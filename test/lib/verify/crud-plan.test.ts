import { expect, describe, test } from "@jest/globals";
import { keyFieldsOf, oneRowParams, planCrud, planNestedInserts, sampleValue } from "../../../src/lib/verify/crud-plan";
import { entityRoute, readDotEnv } from "../../../src/lib/verify";
import { getRelationshipForTemplate, parseRelationships } from "../../../src/lib/utils/relationships";
import { Entity } from "../../../src/lib/types";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

describe("sampleValue", () => {
  test("fills each supported type", () => {
    expect(sampleValue({ name: "a", type: "text" })).toBe("smoke");
    expect(sampleValue({ name: "a", type: "text", length: 3 })).toBe("smo");
    expect(sampleValue({ name: "a", type: "text", is_email: true })).toBe("smoke@example.com");
    expect(sampleValue({ name: "a", type: "integer" })).toBe(1);
    expect(sampleValue({ name: "a", type: "decimal" })).toBe(1.5);
    expect(sampleValue({ name: "a", type: "boolean" })).toBe(true);
    expect(sampleValue({ name: "a", type: "timestamptz" })).toBe("2024-01-01T00:00:00.000Z");
    expect(sampleValue({ name: "a", type: "enum", values: ["gold", "silver"] })).toBe("gold");
    expect(sampleValue({ name: "a", type: "json" })).toEqual({});
    expect(sampleValue({ name: "a", type: "uuid" as never })).toMatch(/^[\da-f-]{36}$/);
  });

  // apsoai/cli#296: the smoke row passes the field shorthands' check constraints.
  test.each([
    [{ name: "status", type: "varchar", values: ["open", "closed"] }, "open"],
    [{ name: "quantity", type: "integer", min: 5, max: 10 }, 5],
    [{ name: "quantity", type: "integer", min: -10, max: -2 }, -2],
    [{ name: "ratio", type: "float", min: 2, max: 3 }, 2],
    [{ name: "code", type: "varchar", minLength: 8 }, "smokexxx"],
    [{ name: "code", type: "varchar", maxLength: 2 }, "sm"],
  ])("[296.20] a required field %j gets the sample %j", (field, value) => {
    expect(sampleValue(field as never)).toBe(value);
  });

  test("[387.3] an email sample uses the allowed values and obeys its length constraints", () => {
    expect(sampleValue({
      name: "email", type: "text", is_email: true, values: ["allowed@example.com"],
    })).toBe("allowed@example.com");
    const field = { name: "email", type: "text" as const, is_email: true };
    const short = sampleValue({ ...field, maxLength: 5 });
    expect(short).toMatch(/^.{1,3}@.{1,3}$/);
    expect(short).toHaveLength(5);
    const long = sampleValue({ ...field, minLength: 140 });
    expect(long).toHaveLength(140);
    expect(long).toMatch(/^[a-z]{1,64}@[a-z]{1,63}(?:\.[a-z]{1,63})+$/);
    expect(sampleValue({ ...field, maxLength: 2 })).toBeUndefined();
  });

  test("returns undefined for a type it can't fill", () => {
    expect(sampleValue({ name: "a", type: "array" })).toBeUndefined();
  });
});

describe("planCrud", () => {
  const customer: Entity = {
    name: "Customer",
    fields: [
      { name: "name", type: "text" },
      { name: "nickname", type: "text", nullable: true },
      { name: "score", type: "integer", default: "0" },
    ],
  };
  const order: Entity = { name: "Order", fields: [{ name: "total", type: "decimal" }] };
  const lineItem: Entity = { name: "LineItem", fields: [{ name: "qty", type: "integer" }] };

  test("sends only required fields", () => {
    const { order: planned } = planCrud([customer], {});
    expect(planned[0].payload).toEqual({ name: "smoke" });
  });

  test("orders parents before children and names the foreign keys", () => {
    const relationships = parseRelationships([
      { from: "LineItem", to: "Order", type: "ManyToOne" },
      { from: "Customer", to: "Order", type: "OneToMany", to_name: "purchases" },
    ]);
    const plan = planCrud([lineItem, order, customer], relationships);
    expect(plan.order.map((p) => p.name)).toEqual(["Customer", "Order", "LineItem"]);
    expect(plan.order[1].parents).toEqual([{ property: "customerId", entity: "Customer" }]);
    expect(plan.order[2].parents).toEqual([{ property: "orderId", entity: "Order" }]);
    expect(plan.skipped).toEqual([]);
  });

  test("uses to_name for the foreign key and ignores nullable parents", () => {
    const relationships = parseRelationships([
      { from: "Order", to: "Customer", type: "ManyToOne", to_name: "buyer" },
      { from: "LineItem", to: "Order", type: "ManyToOne", nullable: true },
    ]);
    const plan = planCrud([customer, order, lineItem], relationships);
    expect(plan.order.find((p) => p.name === "Order")?.parents).toEqual([
      { property: "buyerId", entity: "Customer" },
    ]);
    expect(plan.order.find((p) => p.name === "LineItem")?.parents).toEqual([]);
  });

  test("skips cycles, unsupported types, and their children", () => {
    const tags: Entity = { name: "Tagged", fields: [{ name: "tags", type: "array" }] };
    const note: Entity = { name: "Note", fields: [] };
    const a: Entity = { name: "A", fields: [] };
    const b: Entity = { name: "B", fields: [] };
    const relationships = parseRelationships([
      { from: "Note", to: "Tagged", type: "ManyToOne" },
      { from: "A", to: "B", type: "ManyToOne", bi_directional: false },
      { from: "B", to: "A", type: "ManyToOne", bi_directional: false },
    ]);
    const plan = planCrud([tags, note, a, b, customer], relationships);
    expect(plan.order.map((p) => p.name)).toEqual(["Customer"]);
    expect(plan.skipped.map((s) => s.name).sort()).toEqual(["A", "B", "Note", "Tagged"]);
    expect(plan.skipped.find((s) => s.name === "Tagged")?.reason).toContain('"array"');
    expect(plan.skipped.find((s) => s.name === "Note")?.reason).toContain("Tagged");
  });
});

describe("planNestedInserts", () => {
  const author: Entity = {
    name: "Author",
    fields: [
      { name: "slug", type: "text", primary: true },
      { name: "published", type: "timestamptz", unique: true },
      { name: "active", type: "boolean", unique: true },
      { name: "name", type: "text" },
    ],
  };
  const book: Entity = { name: "Book", fields: [{ name: "title", type: "text" }] };
  const relationships = parseRelationships([
    { from: "Book", to: "Author", type: "ManyToOne", cascadeInsert: true },
  ]);
  const plan = planCrud([author, book], relationships);
  const planned = plan.order[0].payload;
  const nested = planNestedInserts([author, book], relationships, plan)[0].payload
    .author as Record<string, unknown>;

  test("[342.1] uses a different field primary key for the nested row", () => {
    expect(nested.slug).not.toBe(planned.slug);
  });

  test("[342.2] uses a different timestamp for a unique field", () => {
    expect(nested.published).toBe("2024-01-02T00:00:00.000Z");
  });

  test("[342.3] uses the other boolean for a unique field", () => {
    expect(nested.active).toBe(!planned.active);
  });

  test("[387.4] a unique nested email uses a second allowed value", () => {
    const emailAuthor: Entity = {
      name: "Author",
      fields: [{
        name: "email", type: "text", is_email: true, unique: true, values: ["one@test", "two@test"],
      }],
    };
    const entities = [emailAuthor, book];
    const emailPlan = planCrud(entities, relationships);
    expect(emailPlan.order[0].payload.email).toBe("one@test");
    expect(planNestedInserts(entities, relationships, emailPlan)[0].payload.author)
      .toEqual({ email: "two@test" });
  });

  test("[342.4] keeps the value of an ordinary field", () => {
    expect(nested.name).toBe(planned.name);
  });
});

describe("entityRoute", () => {
  test("matches each language's generated controller", () => {
    expect(entityRoute("typescript", "LineItem")).toBe("/LineItems");
    expect(entityRoute("python", "LineItem")).toBe("/api/lineitems");
    expect(entityRoute("go", "LineItem")).toBe("/api/line-items");
  });
});

describe("readDotEnv", () => {
  test("reads KEY=value lines and strips quotes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-env-"));
    fs.writeFileSync(path.join(dir, ".env"), '# db\nDATABASE_URL="postgres://u:p@h:5433/d"\nPORT=3000\n');
    expect(readDotEnv(dir)).toEqual({ DATABASE_URL: "postgres://u:p@h:5433/d", PORT: "3000" });
    expect(readDotEnv(path.join(dir, "missing"))).toEqual({});
  });
});

describe("a uuid id with no default", () => {
  test("the plan says each create sends the id", () => {
    const profile: Entity = { name: "Profile", primaryKeyType: "uuid", primaryKeyDefault: null, fields: [{ name: "label", type: "text" }] };
    const token: Entity = { name: "Token", primaryKeyType: "uuid", fields: [{ name: "label", type: "text" }] };
    const plan = planCrud([profile, token], parseRelationships([]));
    expect(plan.order.map((p) => [p.name, p.suppliesId])).toEqual([
      ["Profile", true],
      ["Token", undefined],
    ]);
  });
});

describe("a composite primary key", () => {
  test("is planned with every key column, in key order", () => {
    const workspace: Entity = { name: "Workspace", fields: [{ name: "name", type: "text" }] };
    const limit: Entity = {
      name: "RateLimit",
      fields: [
        { name: "bucket", type: "text", primary: true },
        { name: "window_start", type: "timestamptz", primary: true },
      ],
    };
    // A primary field, then the foreign key of a primary relationship.
    const page: Entity = { name: "Page", fields: [{ name: "slug", type: "text", primary: true }] };
    const doc: Entity = { name: "Doc", fields: [{ name: "slug", type: "text", primary: true }] };
    const relationships = parseRelationships([
      { from: "Page", to: "Workspace", type: "ManyToOne", primary: true, bi_directional: false },
    ]);
    const plan = planCrud([workspace, limit, page, doc], relationships);
    expect(plan.skipped).toEqual([]);
    expect(plan.order.map((p) => [p.name, p.keys])).toEqual([
      ["Workspace", ["id"]],
      ["RateLimit", ["bucket", "window_start"]],
      ["Page", ["slug", "workspaceId"]],
      ["Doc", ["slug"]],
    ]);
    expect(Object.entries(plan.order[1].payload)).toEqual([
      ["bucket", "smoke"],
      ["window_start", "2024-01-01T00:00:00.000Z"],
    ]);
  });

  test("reads the key the way the entity and the controller do when a relationship is declared from both sides", () => {
    const page: Entity = { name: "Page", fields: [{ name: "slug", type: "text", primary: true }] };
    for (const declared of [
      [
        { from: "Workspace", to: "Page", type: "OneToMany" },
        { from: "Page", to: "Workspace", type: "ManyToOne", primary: true },
      ],
      [
        { from: "Page", to: "Workspace", type: "ManyToOne", primary: true },
        { from: "Workspace", to: "Page", type: "OneToMany" },
      ],
    ]) {
      const relationships = parseRelationships(declared as never);
      const entityKey = [
        "slug",
        ...getRelationshipForTemplate("Page", relationships.Page).filter((r) => r.primary).map((r) => r.camelCasedId),
      ];
      expect(keyFieldsOf(page, relationships)).toEqual(entityKey);
      // "primary" on either declaration makes the foreign key part of the key.
      expect(entityKey).toEqual(["slug", "workspaceId"]);
    }
  });

  test("the route parameters are id for one key column and one per column otherwise", () => {
    expect(oneRowParams([])).toEqual([{ name: "id", field: "id" }]);
    expect(oneRowParams(["slug"])).toEqual([{ name: "id", field: "slug" }]);
    expect(oneRowParams(["bucket", "window_start"])).toEqual([
      { name: "bucket", field: "bucket" },
      { name: "window_start", field: "window_start" },
    ]);
  });
});
