/**
 * What the smoke test creates, reads and deletes: one row per entity, built
 * from the .apsorc, in an order where every required parent exists first.
 */

import { randomUUID } from "crypto";
import { Entity } from "../types/entity";
import { Field } from "../types/field";
import { RelationshipMap } from "../types/relationship";
import {
  getRelationshipForTemplate,
  getRelationshipIdField,
} from "../utils/relationships";
import { shorthandKind } from "../field-shorthands";

const DATE = "2024-01-01T00:00:00.000Z";

/**
 * A number inside the field's min and max shorthands (apsoai/cli#296). Lint
 * keeps an integer field's bounds whole, so no rounding is needed.
 */
const inRange = (field: Field, n: number) =>
  shorthandKind(field.type) === "numeric"
    ? Math.min(
        Math.max(n, typeof field.min === "number" ? field.min : Number.NEGATIVE_INFINITY),
        typeof field.max === "number" ? field.max : Number.POSITIVE_INFINITY
      )
    : n;

/**
 * A text sample that meets the field's shorthands (apsoai/cli#296): the first
 * of its values (lint keeps it within the length rules), else "smoke" cut to
 * the column length and maxLength and padded with "x" to minLength.
 */
const sampleText = (field: Field) => {
  if (Array.isArray(field.values) && field.values.length > 0) return field.values[0];
  const max = Math.min(5, field.length ?? 5, typeof field.maxLength === "number" ? field.maxLength : 5);
  return "smoke".slice(0, max).padEnd(typeof field.minLength === "number" ? field.minLength : 0, "x");
};

/** A value for a required field, or undefined when its type can't be filled. */
export function sampleValue(field: Field): unknown {
  if (field.is_email) return "smoke@example.com";
  switch (field.type as string) {
    case "text":
    case "string":
    case "varchar":
      return sampleText(field);
    case "integer":
    case "int":
    case "bigint":
      return inRange(field, 1);
    case "decimal":
    case "numeric":
    case "float":
      return inRange(field, 1.5);
    case "boolean":
      return true;
    case "date":
    case "timestamp":
    case "timestamptz":
    case "datetime":
      return DATE;
    case "enum":
      return field.values?.[0];
    case "uuid":
      return randomUUID();
    case "json":
    case "jsonb":
    case "json-plain":
      return {};
    default:
      return undefined;
  }
}

/**
 * Required = not nullable, no default, and not a key the database fills. A
 * uuid primary key is generated; any other primary field needs a value.
 */
const required = (field: Field) =>
  !field.nullable &&
  (field.default === undefined || field.default === null) &&
  !(field.primary && (field.type as string) === "uuid");

/**
 * The properties of an entity's own primary key, in key order: its primary
 * fields as declared, then the foreign keys of its primary relationships.
 * Empty when the key is the generated id. The relationships are read the way
 * the entity, the controller and the table are built (getRelationshipForTemplate),
 * so every part of a service agrees on the key.
 */
export const keyFieldsOf = (
  entity: Entity,
  relationships: RelationshipMap
): string[] => [
  ...(entity.fields || []).filter((f) => f.primary).map((f) => f.name),
  ...getRelationshipForTemplate(entity.name, relationships[entity.name] || [])
    .filter((r) => r.primary)
    .map((r) => r.camelCasedId),
];

/**
 * The route parameters that address one row, and the property each one
 * holds: `id` for a single key, one per column for a composite key.
 */
export const oneRowParams = (
  keyFields: string[]
): { name: string; field: string }[] =>
  keyFields.length > 1
    ? keyFields.map((field) => ({ name: field, field }))
    : [{ name: "id", field: keyFields[0] ?? "id" }];

export interface PlannedEntity {
  name: string;
  /** The properties that address a row, in route order: ["id"] unless the entity has its own key. */
  keys: string[];
  payload: Record<string, unknown>;
  /** Foreign keys to fill from parents created earlier: property -> parent entity. */
  parents: { property: string; entity: string }[];
  /** The uuid id has no default ("primaryKeyDefault": null): each create sends one. */
  suppliesId?: boolean;
}

export interface CrudPlan {
  /** Parents before children. */
  order: PlannedEntity[];
  skipped: { name: string; reason: string }[];
}

export function planCrud(
  entities: Entity[],
  relationships: RelationshipMap
): CrudPlan {
  const pending: PlannedEntity[] = [];
  const skipped: CrudPlan["skipped"] = [];
  for (const entity of entities) {
    const payload: Record<string, unknown> = {};
    const bad = (entity.fields || [])
      .filter((field) => required(field))
      .find((field) => {
        payload[field.name] = sampleValue(field);
        return payload[field.name] === undefined;
      });
    if (bad) {
      skipped.push({
        name: entity.name,
        reason: `required field "${bad.name}" has type "${bad.type}", which the smoke test can't fill`,
      });
      continue;
    }
    const manyToOne = (relationships[entity.name] || []).filter(
      (r) => r.type === "ManyToOne"
    );
    const keys = keyFieldsOf(entity, relationships);
    const parents = manyToOne
      .filter((r) => !r.nullable)
      .map((r) => ({ property: getRelationshipIdField(r), entity: r.name }));
    pending.push({
      name: entity.name,
      keys: oneRowParams(keys).map((param) => param.field),
      payload,
      parents,
      ...(keys.length === 0 &&
        entity.primaryKeyType === "uuid" &&
        entity.primaryKeyDefault === null && { suppliesId: true }),
    });
  }

  // Topological order: take entities whose required parents are all planned.
  const order: PlannedEntity[] = [];
  const planned = new Set<string>();
  let progress = true;
  while (progress) {
    progress = false;
    for (const p of pending) {
      if (planned.has(p.name)) continue;
      if (p.parents.every((parent) => planned.has(parent.entity))) {
        order.push(p);
        planned.add(p.name);
        progress = true;
      }
    }
  }
  for (const p of pending) {
    if (planned.has(p.name)) continue;
    const missing = p.parents
      .map((parent) => parent.entity)
      .filter((name) => !planned.has(name));
    skipped.push({
      name: p.name,
      reason: `needs a ${missing.join(
        ", "
      )} row first, which can't be created (a cycle of required relationships or a skipped entity)`,
    });
  }
  return { order, skipped };
}
