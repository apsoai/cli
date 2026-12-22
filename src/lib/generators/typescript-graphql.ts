import pluralize from "pluralize";
import { ComputedField, Entity, RelationshipMap } from "../types";
import { getScopedEntities, toRouteName } from "../guards";
import { keyFieldsOf } from "../verify/crud-plan";

/**
 * The names @ptc-org/nestjs-query-graphql gives an entity's operations when
 * its DTO is @ObjectType('<Entity>') (getDTONames in that library): the
 * entity name with its first letter upper case, and its plural.
 *
 * @param {string} entityName - The entity name from .apsorc.
 * @returns {object} The base name, its lower-case-first form and both plurals.
 */
export function graphqlNames(entityName: string): {
  baseName: string;
  baseNameLower: string;
  pluralBaseNameLower: string;
} {
  const baseName = entityName.charAt(0).toUpperCase() + entityName.slice(1);
  const baseNameLower = baseName.charAt(0).toLowerCase() + baseName.slice(1);
  return { baseName, baseNameLower, pluralBaseNameLower: pluralize.plural(baseNameLower) };
}

/** One GraphQL root field and what the guards check it as. */
export interface GraphqlOperation {
  /** The entity's route name, the key of ENTITY_SCOPES and ENTITY_PERMISSIONS (projects). */
  route: string;
  operation: "read" | "create" | "update" | "delete";
  /** True for the list query. */
  many: boolean;
  /** create only: the field of the input that holds the row (project). */
  input?: string;
}

/**
 * Every GraphQL root field the generated resolvers serve, by field name: the
 * read query for one row and for a list, and the create, update and delete
 * mutations for one row. The permission and scope guards read only this map.
 *
 * @param {Entity[]} entities - The entities that get resolvers.
 * @returns {Record<string, GraphqlOperation>} The operations by field name.
 */
export function graphqlOperations(entities: Entity[]): Record<string, GraphqlOperation> {
  const operations: Record<string, GraphqlOperation> = {};
  for (const entity of entities) {
    const route = toRouteName(entity.name);
    const { baseName, baseNameLower, pluralBaseNameLower } = graphqlNames(entity.name);
    operations[baseNameLower] = { route, operation: "read", many: false };
    operations[pluralBaseNameLower] = { route, operation: "read", many: true };
    operations[`createOne${baseName}`] = { route, operation: "create", many: false, input: baseNameLower };
    operations[`updateOne${baseName}`] = { route, operation: "update", many: false };
    operations[`deleteOne${baseName}`] = { route, operation: "delete", many: false };
  }
  return operations;
}

/** Type names the GraphQL schema of a nestjs-query service already uses. */
const RESERVED_TYPE_NAMES = new Set([
  "Query",
  "Mutation",
  "Subscription",
  "PageInfo",
  "ConnectionCursor",
  "SortDirection",
  "SortNulls",
  "JSON",
  "DateTime",
]);

// nestjs-query uses these keys for filter groups.
const RESERVED_FILTER_NAMES = new Set(["and", "or"]);

/**
 * The reasons a TypeScript GraphQL schema cannot be built for these entities.
 *
 * @param {Entity[]} entities - The entities that get resolvers.
 * @param {RelationshipMap} relationshipMap - The parsed relationships.
 * @returns {string[]} One message per problem.
 */
