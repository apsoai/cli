import { encryptionErrors } from "../field-encryption";
import { validShorthands } from "../field-shorthands";
import * as path from "path";
import * as Eta from "eta";
import { BaseGenerator } from "./base";
import {
  TargetLanguage,
  GeneratedFile,
  ValidationResult,
  GeneratorConfig,
  EntityGenerationOptions,
  ControllerGenerationOptions,
  ServiceGenerationOptions,
  DtoGenerationOptions,
  MigrationGenerationOptions,
  Entity,
  AuthConfig,
  Field,
  resolveJwtProviders,
} from "../types";
import { timestampNullableOf, timestampTypeOf } from "../types/entity";
import { onDeleteOf } from "../types/relationship";
import {
  authEntityNames,
  appendOnlyErrors,
  hidesRelation,
  entityScope,
  getPermissionConfig,
  hasPermissions,
  mcpToolNames,
  nestedScopes,
  NestedScopeData,
  relationScopes,
  idScopeErrors,
  removedScopeOptionErrors,
  scopeFieldErrors,
  isAppendOnly,
  scopedReferences,
} from "../guards";
import {
  arrayElementType,
  getFieldForTemplate,
  typeExistsInEntity,
  fieldToEnumType,
} from "../utils/field";
import {
  getRelationshipForTemplate,
  cascadeInsertErrors,
  getRelationshipIdField,
  joinColumnErrors,
} from "../utils/relationships";
import { snakeCase, camelCase, pascalCase, kebabCase } from "../utils/casing";
import { getEventEmittingEntities } from "../events";
import { hostedStorageBuckets, storageToolErrors, storageToolWarnings } from "../hosted-storage";
import { gooseStatements } from "../ddl/migration-file";
import {
  columnSpec,
  enumTypeName,
  fkType,
  joinTableOf,
  relationColumn,
  tableName,
} from "../ddl";
import { legacyColumn, LegacyName, syncStatements } from "../ddl/sync";
import { Relationship, RelationshipMap } from "../types";
import { hasOwnKey, keyColumns, parentLinks, suppliesOwnId } from "./key";
import pluralize from "pluralize";

// Postgres array element type -> lib/pq array type and its Go element type.
// Anything else is read and written as text (pq.StringArray).
const pqArrayTypes: Record<string, [string, string]> = {
  integer: ["pq.Int32Array", "int32"],
  int: ["pq.Int32Array", "int32"],
  int4: ["pq.Int32Array", "int32"],
  smallint: ["pq.Int32Array", "int32"],
  bigint: ["pq.Int64Array", "int64"],
  numeric: ["pq.Float64Array", "float64"],
  decimal: ["pq.Float64Array", "float64"],
  float: ["pq.Float64Array", "float64"],
  float8: ["pq.Float64Array", "float64"],
  "double precision": ["pq.Float64Array", "float64"],
  real: ["pq.Float32Array", "float32"],
  boolean: ["pq.BoolArray", "bool"],
  bool: ["pq.BoolArray", "bool"],
};

// Field type -> [Go type, DTO template]. Arrays and enums are typed per field.
const goFieldTypes: Record<string, [string, string]> = {
  text: ["string", "text"],
  string: ["string", "string"],
  varchar: ["string", "varchar"],
  char: ["string", "varchar"],
  uuid: ["string", "uuid"],
  enum: ["string", "enum"],
  integer: ["int", "integer"],
  bigint: ["int64", "integer"],
  smallint: ["int16", "integer"],
  float: ["float64", "float"],
  double: ["float64", "float"],
  decimal: ["float64", "decimal"],
  numeric: ["float64", "numeric"],
  boolean: ["bool", "boolean"],
  date: ["time.Time", "date"],
  timestamp: ["time.Time", "timestamp"],
  timestamptz: ["time.Time", "timestamptz"],
  json: ["map[string]interface{}", "json"],
  jsonb: ["map[string]interface{}", "jsonb"],
  "json-plain": ["map[string]interface{}", "json"],
  array: ["", "array"],
};

