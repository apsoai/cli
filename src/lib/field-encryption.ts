import type { LintIssue } from "@apso/schema-tools";
import { Entity } from "./types/entity";
import { Field } from "./types/field";
import { RelationshipMap } from "./types/relationship";
import { getRelationshipForTemplate } from "./utils/relationships";
import { entityScope } from "./guards";
import { keyColumn } from "./ddl";

// Storage only. Never add these properties to the public entity.fields list.
export const blindColumns = (fields: Field[] = []) =>
  fields.filter((f) => f.blindIndex).map((f) => f.name + "_bidx");

function writable(entity: Entity, field: Field) {
  return (
    !field.primary &&
    !field.generated &&
    (field.default === undefined || field.default === null) &&
    field.name !== "id" &&
    !(entity.created_at && field.name === "created_at") &&
    !(entity.updated_at && field.name === "updated_at")
  );
}

function checkFlags(field: Field, error: (message: string) => void) {
  for (const key of ["encrypted", "blindIndex"] as const) {
    if (field[key] === undefined) continue;
    if (typeof field[key] !== "boolean") error(`${key} must be a boolean`);
    else if (field.type !== "text")
      error(`${key} is only supported on text fields`);
  }
  if (field.blindIndex && !field.encrypted)
    error("blindIndex requires encrypted: true");
}

export function encryptionIssues(
  entities: Entity[],
  language?: string
): LintIssue[] {
  const issues: LintIssue[] = [];
  for (const entity of entities) {
    if (!Array.isArray(entity?.fields)) continue;
    for (const field of entity.fields) {
      if (
        !field ||
        (field.encrypted === undefined && field.blindIndex === undefined)
      )
        continue;
      const error = (message: string) =>
        issues.push({
          rule: "FIELD_ENCRYPTION",
          severity: "error",
          fixable: false,
          entity: entity.name,
          field: field.name,
          message: `${entity.name}.${field.name}: ${message}`,
        });
      checkFlags(field, error);
      if (!field.encrypted) continue;
      if (language && language !== "typescript")
        error(
          `encrypted fields are not supported yet in ${language}. Use TypeScript.`
        );
      if (!writable(entity, field))
        error("encrypted requires a writable non-key field without a default");
      if (
        field.values ||
        field.minLength !== undefined ||
        field.maxLength !== undefined
      )
        error("text checks cannot validate encrypted ciphertext");
      if (!field.blindIndex) continue;
      const index = field.name + "_bidx";
      if (Buffer.byteLength(index) > 63)
        error(`blindIndex column ${index} exceeds 63 bytes`);
      if (entity.fields.some((f) => f?.name === index))
        error(`blindIndex column ${index} conflicts with a field`);
    }
  }
  return issues;
}

export const encryptionErrors = (entities: Entity[], language?: string) =>
  encryptionIssues(entities, language).map((i) => i.message);

// Resolve property names, including a ManyToOne with a custom SQL column name.
export function encryptionManifest(
  entities: Entity[],
  relationshipMap: RelationshipMap
) {
  const entries = [];
  for (const entity of entities) {
    const fields = (entity.fields ?? [])
      .filter((f) => f.encrypted)
      .map((f) => ({
        field: f.name,
        ...(f.blindIndex && { blindIndex: true }),
      }));
    if (fields.length === 0) continue;

    // Read the declared scope even for a service using only API keys.
    const scopes = entityScope(entity, true)?.fields ?? [];
    const tenants = scopes.filter((s) => s.source === "tenant");
    if (tenants.length !== 1)
      throw new Error(
        `${entity.name}: encrypted fields require exactly one direct tenant field in scopeBy`
      );
    const tenantColumn = tenants[0].field;
    if (fields.some((f) => scopes.some((s) => s.field === f.field)))
      throw new Error(
        `${entity.name}: a scopeBy field must remain unencrypted for tenant authorization`
      );
    const relations = getRelationshipForTemplate(
      entity.name,
      relationshipMap[entity.name] ?? [],
      entities
    );
    for (const name of blindColumns(entity.fields)) {
      if (
        relations.some((r) =>
          [
            r.joinColumnName,
            r.camelCasedId,
            r.relationshipName,
            r.pluralizedRelationshipName,
          ].includes(name)
        )
      )
        throw new Error(
          `${entity.name}: blindIndex column ${name} conflicts with a relationship`
        );
    }
    const tenant = entity.fields?.find((f) => f.name === tenantColumn);
    const fk = relations.find(
      (r) => r.type === "ManyToOne" && r.camelCasedId === tenantColumn
    );
    const valid = tenant
      ? !tenant.encrypted &&
        !tenant.nullable &&
        !tenant.generated &&
        ["text", "uuid", "varchar", "string", "bigint"].includes(tenant.type)
      : fk &&
        !fk.nullable &&
        keyColumn(
          entities.find((e) => e.name === fk.name),
          { entities, relationshipMap }
        ).ts === "string";
    if (!valid)
      throw new Error(
        `${entity.name}: scopeBy tenant ${tenantColumn} must be an unencrypted, required string column`
      );
    entries.push([entity.name, { tenantColumn, fields }]);
  }
  return Object.fromEntries(entries);
}
