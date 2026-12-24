/**
 * What the smoke test creates, reads and deletes: one row per entity, built
 * from the .apsorc, in an order where every required parent exists first.
 */

import { randomBytes, randomUUID } from "crypto";
import { Entity } from "../types/entity";
import { Field } from "../types/field";
import { RelationshipMap } from "../types/relationship";
import { suppliesOwnId } from "../generators/key";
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

/** Keep an email within its length limits without truncating the address. */
function sampleEmail(field: Field, local = "smoke", preferred = `${local}@example.com`): string | undefined {
  const min = Math.max(3, field.minLength ?? 0);
  const max = Math.min(254, field.length ?? 254, field.maxLength ?? 254);
  if (min > max) return undefined;
  if (preferred.length >= min && preferred.length <= max) return preferred;

  const length = Math.min(max, Math.max(min, preferred.length));
  const localLength = Math.min(64, length - 2);
  const user = local.slice(0, localLength).padEnd(localLength, "x");
  let domainLength = length - localLength - 1;
  const labels: string[] = [];
  while (domainLength > 63) {
    const labelLength = Math.min(63, domainLength - 2);
    labels.push("e".repeat(labelLength));
    domainLength -= labelLength + 1;
  }
  labels.push("e".repeat(domainLength));
  return `${user}@${labels.join(".")}`;
}

/** A value for a required field, or undefined when its type can't be filled. */
export function sampleValue(field: Field): unknown {
  if (field.is_email) return field.values?.[0] ?? sampleEmail(field);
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
  /** The id has no default (a text id, or a uuid id with "primaryKeyDefault": null): each create sends one. */
  suppliesId?: boolean;
}

export interface CrudPlan {
  /** Parents before children. */
  order: PlannedEntity[];
  skipped: { name: string; reason: string }[];
}

/** The fields a unique constraint covers: a primary field, a unique field, or a unique index or constraint. */
const uniqueFields = (entity: Entity): Set<string> =>
  new Set([
    ...(entity.fields || [])
      .filter((f) => f.primary || f.unique || (f as { isUnique?: boolean }).isUnique)
      .map((f) => f.name),
    ...(entity.indexes || []).filter((i) => i.unique).flatMap((i) => i.fields),
    ...(entity.uniques || []).flatMap((u) => u.fields),
  ]);

/** A value for a field that no planned row has, so a second row passes a unique constraint. */
const distinctValue = (field: Field, planned: unknown): unknown => {
  const hex = randomBytes(4).toString("hex");
  if (field.is_email)
    return field.values?.length
      ? field.values.find((value) => value !== planned) ?? planned
      : sampleEmail(field, hex, `smoke-${hex}@example.com`) ?? planned;
  switch (field.type as string) {
    case "text":
    case "string":
    case "varchar":
      return hex.slice(0, Math.max(1, Math.min(8, field.length ?? 8)));
    case "integer":
    case "int":
    case "bigint":
      return 2 + randomBytes(2).readUInt16BE(0);
    case "decimal":
    case "numeric":
    case "float":
      return 2.5 + randomBytes(2).readUInt16BE(0);
    case "uuid":
      return randomUUID();
    case "boolean":
      return !planned;
    case "date":
    case "timestamp":
    case "timestamptz":
    case "datetime": {
      const later = new Date(String(planned));
      later.setUTCDate(later.getUTCDate() + 1);
      return later.toISOString();
    }
    case "enum":
      return field.values?.find((v) => v !== planned) ?? planned;
    default:
      return planned;
  }
};

/** A copy of a planned payload with new values in the fields a unique constraint covers. */
const distinctPayload = (
  entity: Entity,
  payload: Record<string, unknown>
): Record<string, unknown> => {
  const unique = uniqueFields(entity);
  return Object.fromEntries(
    Object.entries(payload).map(([name, value]) => {
      const field = (entity.fields || []).find((f) => f.name === name);
      return [name, field && unique.has(name) ? distinctValue(field, value) : value];
    })
  );
};

export interface NestedInsert {
  child: string;
  parent: string;
  /** The relation property that carries the new parent. */
  property: string;
  /** The child's foreign key, which the body leaves out. */
  foreignKey: string;
  /** The child's body, with the new parent in `property`. */
  payload: Record<string, unknown>;
  /** The child's other required foreign keys, filled from planned rows. */
  parents: { property: string; entity: string }[];
  /** The new parent's required foreign keys, filled from planned rows. */
  parentParents: { property: string; entity: string }[];
  /** The properties that address a child row. */
  childKeys: string[];
  /** A uuid id with no default: the body sends one for the child, or for the parent. */
  childSuppliesId?: boolean;
  parentSuppliesId?: boolean;
}

/**
 * One extra create for each ManyToOne with "cascadeInsert": the child sent
 * with a new parent as a nested object and no foreign key. Unique fields get
 * new values, so the rows the CRUD plan created do not block it.
 */
export function planNestedInserts(
  entities: Entity[],
  relationships: RelationshipMap,
  plan: CrudPlan
): NestedInsert[] {
  const planned = new Map(plan.order.map((p) => [p.name, p]));
  return entities.flatMap((entity) => {
    const child = planned.get(entity.name);
    if (!child) return [];
    return getRelationshipForTemplate(entity.name, relationships[entity.name] || [])
      .filter((r) => r.type === "ManyToOne" && r.cascadeInsert && r.name !== entity.name)
      .flatMap((r) => {
        const parent = planned.get(r.name);
        const parentEntity = entities.find((e) => e.name === r.name);
        if (!parent || !parentEntity) return [];
        const foreignKey = getRelationshipIdField(r);
        return [
          {
            child: entity.name,
            parent: r.name,
            property: r.relationshipName,
            foreignKey,
            payload: {
              ...distinctPayload(entity, child.payload),
              [r.relationshipName]: distinctPayload(parentEntity, parent.payload),
            },
            parents: child.parents.filter((p) => p.property !== foreignKey),
            parentParents: parent.parents,
            childKeys: child.keys,
            ...(child.suppliesId && { childSuppliesId: true }),
            ...(parent.suppliesId && { parentSuppliesId: true }),
          },
        ];
      });
  });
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
        suppliesOwnId(entity) && { suppliesId: true }),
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