export function graphqlSchemaErrors(entities: Entity[], relationshipMap?: RelationshipMap): string[] {
  const errors: string[] = [];
  const seen = new Map<string, string>();
  for (const entity of entities) {
    const { baseName, baseNameLower, pluralBaseNameLower } = graphqlNames(entity.name);
    if (RESERVED_TYPE_NAMES.has(baseName))
      errors.push(`Entity '${entity.name}': GraphQL already has a type named ${baseName}. Rename the entity to use apiType graphql.`);
    if (baseNameLower === pluralBaseNameLower)
      errors.push(
        `Entity '${entity.name}': its singular and plural names are both "${baseNameLower}", so the GraphQL query for one row and the query for a list would have the same name. Rename the entity to use apiType graphql.`
      );
    for (const field of Object.keys(graphqlOperations([entity]))) {
      const other = seen.get(field);
      if (other && other !== entity.name)
        errors.push(`Entities '${other}' and '${entity.name}' both get the GraphQL field "${field}". Rename one to use apiType graphql.`);
      seen.set(field, entity.name);
    }
    const primary = keyFieldsOf(entity, relationshipMap ?? {});
    if (primary.length > 1)
      errors.push(
        `Entity '${entity.name}': a GraphQL service addresses a row by one id, and ${entity.name} has a composite primary key (${primary.join(", ")}). Use apiType rest for it.`
      );
  }
  for (const entity of getScopedEntities(entities, relationshipMap)) {
    for (const scope of entity.scopes) {
      const field = scope.direct ? scope.field : scope.fkField;
      if (field && RESERVED_FILTER_NAMES.has(field)) {
        errors.push(`${entity.name}.scopeBy: GraphQL reserves filter name "${field}". Rename the scope field or use apiType rest.`);
      }
    }
  }
  return errors;
}

/** The GraphQL type and the TypeScript type of one column. */
export interface GraphqlColumnType {
  /** The type function's return value: String, Int, Float, Boolean, GraphQLISODateTime, GraphQLJSON, enums.X or [String]. */
  graphql: string;
  ts: string;
  /** A filter can compare it: false for JSON and array columns. */
  filterable: boolean;
}

const INT_TYPES = new Set(["integer", "int", "smallint", "serial", "smallserial"]);
const FLOAT_TYPES = new Set(["float", "float8", "real", "double", "decimal", "numeric"]);
const DATE_TIME_TYPES = new Set(["timestamp", "timestamptz", "datetime"]);
const SCALAR_TYPES: Record<string, string> = { number: "Float", boolean: "Boolean", string: "String" };

/**
 * The GraphQL type of a column, from its .apsorc type.
 *
 * @param {ComputedField} column - A column as getFieldForTemplate returns it.
 * @returns {GraphqlColumnType} Its GraphQL and TypeScript types.
 */
export function graphqlColumnType(column: ComputedField): GraphqlColumnType {
  const type = String(column.type);
  if (type === "enum") return { graphql: `enums.${column.dataType}`, ts: `enums.${column.dataType}`, filterable: true };
  if (type === "boolean") return { graphql: "Boolean", ts: "boolean", filterable: true };
  if (INT_TYPES.has(type)) return { graphql: "Int", ts: "number", filterable: true };
  if (FLOAT_TYPES.has(type)) return { graphql: "Float", ts: "number", filterable: true };
  if (DATE_TIME_TYPES.has(type)) return { graphql: "GraphQLISODateTime", ts: "Date", filterable: true };
  if (type === "array") {
    const element = SCALAR_TYPES[column.dataType.replace(/\[]$/, "")] ?? "GraphQLJSON";
    return { graphql: `[${element}]`, ts: column.dataType, filterable: false };
  }
  if (column.dataType === "string") return { graphql: "String", ts: "string", filterable: true };
  return { graphql: "GraphQLJSON", ts: "any", filterable: false };
}


// GraphQL reserves true, false and null as value literals.
const RESERVED_ENUM_NAMES = new Set(["true", "false", "null"]);

export function graphqlEnumMembers(values: string[]): { name: string; value: string }[] {
  const bases = values.map((value) => {
    const base = value.toLowerCase().replace(/[^\da-z]+/g, "_").replace(/_$/, "").replace(/^(\d)/, "_$1") || "value";
    return RESERVED_ENUM_NAMES.has(base) ? `_${base}` : base;
  });
  const reserved = new Set(bases);
  const used = new Set<string>();
  return values.map((value, index) => {
    const base = bases[index];
    let name = base;
    if (used.has(name)) {
      let suffix = 2;
      do {
        name = `${base}_${suffix}`;
        suffix++;
      } while (used.has(name) || reserved.has(name));
    }
    used.add(name);
    return { name, value };
  });
}