/* Gin validates non-nil pointers, including zero and empty strings. */
function shorthandBinding(field: Field, entity: string) {
  const rules = validShorthands(field);
  if (!rules) return;
  const tags: string[] = [];
  let custom;
  if (rules.values) {
    // oneof splits on whitespace and strips apostrophes. Some labels cannot
    // round-trip through its grammar or the validator's delimiter escapes.
    if (rules.values.some((v) => /[',|]|0x2C|0x7C/.test(v))) {
      const name = `apsoValues_${entity.length}_${entity}_${field.name}`;
      custom = { name, values: [...new Set(rules.values)] };
      tags.push(name);
    } else {
      const values = rules.values.map((v) => /\s/.test(v) ? `'${v}'` : v);
      tags.push(`oneof=${values.join(" ")}`);
    }
  }
  if (rules.min !== undefined) tags.push(`gte=${rules.min}`);
  if (rules.max !== undefined) tags.push(`lte=${rules.max}`);
  if (rules.minLength !== undefined) tags.push(`min=${rules.minLength}`);
  if (rules.maxLength !== undefined) tags.push(`max=${rules.maxLength}`);
  const tag = (optional: boolean) =>
    JSON.stringify([...(optional ? ["omitempty"] : []), ...tags].join(",")).replace(/`/g, "\\x60");
  return { tag, custom };
}

/**
 * A gorm struct tag value from its settings. gorm splits on ";" (a "\;"
 * stays literal), and the tag is a Go string literal, so quotes and
 * backslashes are escaped for it.
 */
const gormTag = (settings: string[]): string =>
  settings
    .map((s) => s.replace(/;/g, "\\;"))
    .join(";")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"');

/** The JSON Schema of a Go DTO field type, for MCP tool input schemas. */
const jsonType = (goType: string): Record<string, unknown> => {
  if (goType === "string") return { type: "string" };
  if (goType === "time.Time") return { type: "string", format: "date-time" };
  if (goType === "bool") return { type: "boolean" };
  if (goType.startsWith("int") || goType.startsWith("uint")) return { type: "integer" };
  if (goType.startsWith("float")) return { type: "number" };
  if (goType.startsWith("[]") || goType.endsWith("Array")) return { type: "array" };
  return {};
};

const goToolSchema = (properties: Record<string, unknown>, required: string[]): string =>
  JSON.stringify({ type: "object", properties, required });

/**
 * A scopeBy path through parents as SQL names: the entity's foreign key column,
 * each parent's table with its foreign key column to the next, and the tenant
 * column on the last parent. Columns are the .apsorc names, as the DDL writer
 * names them.
 */
export function goNestedScopes(nested: NestedScopeData[], entities: Entity[]) {
  const table = (name: string) => tableName(entities.find((e) => e.name === name)!);
  return nested.map((n) => ({
    column: n.field,
    parents: n.parents.map((p) => ({ table: table(p.entity), column: p.field ?? "" })),
    tenantColumn: n.tenantField,
    source: n.source,
  }));
}

/**
 * The GraphQL scalar of a Go DTO type. A bigint (int64) is a String, so every digit survives.
 * @param {string} goType - The Go type of the DTO field
 * @returns {string} The graphql-go type expression
 */
const graphqlScalar = (goType: string): string => {
  if (["int", "int16", "int32"].includes(goType)) return "graphql.Int";
  if (["float64", "float32"].includes(goType)) return "graphql.Float";
  if (goType === "bool") return "graphql.Boolean";
  if (goType === "map[string]interface{}") return "jsonScalar";
  // string, uuid, enum, time.Time (RFC 3339) and int64.
  return "graphql.String";
};

/** Type names the GraphQL schema itself uses. A name that starts with "__" is reserved too. */
const graphqlReservedTypes = new Set(["Query", "Mutation", "JSON", "String", "Int", "Float", "Boolean", "ID"]);
const graphqlReservedType = (name: string): boolean => graphqlReservedTypes.has(name) || name.startsWith("__");

/**
 * The GraphQL type of a column: its scalar, or a list of the element's.
 * @param {any} c - The column, as getGoFieldsForTemplate gives it
 * @returns {string} The graphql-go type expression
 */
const graphqlColumnType = (c: any): string =>
  c.type === "array" ? `graphql.NewList(${graphqlScalar(c.arrayItemGoType)})` : graphqlScalar(c.goType);

/**
 * The GraphQL type of a foreign key id. A key onto a bigint id is a string, as the id is.
 * @param {any} a - The association, as goAssociations gives it
 * @returns {string} The graphql-go type expression
 */
const graphqlKeyType = (a: any): string =>
  a.bigInt || a.primaryKeyGoType === "string" ? "graphql.String" : "graphql.Int";

const graphqlNonNull = (type: string, required: boolean): string =>
  required ? `graphql.NewNonNull(${type})` : type;

/**
 * The String fields a DTO reads as a number: bigint columns and arrays of bigint.
 * @param {any[]} columns - The columns, as getGoFieldsForTemplate gives them
 * @returns {string[]} The field names
 */
const graphqlNumeric = (columns: any[]): string[] =>
  columns
    .filter((c) => c.type === "bigint" || (c.type === "array" && c.arrayItemGoType === "int64"))
    .map((c) => c.name);

/**
 * The GraphQL operation and type names of an entity. When the plural is the
 * singular (Species), the list query is <camel>List. The template writes no
 * create input for an entity whose create DTO has no field, and no update
 * mutation or update input for an entity with no column to update, so those
 * names are left out when shape says so.
 * @param {string} name - The entity name
 * @param {object} shape - Whether the entity has create and update input fields; both by default
 * @returns {object} The query, mutation and type names
 */
export function graphqlNames(name: string, shape?: GraphqlShape) {
  const { create, update, appendOnly = false } = shape ?? { create: true, update: true };
  const one = camelCase(name);
  const plural = camelCase(pluralize(name));
  return {
    queries: [plural === one ? `${one}List` : plural, one],
    mutations: [`create${name}`, ...(update ? [`update${name}`] : []), ...(appendOnly ? [] : [`delete${name}`])],
    types: [name, ...(create ? [`${name}CreateInput`] : []), ...(update ? [`${name}UpdateInput`] : [])],
  };
}

/** Whether an entity's GraphQL schema has a create input and an update mutation. */
export type GraphqlShape = { create: boolean; update: boolean; appendOnly?: boolean };

/**
 * Errors for a GraphQL schema that could not be built: two entities that give
 * one operation or type name, an entity named like a built-in type, and a
 * field name GraphQL cannot carry. Entities with http false have no
 * operations, so they are left out, and only the names the template writes
 * are checked.
 * @param {Entity[]} entities - The .apsorc entities
 * @param {boolean} http - The top-level http flag
 * @param {Function} shapeOf - Whether an entity has a create input and an update mutation; both when left out
 * @returns {string[]} The errors
 */
export function graphqlNameErrors(
  entities: Entity[],
  http?: boolean,
  shapeOf?: (entity: Entity) => GraphqlShape
): string[] {
  const errors: string[] = [];
  const exposed = entities.filter((e) => e.name && (e.http ?? http ?? true));
  for (const kind of ["queries", "mutations", "types"] as const) {
    const owner = new Map<string, string>();
    for (const e of exposed)
      for (const name of new Set(graphqlNames(e.name, shapeOf?.(e))[kind])) {
        const other = owner.get(name);
        if (other && other !== e.name)
          errors.push(
            `${other} and ${e.name} both give the GraphQL name "${name}". Rename one of them, or set "http": false on one.`
          );
        else owner.set(name, e.name);
      }
  }
  for (const e of exposed) {
    if (graphqlReservedType(e.name))
      errors.push(`${e.name}: the GraphQL schema reserves the type name "${e.name}". Rename the entity.`);
    for (const f of e.fields ?? []) {
      if (f.name && !/^[A-Z_a-z]\w*$/.test(f.name))
        errors.push(`${e.name}.${f.name}: a GraphQL field name has only letters, digits and "_". Rename the field.`);
      // The update mutation has one argument per key column and one named "input".
      if (f.primary && f.name === "input" && shapeOf?.(e).update !== false)
        errors.push(`${e.name}.input: the update mutation uses the argument name "input" itself. Rename the primary key column.`);
    }
  }
  return errors;
}

/** Check the shared cascade rules and foreign keys that carry tenant scope. */
export function goCascadeInsertErrors(
  entities: Entity[],
  relationshipMap: RelationshipMap,
  apiType?: string,
  http?: boolean,
  auth?: AuthConfig
): string[] {
  if (!Object.values(relationshipMap).some((rs) => rs.some((r) => r.cascadeInsert))) return [];
  let authEntities: string[];
  try {
    authEntities = authEntityNames(entities, auth);
  } catch (error) {
    return [(error as Error).message];
  }
  const errors = cascadeInsertErrors(entities, relationshipMap, apiType, http, authEntities);
  for (const entity of entities) {
    const nested = (relationshipMap[entity.name] ?? []).filter((r) => r.type === "ManyToOne" && r.cascadeInsert);
    if (nested.length === 0) continue;
    const scope = entityScope(entity, Boolean(auth), relationshipMap);
    const scopeKeys = new Set([...(scope?.fields ?? []), ...(scope?.nested ?? [])].map((s) => s.field));
    for (const parent of nested) {
      const key = getRelationshipIdField(parent);
      if (scopeKeys.has(key))
        errors.push(`${entity.name} ManyToOne ${parent.name} sets "cascadeInsert", but "${key}" carries scopeBy. Use an existing scoped parent.`);
    }
  }
  return errors;
}

/**
 * Go/Gin generator that produces GORM models, DTOs, Gin handlers,
 * and service layer code.
 */
export class GoGenerator extends BaseGenerator {
  constructor(config: GeneratorConfig) {
    super(config);
    this.templateBasePath = path.join(__dirname, "../templates/go");
    Eta.configure({
      views: this.templateBasePath,
      cache: false,
      autoTrim: false,
    });
  }

  getLanguage(): TargetLanguage {
    return "go";
  }

  getFileExtension(): string {
    return ".go";
  }

  validateConfig(config: GeneratorConfig): ValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    // Validate that entities are provided
    if (!config.entities || config.entities.length === 0) {
      errors.push("No entities defined in configuration");
    }
    errors.push(...encryptionErrors(config.entities ?? [], this.getLanguage()));
    errors.push(...removedScopeOptionErrors(config.entities ?? []));
    errors.push(...idScopeErrors(config.entities ?? [], Boolean(config.auth)));
    errors.push(...scopeFieldErrors(config.entities ?? [], config.relationshipMap));
    errors.push(...joinColumnErrors(config.relationshipMap, "Go"));
    errors.push(...goCascadeInsertErrors(config.entities ?? [], config.relationshipMap ?? {}, config.apiType, config.http, config.auth));
    errors.push(...appendOnlyErrors(config.entities ?? [], config.relationshipMap ?? {}));
    errors.push(...storageToolErrors("go", config));
    warnings.push(...storageToolWarnings("go", config));
    for (const e of config.entities ?? [])
      for (const f of e.fields ?? [])
        if (f.generated)
          errors.push(
            `${e.name}.${f.name} sets "generated". The Go generator cannot declare a generated column yet; remove it or generate a TypeScript service.`
          );
    for (const e of config.entities ?? [])
      if (e.foreignKeys?.length)
        errors.push(
          `${e.name} sets "foreignKeys". The Go generator cannot declare a second foreign key on a column yet; remove it or generate a TypeScript service.`
        );
    for (const e of config.entities ?? [])
      if (e.primaryKeyName)
        errors.push(
          `${e.name} sets "primaryKeyName": "${e.primaryKeyName}". The Go generator cannot keep a custom primary key constraint name yet; remove it or generate a TypeScript service.`
        );

    // Validate each entity
    for (const entity of config.entities) {
      if (!entity.name) {
        errors.push("Entity missing required 'name' property");
      }

      // Validate field types
      for (const field of entity.fields ?? []) {
        if (!field.name) {
          errors.push(`Entity '${entity.name}' has a field without a name`);
        }
        if (!field.type) {
          errors.push(
            `Entity '${entity.name}' field '${field.name}' missing type`
          );
        }

        // Check for unsupported types
        const supportedTypes = [
          "text",
          "varchar",
          "string",
          "char",
          "integer",
          "bigint",
          "smallint",
          "double",
          "json-plain",
          "boolean",
          "float",
          "decimal",
          "numeric",
          "date",
          "timestamp",
          "timestamptz",
          "json",
          "jsonb",
          "uuid",
          "enum",
          "array",
        ];
        if (field.type && !supportedTypes.includes(field.type)) {
          errors.push(
            `Entity '${entity.name}' field '${field.name}': the Go generator does not support field type "${field.type}"; use one of ${supportedTypes.join(", ")} or generate a TypeScript service.`
          );
        }
      }
    }

    if (String(config.apiType).toLowerCase() === "graphql") this.validateGraphql(config, errors, warnings);

    return this.createValidationResult(errors, warnings);
  }

  /**
   * Gets the Go type for primary keys
   */
  private getPrimaryKeyGoType(primaryKeyType: string): string {
    // models.BigInt: a bigint in the database, a JSON string in the API.
    if (primaryKeyType === "bigserial") return "BigInt";
    return ["uuid", "text"].includes(primaryKeyType) ? "string" : "uint";
  }

  /**
   * Gets the Swagger type for primary keys
   */
  private getPrimaryKeySwaggerType(primaryKeyType: string): string {
    // A bigint id is a JSON string on the wire.
    return ["uuid", "text", "bigserial"].includes(primaryKeyType) ? "string" : "integer";
  }

  /**
   * How a route addresses one row. The default key is one "id" segment. An
   * entity with its own key (several columns, or one with its own name) gets
   * one segment per key column, in key order; `parse` is the Go call that
   * reads a segment as its column's type (none: Postgres casts the text).
   */
  private goKey(entity: Entity, relationships: Relationship[], allEntities: Entity[]) {
    const columns = keyColumns(
      entity,
      relationships,
      allEntities,
      this.config.relationshipMap
    );
    const ownKey = hasOwnKey(columns);
    const primaryKeyType = entity.primaryKeyType || "serial";
    const key = columns.map((c) => {
      const type = c.type.toLowerCase();
      if (!ownKey)
        return {
          name: c.name,
          swaggerType: this.getPrimaryKeySwaggerType(primaryKeyType),
          json: { type: this.getPrimaryKeySwaggerType(primaryKeyType) },
        };
      if (["integer", "smallint", "bigint"].includes(type))
        return {
          name: c.name,
          parse: "strconv.ParseInt",
          parseArgs: ", 10, 64",
          swaggerType: "integer",
          json: { type: "integer" },
        };
      if (type === "boolean")
        return {
          name: c.name,
          parse: "strconv.ParseBool",
          parseArgs: "",
          swaggerType: "boolean",
          json: { type: "boolean" },
        };
      if (type === "date" || type.startsWith("timestamp"))
        return {
          name: c.name,
          parse: "utils.ParseKeyTime",
          parseArgs: "",
          swaggerType: "string",
          json: { type: "string", format: type === "date" ? "date" : "date-time" },
        };
      return { name: c.name, swaggerType: "string", json: { type: "string" } };
    });
    return {
      ownKey,
      key,
      // The entity has the generated "id" column.
      hasId: !ownKey && !(entity.fields ?? []).some((f) => f.primary),
      // An id with no database default (a text id, or a uuid id that says so):
      // the caller sends it on create.
      suppliesId:
        !ownKey &&
        !(entity.fields ?? []).some((f) => f.primary) &&
        suppliesOwnId(entity),
      keyPath: key.map((k) => `/:${k.name}`).join(""),
      byKey: ownKey ? `its key (${key.map((k) => k.name).join(", ")})` : "id",
      importStrconv: ownKey
        ? key.some((k) => k.parse?.startsWith("strconv."))
        : !["uuid", "text"].includes(primaryKeyType),
    };
  }

  private arrayTypes(field: Field, entityName: string) {
    const elementType = arrayElementType(field);
    // It goes into a struct tag, so only a plain type name.
    if (!/^[a-z][\w ]*$/i.test(elementType))
      throw new Error(
        `Field ${entityName}.${field.name} has an invalid elementType "${elementType}".`
      );
    const [arrayGoType, arrayItemGoType] = pqArrayTypes[
      elementType.toLowerCase()
    ] || ["pq.StringArray", "string"];
    return { elementType, arrayGoType, arrayItemGoType };
  }

  /**
   * Fields for the Go templates. The gorm tag carries the column exactly as
   * the DDL writer creates it (name, type, NOT NULL, default), so the model
   * reads and writes the database `apso migrate` builds.
   */
  private getGoFieldsForTemplate(fields: Field[], entity: Entity): any[] {
    const table = tableName(entity);
    return getFieldForTemplate(fields, entity.name).map((field: any) => {
      const spec = columnSpec(table, field);
      const [goScalar, dtoTemplate] = goFieldTypes[field.type as string] || [];
      const array = field.type === "array" && this.arrayTypes(field, entity.name);
      const enumType = field.type === "enum" ? field.dataType : undefined;
      const scalar = enumType ? `enums.${enumType}` : goScalar;
      const tag = [
        `column:${field.name}`,
        `type:${
          field.type === "enum"
            ? `"${field.enumName ?? enumTypeName(table, field.name)}"`
            : spec.type.toLowerCase().replace("timestamp with time zone", "timestamptz")
        }`,
        ...(field.primary ? ["primaryKey"] : []),
        ...(spec.notNull ? ["not null"] : []),
        // gorm parses a number or boolean default itself, so it goes unquoted.
        ...(spec.default === undefined
          ? []
          : [`default:${/^(u?int|float|bool)/.test(goScalar) ? String(field.default) : spec.default}`]),
        ...(goScalar === "map[string]interface{}" ? ["serializer:json"] : []),
      ];
      return {
        ...field,
        ...array,
        goType: scalar,
        modelGoType: array
          ? array.arrayGoType
          : goScalar === "map[string]interface{}"
          ? goScalar
          : `*${scalar}`,
        gormTag: gormTag(tag),
        dtoTemplate,
        pascalName: pascalCase(field.name),
        snakeName: snakeCase(field.name),
        // NOT NULL with no default: the create DTO requires it.
        mustSend: spec.notNull && spec.default === undefined,
        // A key column is a path segment, and the router matches the decoded
        // path, so a value with "/" could be stored and never addressed.
        noSlash: Boolean(field.primary),
        enumType,
      };
    });
  }

  /** Relationships with what the Go templates need: field names, columns, join tables. */
  private goAssociations(
    entity: Entity,
    relationships: Relationship[],
    allEntities: Entity[]
  ): any[] {
    const byName = new Map(allEntities.map((e) => [e.name, e]));
    const relationshipMap: RelationshipMap = this.config.relationshipMap ?? {};
    return getRelationshipForTemplate(entity.name, relationships, allEntities).map(
      (rel) => {
        const target = byName.get(rel.name);
        const many = rel.type === "OneToMany" || rel.type === "ManyToMany";
        const fieldName = pascalCase(
          many ? rel.pluralizedRelationshipName : rel.relationshipName
        );
        const owns =
          rel.type === "ManyToOne" || (rel.type === "OneToOne" && rel.joinTable);
        const fkNullable = rel.type === "OneToOne" || Boolean(rel.nullable);
        const pkGoType = this.getPrimaryKeyGoType(
          target?.primaryKeyType || "serial"
        );
        const bigInt = pkGoType === "BigInt";
        let join: { name: string; ownCol: string; otherCol: string } | undefined;
        if (rel.type === "ManyToMany" && target) {
          if (rel.joinTable) join = joinTableOf(entity, rel, target);
          else {
            // The other side owns the join table; its key columns swap.
            const owner = getRelationshipForTemplate(
              target.name,
              relationshipMap[target.name] || [],
              allEntities
            ).find(
              (r) =>
                r.type === "ManyToMany" && r.joinTable && r.name === entity.name
            );
            if (owner) {
              const j = joinTableOf(target, owner, entity);
              join = { name: j.name, ownCol: j.otherCol, otherCol: j.ownCol };
            }
          }
        }
        return {
          ...rel,
          fieldName,
          jsonName: camelCase(fieldName),
          owns,
          fkField: `${pascalCase(rel.relationshipName)}ID`,
          fkColumn: owns ? relationColumn(rel) : undefined,
          fkNullable,
          primaryKeyGoType: pkGoType,
          fkGoType: `${fkNullable ? "*" : ""}${pkGoType}`,
          // A key onto a bigint id is a models.BigInt, as the id is: sent as a
          // JSON string, read from a string or a number. The DTO package
          // names the type through the models package.
          bigInt,
          dtoKeyGoType: bigInt ? "models.BigInt" : pkGoType,
          dtoFkGoType: `${fkNullable ? "*" : ""}${bigInt ? "models.BigInt" : pkGoType}`,
          fkTag: owns
            ? gormTag([
                `column:${relationColumn(rel)}`,
                `type:${fkType(target)}`,
                ...(rel.primary ? ["primaryKey"] : []),
                ...(fkNullable ? [] : ["not null"]),
              ])
            : undefined,
          // The child's foreign key field, for OneToMany and the inverse OneToOne.
          foreignKey: `${pascalCase(rel.inverseReferenceName || entity.name)}ID`,
          onDelete: rel.type === "OneToOne" ? "CASCADE" : onDeleteOf(rel),
          join,
          camelReferenceName: camelCase(rel.referenceName || rel.name),
          snakeReferenceName: snakeCase(rel.referenceName || rel.name),
        };
      }
    );
  }

  async generateEntity(
    options: EntityGenerationOptions
  ): Promise<GeneratedFile[]> {
    const { entity, relationships, allEntities, apiType } = options;
    const { name, fields = [] } = entity;

    const columns = this.getGoFieldsForTemplate(fields, entity);
    const primaryKeyType = entity.primaryKeyType || "serial";
    const associations = this.goAssociations(entity, relationships, allEntities);
    const { hasId, suppliesId } = this.goKey(entity, relationships, allEntities);

    const data = {
      name,
      createPrimaryKey: hasId,
      suppliesId,
      primaryKeyType,
      tableName: tableName(entity),
      createdAt: entity.created_at,
      updatedAt: entity.updated_at,
      createdAtType: timestampTypeOf(entity, "created_at"),
      updatedAtType: timestampTypeOf(entity, "updated_at"),
      createdAtNotNull: timestampNullableOf(entity, "created_at") ? "" : "not null;",
      updatedAtNotNull: timestampNullableOf(entity, "updated_at") ? "" : "not null;",
      columns,
      associations,
      importTime:
        Boolean(entity.created_at || entity.updated_at) ||
        columns.some((c: any) => c.goType === "time.Time"),
      importEnums: typeExistsInEntity(entity, "enum") !== -1,
      importPq: typeExistsInEntity(entity, "array") !== -1,
      apiType,
    };

    const content = await this.renderTemplate("./models/model", data);

    return [
      {
        path: `models/${snakeCase(name)}.go`,
        content,
      },
    ];
  }

  async generateController(
    options: ControllerGenerationOptions
  ): Promise<GeneratedFile[]> {
    const { entity, relationships } = options;
    const { name: entityName } = entity;

    const relationshipsForTemplate = getRelationshipForTemplate(
      entityName,
      relationships
    );

    const pluralEntityName = pluralize(entityName);
    const primaryKeyType = entity.primaryKeyType || "serial";

    const data = {
      entityName,
      pluralName: pascalCase(pluralEntityName),
      kebabPluralName: kebabCase(pluralEntityName),
      primaryKeyType,
      primaryKeyGoType: this.getPrimaryKeyGoType(primaryKeyType),
      primaryKeySwaggerType: this.getPrimaryKeySwaggerType(primaryKeyType),
      ...this.goKey(entity, relationships, options.allEntities),
      associations: [...new Set(relationshipsForTemplate)],
      appendOnly: isAppendOnly(entity),
      scope: entityScope(entity, Boolean(options.auth), this.config.relationshipMap ?? {}),
      // A write that names a row the caller cannot read is answered like a scope error.
      references:
        this.goReferences(
          entity,
          this.goAssociations(entity, relationships, options.allEntities),
          options.allEntities,
          options.auth
        ).length > 0,
    };

    const content = await this.renderTemplate("./handlers/handler", data);

    return [
      {
        path: `handlers/${snakeCase(entityName)}.go`,
        content,
      },
    ];
  }

  async generateService(
    options: ServiceGenerationOptions
  ): Promise<GeneratedFile[]> {
    const { entity, relationships, allEntities } = options;
    const { name: entityName, fields = [] } = entity;

    const columns = this.getGoFieldsForTemplate(fields, entity);
    const goRelationships = this.goAssociations(
      entity,
      relationships,
      allEntities
    );
    const nestedParents = goRelationships.filter((r) => r.type === "ManyToOne" && r.cascadeInsert);
    const relationshipMap = options.relationshipMap ?? this.config.relationshipMap ?? {};
    const insertsNestedRow = nestedParents.length > 0 || Object.values(relationshipMap).some((rs) =>
      rs.some((r) => r.type === "ManyToOne" && r.cascadeInsert && r.name === entityName)
    );

    const key = this.goKey(entity, relationships, allEntities);
    const scope = this.goScope(entity, Boolean(options.auth), allEntities);

    const pluralEntityName = pluralize(entityName);
    const primaryKeyType = entity.primaryKeyType || "serial";
    const createdAt = entity.created_at;
    const updatedAt = entity.updated_at;

    const data = {
      entityName,
      pluralName: pascalCase(pluralEntityName),
      route: kebabCase(pluralEntityName),
      primaryKeyType,
      ...key,
      createdAt,
      updatedAt,
      columns,
      appendOnly: isAppendOnly(entity),
      nestedParents,
      insertsNestedRow,
      // Auth entities are for service callers only, so no other entity's
      // response carries one.
      associations: goRelationships.map((r: any) => ({
        ...r,
        hidden: hidesRelation(entityName, r.name, allEntities, options.auth),
        readRoute: options.auth ? kebabCase(pluralize(r.name)) : "",
      })),
      parents: parentLinks(entity, relationships, allEntities, this.config.relationshipMap),
      scope,
      // The scope fields a create cannot store empty. A caller with no tenant
      // scope (an API key, a bypass role) must send them.
      requiredScope: (scope?.fields ?? []).filter(
        ({ field }) =>
          (field === "id" && key.suppliesId) ||
          columns.some((c: any) => c.name === field && c.mustSend) ||
          goRelationships.some(
            (r) => r.owns && !r.fkNullable && !r.cascadeInsert && `${r.camelReferenceName}Id` === field
          )
      ),
      references: this.goReferences(entity, goRelationships, allEntities, options.auth),
    };

    const content = await this.renderTemplate("./services/service", data);

    return [
      {
        path: `services/${snakeCase(entityName)}.go`,
        content,
      },
    ];
  }

  async generateDto(options: DtoGenerationOptions): Promise<GeneratedFile[]> {
    const { entity, relationships, allEntities, apiType } = options;
    const { name: entityName, fields = [] } = entity;
    const scopeFields = new Set(
      entityScope(entity, Boolean(options.auth))?.fields.map((f) => f.field)
    );

    const columns = this.getGoFieldsForTemplate(fields, entity).map((column) => {
      // The service sets a scopeBy column from the caller on create, after this
      // DTO is validated, and refuses a create that still has none (cli#454).
      const scoped = scopeFields.has(column.name);
      return {
        ...column,
        scoped,
        mustSend: column.mustSend && !scoped,
        binding: shorthandBinding(column, entityName),
      };
    });
    const goRelationships = this.goAssociations(
      entity,
      relationships,
      allEntities
    ).map((rel) => ({
      ...rel,
      // The service sets a scopeBy foreign key from the caller on create.
      scoped: scopeFields.has(`${rel.camelReferenceName}Id`),
    }));

    const { hasId, suppliesId } = this.goKey(entity, relationships, allEntities);

    const createdAt = entity.created_at;
    const updatedAt = entity.updated_at;
    const primaryKeyType = entity.primaryKeyType || "serial";

    const data = {
      entityName,
      addDefaultPKProperty: hasId,
      suppliesId,
      // The service sets a scopeBy id from the caller on create.
      idScoped: scopeFields.has("id"),
      primaryKeyType,
      createdAt,
      updatedAt,
      columns,
      appendOnly: isAppendOnly(entity),
      associations: goRelationships,
      apiType: apiType ?? "rest",
      importTime:
        Boolean(createdAt || updatedAt) ||
        columns.some((c: any) => c.goType === "time.Time"),
      importEnums: typeExistsInEntity(entity, "enum") !== -1,
      // models.BigInt, for a bigint id or a key onto one.
      importModels:
        (hasId && primaryKeyType === "bigserial") ||
        goRelationships.some((a: any) => a.owns && a.bigInt),
    };

    const content = await this.renderTemplate("./dto/dto", data);

    return [
      {
        path: `dto/${snakeCase(entityName)}.go`,
        content,
      },
    ];
  }

  async generateModule(
    _options: EntityGenerationOptions
  ): Promise<GeneratedFile[]> {
    // Go doesn't have a module concept like NestJS
    // Route registration is handled in the index module
    return [];
  }

  async generateMigration(
    options: MigrationGenerationOptions
  ): Promise<GeneratedFile[]> {
    const { upSql, downSql, migrationName } = options;

    if (!upSql || upSql.length === 0) {
      return [];
    }

    const timestamp = new Date()
      .toISOString()
      .replace(/[:T-]/g, "")
      .slice(0, 14);
    const name = migrationName || "auto";
    const filename = `${timestamp}_${name}.sql`;

    const upStatements = gooseStatements(upSql);
    const downStatements = gooseStatements(downSql || []);

    const content = `-- +goose Up
${upStatements}

-- +goose Down
${downStatements}
`;

    return [
      {
        path: `migrations/${filename}`,
        content,
      },
    ];
  }

  async generateEnums(
    entities: Entity[],
    _apiType: string
  ): Promise<GeneratedFile[]> {
    if (entities.length === 0) {
      return [];
    }

    const allEnumsFields = entities
      .flatMap((entity) =>
        (entity.fields || []).map((field: Field) => {
          if (field.type === "enum") {
            return {
              ...field,
              name: fieldToEnumType(field.name, entity.name),
              values: (field.values || []).map((value: string) => ({
                value,
                pascalCase: pascalCase(value),
              })),
            };
          }
          return null;
        })
      )
      .filter(Boolean);

    if (allEnumsFields.length === 0) {
      return [];
    }

    const content = await this.renderTemplate("./enums", {
      enums: allEnumsFields,
    });

    return [
      {
        path: "models/enums/enums.go",
        content,
      },
    ];
  }

  async generateIndexModule(
    entities: Entity[],
    apiType: string,
    opts?: { emitEvents?: boolean; http?: boolean; auth?: AuthConfig }
  ): Promise<GeneratedFile[]> {
    // Effective HTTP flag per entity (entity override > top-level default >
    // true). When false we skip the handler + route registration but keep the
    // service and model, matching the handler suppression in generate.ts.
    // See apsoai/cli#95.
    const entitiesData = entities.map((entity) => ({
      name: entity.name,
      camelName: camelCase(entity.name),
      kebabName: kebabCase(entity.name),
      http: entity.http ?? opts?.http ?? true,
    }));

    // apiType "graphql" adds POST /graphql for the entities REST serves (cli#318).
    const graphqlEntities = entities.filter((_e, i) => entitiesData[i].http);
    const graphql = apiType?.toLowerCase() === "graphql" && graphqlEntities.length > 0;

    const content = await this.renderTemplate("./index-module", {
      entities: entitiesData,
      permissions: hasPermissions(entities),
      graphql,
    });

    const modelRefs = entities
      .map((e) => `\t\t&${pascalCase(e.name)}{},`)
      .join("\n");
    const registryContent = `package models

// All returns all registered GORM models.
// This file is auto-generated by the Apso CLI.
func All() []interface{} {
\treturn []interface{}{
${modelRefs}
\t}
}
`;

    return [
      {
        path: "routes/routes.go",
        content,
      },
      ...(graphql
        ? [
            {
              path: "gqlapi/schema.go",
              content: await this.renderTemplate("./graphql/schema", {
                entities: graphqlEntities.map((e) => this.graphqlEntity(e, entities, opts?.auth)),
              }),
            },
          ]
        : []),
      {
        path: "models/registry.go",
        content: registryContent,
      },
      {
        path: "models/bigint.go",
        content: await this.renderTemplate("./models/bigint", {}),
      },
      {
        path: "models/schema.go",
        content: await this.renderTemplate("./models/schema", this.schemaData(entities)),
      },
    ];
  }

  /**
   * The GraphQL checks of validateConfig: a warning when no entity is
   * exposed (no /graphql route is written), and the name errors.
   * @param {GeneratorConfig} config - The configuration validateConfig checks
   * @param {string[]} errors - The errors, added to
   * @param {string[]} warnings - The warnings, added to
   * @returns {void}
   */
  private validateGraphql(config: GeneratorConfig, errors: string[], warnings: string[]): void {
    if (!config.entities.some((e) => e.http ?? config.http ?? true))
      warnings.push(
        'GraphQL has no entity to serve: every entity has "http": false, so apso generate writes no /graphql route.'
      );
    errors.push(...graphqlNameErrors(config.entities, config.http, (e) => this.graphqlShape(e, config)));
  }

  /**
   * Whether the GraphQL schema of an entity has a create input and an update
   * mutation, as the template writes them. An entity this cannot read (a
   * schema another check refuses) counts as having both.
   * @param {Entity} entity - The entity
   * @param {GeneratorConfig} config - The configuration validateConfig checks
   * @returns {GraphqlShape} The shape
   */
  private graphqlShape(entity: Entity, config: GeneratorConfig): GraphqlShape {
    try {
      const e = this.graphqlEntity(entity, config.entities, config.auth, config.relationshipMap);
      return { create: e.createFields.length > 0, update: e.updateFields.length > 0, appendOnly: e.appendOnly };
    } catch {
      return { create: true, update: true };
    }
  }

  /**
   * One entity of the GraphQL schema: its names, its route for the access
   * check, how its key is read, and its fields. The object type has the
   * columns and the foreign key ids only, never a relation (cli#318), and the
   * inputs have the fields of the create and update DTOs.
   * @param {Entity} entity - The entity
   * @param {Entity[]} allEntities - Every entity in .apsorc
   * @param {AuthConfig} auth - The auth block, if any
   * @param {RelationshipMap} relationshipMap - The relationships; the generator's own by default
   * @returns {object} The template data
   */
  private graphqlEntity(
    entity: Entity,
    allEntities: Entity[],
    auth?: AuthConfig,
    relationshipMap = this.config.relationshipMap
  ) {
    const relationships = (relationshipMap ?? {})[entity.name] || [];
    const appendOnly = isAppendOnly(entity);
    const columns = this.getGoFieldsForTemplate(entity.fields ?? [], entity);
    const owned = this.goAssociations(entity, relationships, allEntities).filter((a) => a.owns);
    const { ownKey, key, hasId, suppliesId } = this.goKey(entity, relationships, allEntities);
    // The service sets a scopeBy column or foreign key from the caller, so a create need
    // not send it (decision 15).
    const scoped = new Set(entityScope(entity, Boolean(auth))?.fields.map((f) => f.field));
    const createColumns = columns.filter((c: any) => !c.generated);
    const updateColumns = createColumns.filter((c: any) => !c.primary);
    const updateKeys = owned.filter((a) => !a.primary);
    const [list, one] = graphqlNames(entity.name).queries;
    const primaryKeyType = entity.primaryKeyType || "serial";
    return {
      name: entity.name,
      camelName: camelCase(entity.name),
      route: kebabCase(pluralize(entity.name)),
      list,
      one,
      ownKey,
      // The default key is one "id" argument; an own key has one per column.
      key: ownKey
        ? key.map((k: any) => ({ name: k.name, parse: k.parse, parseArgs: k.parseArgs }))
        : [{ name: "id" }],
      idBits: ["uuid", "text"].includes(primaryKeyType) ? 0 : primaryKeyType === "bigserial" ? 63 : 32,
      fields: [
        ...(hasId ? [{ name: "id", type: "graphql.NewNonNull(graphql.ID)" }] : []),
        ...columns.map((c: any) => ({ name: c.name, type: graphqlColumnType(c) })),
        ...(entity.created_at ? [{ name: "createdAt", type: "graphql.String" }] : []),
        ...(entity.updated_at ? [{ name: "updatedAt", type: "graphql.String" }] : []),
        ...owned.map((a) => ({ name: `${a.camelReferenceName}Id`, type: graphqlKeyType(a) })),
      ],
      createFields: [
        ...(suppliesId ? [{ name: "id", type: graphqlNonNull("graphql.String", !scoped.has("id")) }] : []),
        ...createColumns.map((c: any) => ({
          name: c.name,
          type: graphqlNonNull(graphqlColumnType(c), Boolean(c.mustSend) && !scoped.has(c.name)),
        })),
        ...owned.map((a) => {
          const name = `${a.camelReferenceName}Id`;
          return { name, type: graphqlNonNull(graphqlKeyType(a), !a.fkNullable && !scoped.has(name)) };
        }),
      ],
      createNumeric: graphqlNumeric(createColumns),
      appendOnly,
      updateFields: appendOnly ? [] : [
        ...updateColumns.map((c: any) => ({ name: c.name, type: graphqlColumnType(c) })),
        ...updateKeys.map((a) => ({ name: `${a.camelReferenceName}Id`, type: graphqlKeyType(a) })),
      ],
      updateNumeric: graphqlNumeric(updateColumns),
    };
  }

  /**
   * DATABASE_SYNC's statements (the DDL writer's, creating only what is
   * missing) and the join table columns gorm must be told about.
   */
  private schemaData(entities: Entity[]) {
    const relationshipMap = this.config.relationshipMap ?? {};
    const legacy: LegacyName[] = [];
    const joinColumns = new Map<string, string>();
    for (const entity of entities) {
      const table = tableName(entity);
      // Older Go models let gorm name columns: snake_case of the Go field.
      const renames: [string, string][] = (entity.fields ?? []).map((f) => [
        snakeCase(f.name),
        f.name,
      ]);
      for (const a of this.goAssociations(
        entity,
        relationshipMap[entity.name] || [],
        entities
      )) {
        if (a.owns) renames.push([`${snakeCase(a.relationshipName)}_id`, a.fkColumn]);
        if (a.join)
          for (const c of [a.join.ownCol, a.join.otherCol])
            joinColumns.set(c.charAt(0).toUpperCase() + c.slice(1), c);
      }
      for (const [from, to] of renames)
        if (from !== to) legacy.push(legacyColumn(table, from, to));
    }
    return {
      statements: syncStatements({ entities, relationshipMap }, legacy).map(
        (sql) => JSON.stringify(sql)
      ),
      joinColumns: [...joinColumns].map(([k, v]) => [
        JSON.stringify(k),
        JSON.stringify(v),
      ]),
    };
  }

  /**
   * Emits a schema-derived manifest of the entities that opted in to
   * domain-event emission (`.apsorc` `emitEvents`), mirroring the TypeScript
   * generator. See apsoai/cli#82.
   *
   * Per the Apso Distribution Model the domain-event engine (the transactional
   * GORM hook/callback, mapper, relay, delivery) is NOT generated here; it
   * ships as a versioned library wired by the `domain-events` skill. The CLI's
   * only job is to declare WHICH entities participate, via a single generated
   * file: `events/event_emitting_entities.go`.
   *
   * Returns an empty array when no entity is opted in.
   *
   * Resolution mirrors TS: `entity.emitEvents ?? <top-level emitEvents> ?? false`.
   */
  async generateDomainEvents(
    entities: Entity[],
    _apiType?: string,
    opts?: { emitEvents?: boolean }
  ): Promise<GeneratedFile[]> {
    const emittingEntities = getEventEmittingEntities(
      entities,
      opts?.emitEvents
    );

    if (emittingEntities.length === 0) {
      return [];
    }

    const content = await this.renderTemplate(
      "./events/event-emitting-entities",
      {
        emittingEntities: emittingEntities.map((entity) => ({
          name: entity.name,
        })),
      }
    );

    return [
      {
        path: "events/event_emitting_entities.go",
        content,
      },
    ];
  }

  /**
   * Scope data for a Go service: each direct scopeBy field's struct field and
   * column (the .apsorc name, as the DDL writer names it). A field declared on the entity is
   * pascalCase; a relation's foreign key (organizationId) is OrganizationID.
   * A path through a parent (task.workspaceId) carries the foreign key the
   * service reads from a write, to check the parent is the caller's.
   */
  private goScope(entity: Entity, hasAuth: boolean, allEntities: Entity[]) {
    const scope = entityScope(entity, hasAuth, this.config.relationshipMap ?? {});
    if (!scope) return;
    const declared = new Set((entity.fields ?? []).map((f) => f.name));
    const goField = (field: string) => {
      if (field === "id" && !declared.has(field)) return "ID"; // the generated id
      return declared.has(field) || !field.endsWith("Id")
        ? pascalCase(field)
        : `${pascalCase(field.slice(0, -2))}ID`;
    };
    return {
      ...scope,
      fields: scope.fields.map((f) => ({ ...f, goField: goField(f.field), column: f.field })),
      nested: goNestedScopes(scope.nested, allEntities).map((n) => ({
        ...n,
        goField: goField(n.column),
      })),
    };
  }

  /**
   * The foreign keys of an entity that a write must check: those onto
   * tenant-scoped entities, with the Go field and column of each.
   */
  private goReferences(
    entity: Entity,
    associations: any[],
    allEntities: Entity[],
    auth?: AuthConfig
  ): { target: string; goField: string; column: string }[] {
    const owned = associations.filter((a) => a.owns);
    const scoped = scopedReferences(
      entity,
      owned.map((a) => [`${a.camelReferenceName}Id`, a.name]),
      relationScopes(allEntities, this.config.relationshipMap, Boolean(auth))
    );
    return owned
      .filter((a) => scoped[`${a.camelReferenceName}Id`])
      .map((a) => ({ target: a.name, goField: a.fkField, column: a.fkColumn }));
  }

  /**
   * The MCP tools of every entity that opts in. Gin has no OpenAPI document at
   * run time, so each tool's input schema is written from .apsorc here, from
   * the same columns and foreign keys as the DTOs.
   */
  private goMcpTools(
    entities: Entity[],
    auth: AuthConfig | undefined,
    relationshipMap: RelationshipMap
  ) {
    const body = (entity: Entity, create: boolean): Record<string, unknown> => {
      const scoped = new Set(entityScope(entity, true)?.fields.map((f) => f.field));
      const properties: Record<string, unknown> = {};
      const required: string[] = [];
      const allOf: Record<string, unknown>[] = [];
      for (const c of this.getGoFieldsForTemplate(entity.fields ?? [], entity) as any[]) {
        properties[c.name] =
          c.type === "enum" && Array.isArray(c.values)
            ? { type: "string", enum: c.values }
            : jsonType(c.goType);
        if (create && c.mustSend && !scoped.has(c.name)) required.push(c.name);
      }
      for (const a of this.goAssociations(entity, relationshipMap[entity.name] || [], entities)) {
        if (!a.owns) continue;
        const name = `${a.camelReferenceName}Id`;
        properties[name] = a.bigInt
          ? { type: "string", pattern: "^[0-9]+$" }
          : jsonType(a.fkGoType.replace(/^\*/, ""));
        if (create && a.cascadeInsert) {
          const parent = entities.find((e) => e.name === a.name)!;
          properties[a.jsonName] = body(parent, true);
          const choices = [{ required: [name] }, { required: [a.jsonName] }];
          allOf.push({ oneOf: a.fkNullable ? [...choices, { not: { anyOf: choices } }] : choices });
        } else if (create && !a.fkNullable && !scoped.has(name)) required.push(name);
      }
      const { suppliesId } = this.goKey(
        entity,
        relationshipMap[entity.name] || [],
        entities
      );
      if (suppliesId) {
        properties.id = entity.primaryKeyType === "text" ? { type: "string" } : { type: "string", format: "uuid" };
        // A scopeBy id is set from the caller.
        if (create && !scoped.has("id")) required.push("id");
      }
      return { type: "object", properties, required, ...(allOf.length > 0 && { allOf }) };
    };
    return entities.flatMap((entity) => {
      const { mcp, mcpName, mcpPluralName } = mcpToolNames(entity, auth);
      if (mcp.length === 0) return [];
      const { key, keyPath, byKey } = this.goKey(entity, relationshipMap[entity.name] || [], entities);
      // One argument per key column, named as the path segment is.
      const keyProps = Object.fromEntries(key.map((k) => [k.name, k.json]));
      const keyNames = key.map((k) => k.name);
      const plural = pluralize(entity.name);
      const path = `/${kebabCase(plural)}`;
      const one = `${path}${keyPath}`;
      const tool = (
        op: string,
        name: string,
        method: string,
        toolPath: string,
        description: string,
        toolSchema: string,
        query?: string[]
      ) =>
        mcp.includes(op as any)
          ? [{ name, method, path: toolPath, description, schema: toolSchema, query }]
          : [];
      const columns = [
        ...keyNames,
        ...(entity.fields ?? []).map((field) => field.name),
        ...this.goAssociations(entity, relationshipMap[entity.name] ?? [], entities)
          .filter((assoc) => assoc.owns).map((assoc) => assoc.fkColumn),
        ...(entity.created_at ? ["created_at"] : []),
        ...(entity.updated_at ? ["updated_at"] : []),
      ];
      const postgrestOptions = {
        select: { type: "string", description: "Columns or embeds, such as id,posts(title)" },
        order: { type: "string", description: "Column order, such as id.desc" },
        limit: { type: "integer", description: "Row limit, at most 200" },
        offset: { type: "integer", description: "Rows to skip" },
        or: { type: "string", description: "OR group, such as (id.eq.1,id.eq.2)" },
        and: { type: "string", description: "AND group, such as (id.gt.1,id.lt.5)" },
        embedded: { type: "object", additionalProperties: { type: "string" }, description: "Filters on embeds, such as posts.title=eq.News" },
      };
      const listProperties = {
        ...Object.fromEntries(columns.map((column) => [column, { type: "string", description: "PostgREST filter (op.value)" }])),
        ...postgrestOptions,
      };
      return [
        ...tool("read", `list_${mcpPluralName}`, "GET", path, `List ${plural} with PostgREST column filters (op.value), select, order, limit, offset, and or/and groups.`, goToolSchema(listProperties, []), Object.keys(listProperties)),
        ...tool("read", `get_${mcpName}`, "GET", one, `Get one ${entity.name} by ${byKey}.`, goToolSchema(keyProps, keyNames)),
        ...tool("create", `create_${mcpName}`, "POST", path, `Create a ${entity.name}.`, goToolSchema({ body: body(entity, true) }, ["body"])),
        ...tool("update", `update_${mcpName}`, "PATCH", one, `Update fields of one ${entity.name} by ${byKey}.`, goToolSchema({ ...keyProps, body: body(entity, false) }, [...keyNames, "body"])),
        ...tool("delete", `delete_${mcpName}`, "DELETE", one, `Delete one ${entity.name} by ${byKey}. This cannot be undone.`, goToolSchema(keyProps, keyNames)),
      ];
    });
  }

  async generateGuards(
    entities: Entity[],
    auth?: AuthConfig,
    relationshipMap: RelationshipMap = this.config.relationshipMap ?? {}
  ): Promise<GeneratedFile[]> {
    const tools = this.goMcpTools(entities, auth, relationshipMap ?? {});
    const buckets = hostedStorageBuckets(auth, this.config.storage);
    // Fails on a grants entity that would be an escalation path.
    const permissions = getPermissionConfig(entities, relationshipMap, auth);
    if (permissions && !auth)
      throw Object.assign(new Error(
        "permissions in .apsorc need an auth block: roles come from the signed-in caller"
      ), { userError: true });
    // The API key check is part of every service; auth adds user sign-in.
    // One entry per trusted issuer; undefined when there is no sign-in.
    const jwt = resolveJwtProviders(auth, "go");
    const data = {
      jwt: jwt.length > 0 ? jwt : undefined,
      clerk: jwt[0]?.provider === "clerk",
      mcp: tools.length > 0 || buckets.length > 0,
      // Routes only a service caller reaches (sessions, accounts, ...).
      authRoutes: authEntityNames(entities, auth).map((name) =>
        kebabCase(pluralize(name))
      ),
      relationScopes: relationScopes(entities, relationshipMap, Boolean(auth)) ?? {},
      tables: Object.fromEntries(entities.map((e) => [e.name, tableName(e)])),
      // Each entity's scopeBy paths through a parent, as tables and columns.
      nestedScopes: Object.fromEntries(
        entities.map((e) => [
          e.name,
          auth ? goNestedScopes(nestedScopes(e, relationshipMap), entities) : [],
        ])
      ),
    };
    const content = await this.renderTemplate("./middleware/auth", data);
    const files: GeneratedFile[] = [
      { path: "middleware/auth.go", content },
      {
        path: "middleware/request_log.go",
        content: await this.renderTemplate("./middleware/request-log", {}),
      },
    ];
    if (Object.values(relationshipMap).some((rs) => rs.some((r) => r.cascadeInsert))) {
      files.push({
        path: "services/cascade.go",
        content: await this.renderTemplate("./services/cascade", {}),
      });
    }
    if (permissions) {
      // Go routes are kebab-case (/role-permissions); the rules are the same.
      const rulesOf = (name: string) =>
        permissions.routes[pluralize(name).toLowerCase()] ?? {};
      const grants = permissions.grants && {
        ...permissions.grants,
        table: tableName(entities.find((e) => e.name === permissions.grants!.entity)!),
      };
      files.push({
        path: "middleware/permission.go",
        content: await this.renderTemplate("./middleware/permission", {
          clerk: data.clerk,
          routes: entities
            .filter((e) => e.permissions)
            .map((e) => ({
              path: kebabCase(pluralize(e.name)),
              rules: Object.entries(rulesOf(e.name)).map(([op, rule]) => ({ op, ...rule })),
            })),
          joins: Object.entries(permissions.joins).map(([name, rules]) => ({ name, rules })),
          grants,
        }),
      });
    }
    // The MCP addresses; cmd/main.go mounts them (see ensureGoMcpWiring).
    // The external one, /mcp, is served when there is an issuer to sign in
    // with; /mcp/internal takes the API key.
    if (data.mcp)
      files.push({
        path: "routes/mcp.go",
        content: await this.renderTemplate("./mcp", {
          tools,
          storage: buckets.length > 0,
          // The same variables auth.go reads: AUTH_JWT_ISSUER, then _2 and so on.
          issuers: jwt.map((p, i) => ({
            env: `AUTH_JWT_ISSUER${i === 0 ? "" : `_${i + 1}`}`,
            issuer: p.issuer,
          })),
        }),
      });
    // The file tools of the storage buckets, for signed-in users on /mcp.
    if (buckets.length > 0)
      files.push({
        path: "routes/storage.go",
        content: await this.renderTemplate("./storage", {
          buckets,
          tenantRequired: entities.some((entity) => entity.scopeBy),
        }),
      });
    const scopedEntities = auth ? entities
      .filter((entity) => entityScope(entity, true, relationshipMap))
      .map((entity) => ({
        name: entity.name,
        keys: this.goKey(entity, relationshipMap[entity.name] ?? [], entities).key.map((key) => key.name),
      })) : [];
    if (scopedEntities.length > 0) {
      files.push(
        {
          path: "services/scope.go",
          content: await this.renderTemplate("./services/scope", {}),
        },
        {
          path: "handlers/scope.go",
          content: await this.renderTemplate("./handlers/scope", { scopedEntities }),
        }
      );
    }
    return files;
  }

  async generateQueryUtils(
    _entities: Entity[],
    _apiType: string
  ): Promise<GeneratedFile[]> {
    const typesContent = await this.renderTemplate("./utils/types", {});
    const queryContent = await this.renderTemplate("./utils/query", {});

    return [
      { path: "utils/types.go", content: typesContent },
      { path: "utils/query.go", content: queryContent },
    ];
  }
}
