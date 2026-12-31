import { encryptionErrors } from "../field-encryption";
import { validShorthands } from "../field-shorthands";
import * as fs from "fs";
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
  resolveJwtProviders,
  Field,
  ComputedField,
  Relationship,
  RelationshipMap,
} from "../types";
import {
  arrayElementType,
  getFieldForTemplate,
  typeExistsInEntity,
  fieldToEnumType,
} from "../utils/field";
import {
  cascadeInsertErrors,
  getRelationshipForTemplate,
  getRelationshipIdField,
  getRelationshipsForImport,
  joinColumnErrors,
} from "../utils/relationships";
import { camelCase } from "../utils/casing";
import { hostedStorageBuckets, STORAGE_TOOL_NAMES } from "../hosted-storage";
import { getEventEmittingEntities } from "../events";
import {
  authEntityRoutes,
  authEntityNames,
  appendOnlyErrors,
  hidesRelation,
  entityScope,
  getPermissionConfig,
  hasPermissions,
  mcpToolNames,
  nestedScopes,
  relationScopes,
  idScopeErrors,
  removedScopeOptionErrors,
  scopeFieldErrors,
  isAppendOnly,
  scopedReferences,
  toRouteName,
} from "../guards";
import { pyString } from "../ddl/migration-file";
import {
  columnSpec,
  enumTypeName,
  joinTableOf,
  pkColumn,
  relationColumn,
  ModelColumn,
  ModelConstraint,
  schemaModel,
  tableName,
} from "../ddl";
import { legacyGuardSql, legacyTable, legacyType, LegacyName } from "../ddl/sync";
import { hasOwnKey, keyColumns, parentLinks, suppliesOwnId } from "./key";
import pluralize from "pluralize";

// Postgres array element type -> [SQLAlchemy column type, Python type]. The
// column type must give the same Postgres type the DDL writer does.
const arrayElementTypes: Record<string, [string, string]> = {
  text: ["Text", "str"],
  varchar: ["String", "str"],
  uuid: ["PGUUID(as_uuid=True)", "UUID"],
  integer: ["Integer", "int"],
  int: ["Integer", "int"],
  int4: ["Integer", "int"],
  smallint: ["SmallInteger", "int"],
  bigint: ["BigInteger", "int"],
  numeric: ["Numeric", "Decimal"],
  decimal: ["Numeric", "Decimal"],
  real: ["REAL", "float"],
  float: ["Float", "float"],
  float8: ["Float", "float"],
  "double precision": ["Float", "float"],
  boolean: ["Boolean", "bool"],
  bool: ["Boolean", "bool"],
  date: ["Date", "date"],
  timestamp: ["DateTime", "datetime"],
  timestamptz: ["DateTime(timezone=True)", "datetime"],
};

/* Pydantic request annotation, leaving response and database types unchanged. */
function shorthandAnnotation(field: Field) {
  const rules = validShorthands(field);
  if (!rules) return;
  const types: Record<string, string> = { integer: "int", float: "float", decimal: "Decimal", numeric: "Decimal" };
  const type = rules.values
    ? `Literal[${rules.values.map((value) => JSON.stringify(value)).join(", ")}]`
    : types[field.type] || "str";
  const bounds = [];
  if (rules.min !== undefined) bounds.push(`ge=${rules.min}`);
  if (rules.max !== undefined) bounds.push(`le=${rules.max}`);
  if (rules.minLength !== undefined) bounds.push(`min_length=${rules.minLength}`);
  const limit = ["varchar", "string"].includes(field.type) ? field.length ?? 255 : Number.POSITIVE_INFINITY;
  const max = Math.min(limit, rules.maxLength ?? Number.POSITIVE_INFINITY);
  if (Number.isFinite(max)) bounds.push(`max_length=${max}`);
  return bounds.length > 0 ? `Annotated[${type}, Field(${bounds.join(", ")})]` : type;
}

// Field type -> Pydantic schema template, where the type has none of its own.
const schemaTemplates: Record<string, string> = {
  char: "varchar",
  bigint: "integer",
  smallint: "integer",
  double: "float",
  "json-plain": "json",
};

// DDL column type -> [SQLAlchemy type, Python type]; the SQLAlchemy type
// creates that same Postgres type.
const saTypes: Record<string, [string, string]> = {
  text: ["Text", "str"],
  integer: ["Integer", "int"],
  bigint: ["BigInteger", "int"],
  smallint: ["SmallInteger", "int"],
  numeric: ["Numeric()", "Decimal"],
  "double precision": ["DOUBLE_PRECISION", "float"],
  boolean: ["Boolean", "bool"],
  uuid: ["PGUUID(as_uuid=True)", "UUID"],
  date: ["Date", "date"],
  TIMESTAMP: ["DateTime", "datetime"],
  "TIMESTAMP WITH TIME ZONE": ["DateTime(timezone=True)", "datetime"],
  jsonb: ["JSONB", "dict"],
  json: ["JSON", "dict"],
};

function saType(type: string): [string, string] {
  const sized = type.match(/^(character varying|character|numeric)\((\d+)(?:,(\d+))?\)$/);
  if (sized) {
    const [, kind, a, b] = sized;
    if (kind === "numeric") return [`Numeric(${a}, ${b})`, "Decimal"];
    return [`${kind === "character" ? "CHAR" : "String"}(${a})`, "str"];
  }
  if (type.endsWith("[]")) {
    const element = arrayElementTypes[type.slice(0, -2).toLowerCase()];
    if (!element)
      throw new Error(
        `The Python generator does not support ${type} columns. Use one of: ${Object.keys(arrayElementTypes).join(", ")}.`
      );
    return [`ARRAY(${element[0]})`, `List[${element[1]}]`];
  }
  const known = saTypes[type];
  if (!known) throw new Error(`The Python generator does not support ${type} columns.`);
  return known;
}

const withArrayTypes = <T extends Field>(columns: T[], entityName: string) =>
  columns.map((c) => {
    if (c.type !== "array") return c;
    const element = arrayElementType(c);
    const types = arrayElementTypes[element.toLowerCase()];
    if (!types)
      throw new Error(
        `Field ${entityName}.${c.name} has elementType "${element}", which the Python generator does not support. Use one of: ${Object.keys(arrayElementTypes).join(", ")}.`
      );
    return { ...c, arrayColumnType: types[0], arrayItemType: types[1] };
  });

/**
 * A bigserial id, and a foreign key onto a bigint key, is BIGINT in the
 * database and a str in Python (models/types.py), so the API sends it as a
 * JSON string the way the TypeScript services do.
 */
const BIG_INT_ID: [string, string] = ["BigIntString", "str"];
const bigIntId = (c: ModelColumn, fk?: ModelConstraint) =>
  c.type === "bigint" && Boolean(c.serial || fk);

/**
 * The type of the one "id" path segment. A bigint id is a string of digits,
 * as responses send it, so an MCP client can pass back the id it read.
 */
/**
 * A regular expression for the whole numbers 0 to `max`, so a bigint given as
 * a string of digits is refused with 422 when it does not fit, instead of
 * failing in the database with 500.
 */
export function digitsUpTo(max: string): string {
  // Fewer digits than max, then each way to stay at or below it digit by digit.
  const parts = [`[0-9]{1,${max.length - 1}}`];
  for (let i = 0; i < max.length; i += 1) {
    const d = Number(max[i]);
    const rest = max.length - i - 1;
    if (d > 0) parts.push(`${max.slice(0, i)}[0-${d - 1}]${rest ? `[0-9]{${rest}}` : ""}`);
  }
  parts.push(max);
  return `^(?:${parts.join("|")})$`;
}

/** Whole numbers that fit a Postgres bigint, as a JSON string or a path segment. */
export const BIGINT_PATTERN = digitsUpTo("9223372036854775807");

/** The range of a Postgres integer column, for a path segment that holds one. */
const INT_RANGE: Record<string, [string, string]> = {
  smallint: ["-32768", "32767"],
  integer: ["-2147483648", "2147483647"],
  bigint: ["-9223372036854775808", "9223372036854775807"],
};

const idParamType = (c: ModelColumn) =>
  c.type === "uuid" || c.type === "text"
    ? "str"
    : c.type === "bigint"
    ? `Annotated[str, Path(pattern=${JSON.stringify(BIGINT_PATTERN)})]`
    : "Annotated[int, Path(ge=1, le=2147483647)]";

/**
 * @param {ModelColumn} c The key column.
 * @returns {object} The Python type and integer range for a custom route key.
 */
function scopedKey(c: ModelColumn): {
  name: string;
  type: string;
  range?: [string, string];
} {
  const type = /^uuid/i.test(c.type) ? "UUID" : pyKeyType(c);
  return type === "int"
    ? { name: c.name, type, range: INT_RANGE[c.type] ?? INT_RANGE.integer }
    : { name: c.name, type };
}

/** The Python type a path segment of a key column is parsed to. */
function pyKeyType(c: ModelColumn): string {
  try {
    return saType(c.type)[1];
  } catch {
    // An enum or another type with no Python counterpart: Postgres casts the text.
    return "str";
  }
}

/** Pydantic schema template -> the Python type of the GraphQL field (Strawberry maps it to a GraphQL type). */
const GRAPHQL_TYPES: Record<string, string> = {
  text: "str",
  varchar: "str",
  string: "str",
  integer: "int",
  float: "float",
  decimal: "Decimal",
  numeric: "Decimal",
  boolean: "bool",
  date: "date",
  datetime: "datetime",
  timestamp: "datetime",
  timestamptz: "datetime",
  json: "JSON",
  jsonb: "JSON",
  uuid: "UUID",
};

/** A foreign key's Pydantic type (fkIn, fkOut) -> its GraphQL field type. A key onto a bigint id is a string, as REST sends it. */
const GRAPHQL_KEY_TYPES: Record<string, string> = { UUID: "UUID", BigIntKey: "str", str: "str", int: "int" };

/**
 * The Python type of the GraphQL field for one column of an entity's Pydantic
 * schema. GraphQL Int is 32 bits, so a bigint column is the BigInt scalar.
 */
function graphqlType(entityName: string, c: any): string {
  if (c.type === "enum") {
    const pascal = c.name.charAt(0).toUpperCase() + c.name.slice(1);
    return `enums.${c.enumType || `${entityName}${pascal}Enum`}`;
  }
  if (c.type === "array")
    return `List[${arrayElementType(c).toLowerCase() === "bigint" ? "BigInt" : c.arrayItemType}]`;
  if (c.type === "bigint") return "BigInt";
  const type = GRAPHQL_TYPES[c.schemaTemplate || c.type];
  if (!type) throw new Error(`The Python GraphQL API does not support field type "${c.type}" (${entityName}.${c.name}).`);
  return type;
}

/** One field of a GraphQL type or input. */
interface GraphqlField {
  name: string;
  type: string;
  /** Output: the value can be null. Input: the caller can leave it out. */
  optional: boolean;
}

/** Fields by name where a later declaration replaces an earlier one, as in a Python class body. */
const lastWins = (fields: GraphqlField[]) =>
  [...new Map(fields.map((f) => [f.name, f])).values()];

/** The ForeignKey(...) of a DDL foreign key constraint. */
const pyForeignKey = (fk: ModelConstraint) => {
  const [, targetCol, onDelete, onUpdate] = fk.body.match(
    /REFERENCES "[^"]+"\("([^"]+)"\) ON DELETE (.+) ON UPDATE (.+)$/
  )!;
  return `ForeignKey(${pyString(`${fk.references}.${targetCol}`)}, name=${pyString(
    fk.name
  )}, ondelete=${pyString(onDelete)}, onupdate=${pyString(onUpdate)})`;
};

/**
 * A DDL column as a SQLAlchemy Column argument list: type, foreign key,
 * key, NULL and default exactly as the DDL writer creates them.
 */
function pyColumnArgs(
  table: string,
  c: ModelColumn,
  field: ComputedField | undefined,
  fk: ModelConstraint | undefined,
  primary: boolean
): { args: string[]; pyType: string } {
  const [type, enumOrPyType] =
    field?.type === "enum"
      ? [
          `SAEnum(enums.${field.dataType}, name=${pyString(
            field.enumName ?? enumTypeName(table, field.name)
          )}, values_callable=lambda x: [e.value for e in x])`,
          `enums.${field.dataType}`,
        ]
      : bigIntId(c, fk)
      ? BIG_INT_ID
      : saType(c.type);
  const args = [type];
  if (fk) args.push(pyForeignKey(fk));
  if (primary) args.push("primary_key=True");
  if (c.serial) args.push("autoincrement=True");
  else if (!primary) args.push(`nullable=${c.notNull ? "False" : "True"}`);
  if (c.default !== undefined && !c.serial)
    args.push(`server_default=text(${pyString(c.default)})`);
  if (c.name === "updated_at") args.push("onupdate=func.now()");
  return { args, pyType: c.notNull ? enumOrPyType : `Optional[${enumOrPyType}]` };
}

/** Check the shared cascade rules and Python's foreign keys that carry tenant scope. */
export function pythonCascadeInsertErrors(
  entities: Entity[],
  relationshipMap: RelationshipMap,
  apiType?: string,
  http?: boolean,
  auth?: AuthConfig
): string[] {
  if (!Object.values(relationshipMap).some((relations) => relations.some((r) => r.cascadeInsert))) return [];
  let protectedEntities: string[];
  try {
    protectedEntities = authEntityNames(entities, auth);
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  const errors = cascadeInsertErrors(entities, relationshipMap, apiType, http, protectedEntities);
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
 * Install logging at the application entry point.
 * @param {string} projectDir - The root of the Python service.
 */
export function ensurePythonLogging(projectDir: string): void {
  const file = path.join(projectDir, "app", "main.py");
  const source = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  if (/^install_request_logging\(app\)/m.test(source)) return;
  // Keep the router and logger imports in one block.
  const anchor = /^(?:(from app\.autogen import autogen_router\b[^\n\r]*\r?\n)(?:[\t ]*\r?\n)*)?(app\.include_router\(autogen_router\))/m;
  if (!anchor.test(source)) {
    console.warn("[apso] In app/main.py import install_request_logging from app.autogen.request_logging and call install_request_logging(app) after creating the FastAPI app.");
    return;
  }
  const lineEnding = source.match(/\r?\n/)?.[0] ?? "\n";
  const setup = [
    "from app.autogen.request_logging import install_request_logging  # noqa: E402",
    "",
    "install_request_logging(app)",
    "",
  ].join(lineEnding);
  fs.writeFileSync(file, source.replace(anchor, `$1${setup}$2`));
}

/** One message per entity whose MCP tools take the name of a storage tool. */
function storageToolNameErrors(entities: Entity[]): string[] {
  return entities.flatMap((entity) => {
    let names;
    try {
      names = mcpToolNames(entity);
    } catch {
      // generateGuards reports an mcp setting that is not valid.
      return [];
    }
    const { mcp, mcpName, mcpPluralName } = names;
    const taken = mcp
      .flatMap((op) => (op === "read" ? [`list_${mcpPluralName}`, `get_${mcpName}`] : [`${op}_${mcpName}`]))
      .filter((name) => STORAGE_TOOL_NAMES.includes(name));
    return taken.length > 0
      ? [
          `${entity.name}.mcp: ${taken.join(" and ")} ${
            taken.length === 1 ? "is a storage tool name" : "are storage tool names"
          }. Rename ${entity.name} or remove its mcp setting for ${taken.length === 1 ? "that operation" : "those operations"}.`,
        ]
      : [];
  });
}

/** Generate SQLAlchemy models, Pydantic schemas, and FastAPI routers. */
export class PythonGenerator extends BaseGenerator {
  constructor(config: GeneratorConfig) {
    super(config);
    this.templateBasePath = path.join(__dirname, "../templates/python");
    Eta.configure({
      views: this.templateBasePath,
      cache: false,
      autoTrim: false,
    });
  }

  getLanguage(): TargetLanguage {
    return "python";
  }

  getFileExtension(): string {
    return ".py";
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
    errors.push(...joinColumnErrors(config.relationshipMap, "Python"));
    errors.push(...pythonCascadeInsertErrors(config.entities ?? [], config.relationshipMap ?? {}, config.apiType, config.http, config.auth));
    errors.push(...appendOnlyErrors(config.entities ?? [], config.relationshipMap ?? {}));
    if (hostedStorageBuckets(config.auth, config.storage).length > 0)
      errors.push(...storageToolNameErrors(config.entities ?? []));
    else if (config.storage?.buckets.length && !config.auth)
      warnings.push("The storage tools need an auth block in .apsorc, so none were generated.");
    for (const e of config.entities ?? [])
      if (e.sqlIndexes?.length)
        errors.push(
          `${e.name} sets "sqlIndexes". The Python generator cannot create an index on an expression or a descending column yet; remove it or generate a TypeScript service.`
        );
    for (const e of config.entities ?? [])
      for (const f of e.fields ?? [])
        if (f.generated)
          errors.push(
            `${e.name}.${f.name} sets "generated". The Python generator cannot declare a generated column yet; remove it or generate a TypeScript service.`
          );
    for (const e of config.entities ?? [])
      if (e.foreignKeys?.length)
        errors.push(
          `${e.name} sets "foreignKeys". The Python generator cannot declare a second foreign key on a column yet; remove it or generate a TypeScript service.`
        );
    for (const e of config.entities ?? [])
      if (e.primaryKeyName)
        errors.push(
          `${e.name} sets "primaryKeyName": "${e.primaryKeyName}". The Python generator cannot keep a custom primary key constraint name yet; remove it or generate a TypeScript service.`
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
          "datetime",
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
            `Entity '${entity.name}' field '${field.name}': the Python generator does not support field type "${field.type}"; use one of ${supportedTypes.join(", ")} or generate a TypeScript service.`
          );
        }
      }
    }

    // GraphQL refuses an empty Query type, and auth entities are not in it.
    if (config.apiType === "graphql" && config.entities?.length) {
      const authRoutes = authEntityRoutes(config.entities, config.auth);
      if (config.entities.every((e) => authRoutes.includes(toRouteName(e.name))))
        errors.push("apiType graphql needs at least one entity that is not an auth entity");
    }

    return this.createValidationResult(errors, warnings);
  }

  async generateEntity(
    options: EntityGenerationOptions
  ): Promise<GeneratedFile[]> {
    const { entity, relationships, allEntities, apiType } = options;
    const { name, fields = [] } = entity;

    // Every table object comes from the DDL writer's model of the schema, so
    // create_all builds what the migrations from `apso migrate` build.
    const model = schemaModel({
      entities: allEntities,
      relationshipMap: {
        ...this.config.relationshipMap,
        [name]: relationships,
      },
    });
    const table = tableName(entity);
    const byField = new Map(
      getFieldForTemplate(fields, name).map((f) => [f.name, f])
    );
    const tableArgs = (t: string) => {
      const pk = model.constraints.find((c) => c.kind === "pk" && c.table === t)!;
      return {
        pk,
        args: [
          `PrimaryKeyConstraint(${[...pk.columns, `name=${pyString(pk.name)}`]
            .map((x) => (x.startsWith("name=") ? x : pyString(x)))
            .join(", ")})`,
          ...model.constraints
            .filter((c) => c.kind === "unique" && c.table === t)
            .map(
              (c) =>
                `UniqueConstraint(${c.columns
                  .map((x) => pyString(x))
                  .join(", ")}, name=${pyString(c.name)})`
            ),
          ...model.constraints
            .filter((c) => c.kind === "check" && c.table === t)
            .map(
              (c) =>
                `CheckConstraint(${pyString(c.expression ?? "")}, name=${pyString(c.name)})`
            ),
          ...model.indexes
            .filter((i) => i.table === t)
            .map(
              (i) =>
                `Index(${[i.name, ...i.columns].map((x) => pyString(x)).join(", ")}${
                  i.unique ? ", unique=True" : ""
                }${i.where ? `, postgresql_where=text(${pyString(i.where)})` : ""})`
            ),
        ],
      };
    };
    const columnsOf = (
      t: string,
      fieldOf?: (c: string) => ComputedField | undefined
    ) => {
      const { pk, args } = tableArgs(t);
      const columns = model.tables
        .find((x) => x.name === t)!
        .columns.map((c) => ({
          name: c.name,
          ...pyColumnArgs(
            t,
            c,
            fieldOf?.(c.name),
            model.constraints.find(
              (k) => k.kind === "fk" && k.table === t && k.columns[0] === c.name
            ),
            pk.columns.includes(c.name)
          ),
        }));
      return { columns, tableArgs: args };
    };
    const own = columnsOf(table, (c) => byField.get(c));

    const relationshipsForTemplate = getRelationshipForTemplate(
      name,
      relationships,
      allEntities
    ).map((relation) => ({
      ...relation,
      hidden: hidesRelation(name, relation.name, allEntities, this.config.auth),
    }));
    const byName = new Map(allEntities.map((e) => [e.name, e]));
    const joinTables = relationshipsForTemplate
      .filter((r) => r.type === "ManyToMany" && r.joinTable && byName.get(r.name))
      .map((r) => {
        const j = joinTableOf(entity, r, byName.get(r.name)!);
        return { name: j.name, ...columnsOf(j.name) };
      });
    // A non-owning ManyToMany names the join table its owner declares.
    const associations = relationshipsForTemplate.map((r) => {
      // A collection names its foreign key, since a second key between the
      // same tables (apsoai/cli#308) makes SQLAlchemy's join ambiguous.
      if (r.type === "OneToMany" && byName.get(r.name)) {
        const { inverseSidePropertyName } = r as { inverseSidePropertyName?: string };
        const inverse = getRelationshipForTemplate(
          r.name,
          (this.config.relationshipMap ?? {})[r.name] || [],
          allEntities
        ).find(
          (o) =>
            o.type === "ManyToOne" &&
            o.name === name &&
            o.relationshipName === inverseSidePropertyName
        );
        return inverse ? { ...r, remoteFk: `${r.name}.${inverse.camelCasedId}` } : r;
      }
      if (r.type === "OneToOne" && r.joinTable)
        return { ...r, fkColumn: relationColumn(r) };
      if (r.type !== "ManyToMany" || !byName.get(r.name)) return r;
      const target = byName.get(r.name)!;
      if (r.joinTable) return { ...r, secondary: joinTableOf(entity, r, target).name };
      const owner = getRelationshipForTemplate(
        target.name,
        (this.config.relationshipMap ?? {})[target.name] || [],
        allEntities
      ).find((o) => o.type === "ManyToMany" && o.joinTable && o.name === name);
      return { ...r, secondary: owner && joinTableOf(target, owner, entity).name };
    });
    const entitiesToImport = getRelationshipsForImport(
      name,
      relationshipsForTemplate
    );

    const data = {
      name,
      tableName: table,
      columns: own.columns,
      tableArgs: own.tableArgs,
      keyNames: tableArgs(table).pk.columns,
      joinTables,
      associations,
      entitiesToImport,
      importEnums: typeExistsInEntity(entity, "enum") !== -1,
      apiType,
    };

    const content = await this.renderTemplate("./models/model", data);

    return [
      {
        path: `models/${name.toLowerCase()}.py`,
        content,
      },
    ];
  }

  /**
   * How a route addresses one row. The default key is one "id" segment. An
   * entity with its own key (several columns, or one with its own name) gets
   * one segment per key column, in key order, each parsed to its column's
   * type; the function reads it through an alias, so any column name works.
   */
  private keyData(
    entity: Entity,
    relationships: Relationship[],
    allEntities: Entity[]
  ) {
    const key = keyColumns(
      entity,
      relationships,
      allEntities,
      this.config.relationshipMap
    );
    const ownKey = hasOwnKey(key);
    return {
      ownKey,
      // The caller sends these on create, and no update may change them.
      keyFields:
        ownKey || suppliesOwnId(entity) ? key.map((c) => c.name) : [],
      key: key.map((c, i) => ({
        name: c.name,
        param: ownKey ? `key_${i}` : "id",
        pyType: ownKey ? pyKeyType(c) : idParamType(c),
        // An integer segment outside its column's range answers 422, not 500.
        range: ownKey ? INT_RANGE[c.type] : undefined,
      })),
    };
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
      pluralEntityName,
      primaryKeyType,
      ...this.keyData(entity, relationships, options.allEntities),
      associations: [...new Set(relationshipsForTemplate)],
      appendOnly: isAppendOnly(entity),
      shorthandFields: (entity.fields ?? [])
        .filter((field) => shorthandAnnotation(field))
        .map((field) => field.name),
      // Operations exposed as MCP tools, and the names the tools get.
      ...mcpToolNames(entity, options.auth),
    };

    const content = await this.renderTemplate("./routers/router", data);

    return [
      {
        path: `routers/${entityName.toLowerCase()}.py`,
        content,
      },
    ];
  }

  async generateService(
    options: ServiceGenerationOptions
  ): Promise<GeneratedFile[]> {
    const { entity, relationships } = options;
    const { name: entityName } = entity;

    const relationshipsForTemplate = getRelationshipForTemplate(
      entityName,
      relationships
    );

    const pluralEntityName = pluralize(entityName);
    const primaryKeyType = entity.primaryKeyType || "serial";
    const relationshipMap = options.relationshipMap ?? this.config.relationshipMap ?? {};
    const nestedParents = relationshipsForTemplate.filter((r) => r.type === "ManyToOne" && r.cascadeInsert);
    const buildsNestedRow = nestedParents.length > 0 || Object.values(relationshipMap).some((rs) =>
      rs.some((r) => r.type === "ManyToOne" && r.cascadeInsert && r.name === entityName)
    );
    const scope = entityScope(entity, Boolean(options.auth), relationshipMap);
    const grants = scope && entity.permissions
      ? getPermissionConfig(options.allEntities, relationshipMap, options.auth)?.grants
      : undefined;

    const data = {
      entityName,
      pluralEntityName,
      primaryKeyType,
      keyFields: this.keyData(entity, relationships, options.allEntities).keyFields,
      suppliesId: suppliesOwnId(entity),
      associations: [...new Set(relationshipsForTemplate)],
      parents: parentLinks(entity, relationships, options.allEntities, relationshipMap),
      nestedParents,
      nestedImports: [...new Set(nestedParents.map((r) => r.name))],
      buildsNestedRow,
      appendOnly: isAppendOnly(entity),
      scope,
      grantTenantField: grants?.entity === entityName ? grants.tenantField : undefined,
      // Foreign keys a write must check: those onto tenant-scoped entities.
      references: Object.entries(
        scopedReferences(
          entity,
          relationshipsForTemplate
            .filter((a) => a.type === "ManyToOne" || (a.type === "OneToOne" && a.joinTable))
            .map((a) => [a.camelCasedId, a.name]),
          relationScopes(options.allEntities, options.relationshipMap ?? this.config.relationshipMap, Boolean(options.auth))
        )
      ).map(([field, target]) => ({ field, target })),
    };

    const content = await this.renderTemplate("./services/service", data);

    return [
      {
        path: `services/${entityName.toLowerCase()}.py`,
        content,
      },
    ];
  }

  async generateDto(options: DtoGenerationOptions): Promise<GeneratedFile[]> {
    const data = this.dtoData(options);
    const content = await this.renderTemplate("./schemas/schema", data);

    return [
      {
        path: `schemas/${data.entityName.toLowerCase()}.py`,
        content,
      },
    ];
  }

  /** What the Pydantic schema template of one entity gets; the GraphQL types follow the same fields. */
  private dtoData(options: DtoGenerationOptions) {
    const { entity, relationships, allEntities, apiType } = options;
    const { name: entityName, fields = [] } = entity;

    const table = tableName(entity);
    const columns = withArrayTypes(
      getFieldForTemplate(fields, entityName),
      entityName
    ).map((c: any) => {
      const spec = columnSpec(table, c);
      return {
        ...c,
        requestAnnotation: shorthandAnnotation(c),
        schemaTemplate: schemaTemplates[c.type] || c.type,
        // NOT NULL with no default: the create schema requires it.
        required: spec.notNull && spec.default === undefined,
      };
    });
    const relationshipsTemplate = getRelationshipForTemplate(
      entityName,
      relationships,
      allEntities
    );

    // Add foreign key columns for ManyToOne relationships
    relationshipsTemplate.forEach((rel) => {
      if (rel.type === "ManyToOne") {
        const fkName = camelCase(rel.referenceName || rel.name) + "Id";
        const referencedEntity = allEntities?.find((e) => e.name === rel.name);
        const referencedPrimaryKeyType =
          referencedEntity?.primaryKeyType || "serial";
        const fkDataType =
          ["uuid", "text"].includes(referencedPrimaryKeyType) ? "string" : "number";
        const fkType = fkDataType === "string" ? "text" : "integer";

        if (!columns.some((col) => col.name === fkName)) {
          columns.push({
            name: fkName,
            dataType: fkDataType,
            type: fkType,
          });
        }
      }
    });

    const primaryKeyColumns = columns.filter(
      (column: any) => column.primary === true
    );
    // No generated id when a field, or a foreign key, is the primary key.
    const addDefaultPKProperty =
      primaryKeyColumns.length === 0 &&
      !this.keyData(entity, relationships, allEntities).ownKey;

    const createdAt = entity.created_at;
    const updatedAt = entity.updated_at;
    const primaryKeyType = entity.primaryKeyType || "serial";

    // Auth entities are for service callers only, so other responses omit them.
    const associations = relationshipsTemplate.map((r) => {
      const keyType = String(r.referencedEntityPrimaryKeyType ?? "serial");
      return {
        ...r,
        hidden: hidesRelation(entityName, r.name, allEntities, options.auth),
        // A key onto a bigint id is a string of digits in the API document,
        // in a request as in a response. A JSON number is read too.
        fkIn: keyType === "uuid" ? "UUID" : keyType === "text" ? "str" : keyType === "bigserial" ? "BigIntKey" : "int",
        fkOut: keyType === "uuid" ? "UUID" : ["text", "bigserial"].includes(keyType) ? "str" : "int",
      };
    });
    const nestedParents = associations.filter((r) => r.type === "ManyToOne" && r.cascadeInsert);
    const data = {
      entityName,
      addDefaultPKProperty,
      primaryKeyType,
      createdAt,
      updatedAt,
      columns,
      associations,
      nestedParents,
      nestedImports: [...new Set(nestedParents.map((r) => r.name))],
      appendOnly: isAppendOnly(entity),
      bigintPattern: BIGINT_PATTERN,
      // Text key columns: a row is addressed by its key in the URL path and the
      // router matches the decoded path, so a value with "/" is refused.
      slashFreeKeys: (() => {
        const columns = keyColumns(entity, relationships, allEntities, this.config.relationshipMap);
        return hasOwnKey(columns) || (addDefaultPKProperty && primaryKeyType === "text")
          ? columns.filter((c) => /^(text|character|varchar|citext)/i.test(c.type)).map((c) => c.name)
          : [];
      })(),
      // A composite or named key: the path of a replace names the row, so the
      // body need not repeat these columns.
      replaceKeys: (() => {
        const { ownKey, keyFields } = this.keyData(entity, relationships, allEntities);
        return ownKey || (addDefaultPKProperty && primaryKeyType === "text") ? keyFields : [];
      })(),
      // An id with no database default (a text id, or a uuid id that says so):
      // the caller sends it on create.
      suppliesId: addDefaultPKProperty && suppliesOwnId(entity),
      // The service sets these from the caller on create, after the schema is
      // validated, and refuses a create that still has none (cli#454).
      scopeFields: (entityScope(entity, Boolean(options.auth))?.fields ?? []).map((f) => f.field),
      apiType: apiType ?? "rest",
      importEnums: typeExistsInEntity(entity, "enum") !== -1,
    };
    return data;
  }

  async generateModule(
    _options: EntityGenerationOptions
  ): Promise<GeneratedFile[]> {
    // Python doesn't have a module concept like NestJS
    // The router registration is handled in the index module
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
    const revision = timestamp;
    const name = migrationName || "auto";
    const filename = `${timestamp}_${name}.py`;

    const upStatements = upSql
      .map((sql) => `    op.execute(${pyString(sql)})`)
      .join("\n");
    const downStatements = (downSql || [])
      .map((sql) => `    op.execute(${pyString(sql)})`)
      .join("\n");

    const content = `"""${name}"""
from alembic import op

revision = '${revision}'
down_revision = None
branch_labels = None
depends_on = None


def upgrade() -> None:
${upStatements}


def downgrade() -> None:
${downStatements || "    pass"}
`;

    return [
      {
        path: `alembic/versions/${filename}`,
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
            return { ...field, name: fieldToEnumType(field.name, entity.name) };
          }
          return null;
        })
      )
      .filter(Boolean);

    if (allEnumsFields.length === 0) {
      return [];
    }

    const content = await this.renderTemplate("./enums", {
      allEnumsFields,
    });

    return [
      {
        path: "models/enums.py",
        content,
      },
    ];
  }

  async generateIndexModule(
    entities: Entity[],
    apiType: string,
    opts?: { auth?: AuthConfig }
  ): Promise<GeneratedFile[]> {
    const graphql = apiType === "graphql";
    const limits = { depth: 10, aliases: 50, rootFields: 50 };
    const content = await this.renderTemplate("./index-module", {
      entities,
      permissions: hasPermissions(entities),
      graphql,
    });

    return [
      {
        path: "__init__.py",
        content,
      },
      ...(graphql
        ? [
            {
              path: "graphql_api.py",
              content: await this.renderTemplate(
                "./graphql",
                { ...this.graphqlData(entities, opts?.auth ?? this.config.auth), limits }
              ),
            },
            {
              path: "README.md",
              content: await this.renderTemplate("./graphql-readme", { limits }),
            },
          ]
        : []),
      {
        path: "models/__init__.py",
        content: await this.renderTemplate("./models/init", this.modelsInitData(entities)),
      },
      {
        path: "models/types.py",
        content: await this.renderTemplate("./models/types", {}),
      },
    ];
  }

  /**
   * What the GraphQL module needs (apsoai/cli#317): for each entity that is
   * not an auth entity, its query and mutation names, the fields of its
   * Pydantic response, create and update schemas with their GraphQL types,
   * its key columns, its permission route and its direct tenant fields.
   * Relation fields are left out, so a GraphQL caller cannot load a relation
   * that the REST join checks would refuse.
   */
  private graphqlData(entities: Entity[], auth?: AuthConfig) {
    const relationshipMap = this.config.relationshipMap ?? {};
    const authRoutes = authEntityRoutes(entities, auth);
    const meta = new Set(["id", "createdAt", "updatedAt", "created_at", "updated_at"]);
    const list = entities
      .filter((e) => !authRoutes.includes(toRouteName(e.name)))
      .map((entity) => {
        const relationships = relationshipMap[entity.name] || [];
        const dto = this.dtoData({ entity, relationships, allEntities: entities, apiType: "graphql", auth });
        const columns = dto.columns.filter((c: any) => !meta.has(c.name));
        const keys = dto.associations.filter(
          (a: any) => a.type === "ManyToOne" || (a.type === "OneToOne" && a.joinTable)
        );
        // Direct scopeBy fields: the service sets them from the caller, so a create may leave them out.
        const tenantFields = (entityScope(entity, Boolean(auth), relationshipMap)?.fields ?? []).map((f) => f.field);
        const id = dto.addDefaultPKProperty
          ? [{ name: "id", type: dto.primaryKeyType === "uuid" ? "UUID" : ["text", "bigserial"].includes(dto.primaryKeyType) ? "str" : "int", optional: false }]
          : [];
        const output = lastWins([
          ...id,
          ...(dto.createdAt ? [{ name: "createdAt", type: "datetime", optional: false }] : []),
          ...(dto.updatedAt ? [{ name: "updatedAt", type: "datetime", optional: false }] : []),
          ...columns.map((c: any) => ({ name: c.name, type: graphqlType(entity.name, c), optional: !c.required })),
          ...keys.map((a: any) => ({ name: a.camelCasedId, type: GRAPHQL_KEY_TYPES[a.fkOut], optional: true })),
        ]);
        const create = lastWins([
          ...(dto.suppliesId ? [{ name: "id", type: dto.primaryKeyType === "text" ? "str" : "UUID", optional: false }] : []),
          ...columns.map((c: any) => ({ name: c.name, type: graphqlType(entity.name, c), optional: !c.required })),
          ...keys.map((a: any) => ({
            name: a.camelCasedId,
            type: GRAPHQL_KEY_TYPES[a.fkIn],
            optional: Boolean(a.nullable) || a.type === "OneToOne",
          })),
        ]).map((f) => (tenantFields.includes(f.name) ? { ...f, optional: true } : f));
        const update = create.filter((f) => f.name !== "id" || !dto.suppliesId).map((f) => ({ ...f, optional: true }));
        const keyCols = keyColumns(entity, relationships, entities, relationshipMap);
        const ownKey = hasOwnKey(keyCols);
        const key = keyCols.map((c, i) => {
          // A bigint id, and a key column that references one (a String on the object type),
          // is a string of digits, as REST takes it in the path.
          const asText = c.type === "bigint" && (!ownKey || output.find((f) => f.name === c.name)?.type === "str");
          return {
            name: c.name,
            param: ownKey ? `key_${i}` : "id",
            type: c.type === "uuid" ? "UUID" : asText || (!ownKey && c.type === "text") ? "str" : c.type === "bigint" ? "BigInt" : ownKey ? pyKeyType(c) : "int",
            bigintId: asText,
          };
        });
        const one = camelCase(entity.name);
        const plural = camelCase(pluralize(entity.name));
        return {
          name: entity.name,
          module: entity.name.toLowerCase(),
          one,
          many: plural === one ? `${one}List` : plural,
          output,
          create,
          update,
          appendOnly: dto.appendOnly,
          key,
          ownKey,
          route: toRouteName(entity.name),
          permissions: Boolean(entity.permissions),
          tenant: tenantFields.length > 0,
        };
      });
    const types = list.flatMap((e) => [...e.output, ...e.create].map((f) => f.type));
    return {
      entities: list,
      permissions: list.some((e) => e.permissions),
      enums: [...new Set(types.flatMap((t) => [...t.matchAll(/enums\.(\w+)/g)].map((m) => m[1])))],
      bigint: types.some((t) => t.includes("BigInt")) || list.some((e) => e.key.some((k) => k.type === "BigInt")),
      bigintId: list.some((e) => e.key.some((k) => k.bigintId)),
      bigintPattern: BIGINT_PATTERN,
    };
  }

  /**
   * What create_all must run first: the extensions the tables use, and a
   * guard that stops when the database still has a join table or enum type
   * under the name older generated models gave it.
   */
  private modelsInitData(entities: Entity[]) {
    const relationshipMap = this.config.relationshipMap ?? {};
    const model = schemaModel({ entities, relationshipMap });
    const legacy: LegacyName[] = [];
    for (const entity of entities) {
      const table = tableName(entity);
      for (const f of entity.fields ?? [])
        // A field with "enumName" never had another type name in Python.
        if (f.type === "enum" && !f.enumName) {
          const old = `${entity.name}_${f.name}_enum`.toLowerCase();
          const now = enumTypeName(table, f.name);
          if (old !== now) legacy.push(legacyType(old, now));
        }
      for (const r of getRelationshipForTemplate(
        entity.name,
        relationshipMap[entity.name] || [],
        entities
      )) {
        const target = entities.find((e) => e.name === r.name);
        if (r.type !== "ManyToMany" || !r.joinTable || !target) continue;
        const j = joinTableOf(entity, r, target);
        const old = r.joinTableName || `${table}_${r.name.toLowerCase()}`;
        if (old !== j.name)
          legacy.push(
            legacyTable(old, j.name, [
              [r.joinColumnName || `${table}_id`, j.ownCol],
              [r.inverseJoinColumnName || `${r.name.toLowerCase()}_id`, j.otherCol],
            ])
          );
      }
    }
    const guard = legacyGuardSql(legacy);
    return {
      modules: entities.map((e) => [e.name.toLowerCase(), e.name]),
      statements: [...model.extensions, ...(guard ? [guard] : [])].map((x) =>
        pyString(x)
      ),
    };
  }

  /**
   * Emits a schema-derived manifest of the entities that opted in to
   * domain-event emission (`.apsorc` `emitEvents`), mirroring the TypeScript
   * generator. See apsoai/cli#81.
   *
   * Per the Apso Distribution Model the domain-event engine (the transactional
   * SQLAlchemy session hook, mapper, relay, delivery) is NOT generated here; it
   * ships as a versioned library wired by the `domain-events` skill. The CLI's
   * only job is to declare WHICH entities participate, via a single generated
   * file: `events/event_emitting_entities.py`.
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
        path: "events/event_emitting_entities.py",
        content,
      },
    ];
  }

  async generateGuards(
    entities: Entity[],
    auth?: AuthConfig,
    relationshipMap: RelationshipMap = this.config.relationshipMap ?? {}
  ): Promise<GeneratedFile[]> {
    const buckets = hostedStorageBuckets(auth, this.config.storage);
    const storage = buckets.length > 0;
    const mcp = storage || entities.some((e) => mcpToolNames(e, auth).mcp.length > 0);
    // Fails on a grants entity that would be an escalation path.
    const permissions = getPermissionConfig(entities, relationshipMap, auth);
    if (permissions && !auth)
      throw Object.assign(new Error(
        "permissions in .apsorc need an auth block: roles come from the signed-in caller"
      ), { userError: true });
    // The API key check is part of every service; auth adds user sign-in.
    // One entry per trusted issuer; undefined when there is no sign-in.
    const jwt = resolveJwtProviders(auth, "python");
    const schema = { entities, relationshipMap };
    const relations = relationScopes(entities, relationshipMap, Boolean(auth)) ?? {};
    const data = {
      jwt: jwt.length > 0 ? jwt : undefined,
      clerk: jwt[0]?.provider === "clerk",
      mcp,
      // Routes only a service caller reaches (sessions, accounts, ...).
      authRoutes: authEntityRoutes(entities, auth),
      relationScopes: relations,
      // Each entity's scopeBy paths through a parent, resolved to foreign keys.
      nestedScopes: Object.fromEntries(
        entities.map((e) => [e.name, auth ? nestedScopes(e, relationshipMap) : []])
      ),
      // For scoped() and ScopedQuery: each entity's key columns with the
      // Python type a path value converts to, and the foreign keys onto
      // tenant-scoped entities a write must check (as its service does).
      scopedKeys: Object.fromEntries(
        entities.map((e) => [
          e.name,
          keyColumns(e, relationshipMap[e.name] ?? [], entities, relationshipMap).map((c) => scopedKey(c)),
        ])
      ),
      referencedColumns: Object.fromEntries(entities.map((e) => [e.name, pkColumn(e, schema)])),
      appendOnlyEntities: entities.filter((entity) => isAppendOnly(entity)).map((e) => e.name),
      scopedReferences: Object.fromEntries(
        entities.map((e) => [
          e.name,
          Object.entries(
            scopedReferences(
              e,
              getRelationshipForTemplate(e.name, relationshipMap[e.name] ?? [])
                .filter((a) => a.type === "ManyToOne" || (a.type === "OneToOne" && a.joinTable))
                .map((a) => [a.camelCasedId, a.name]),
              relations
            )
          ).map(([field, target]) => ({ field, target })),
        ])
      ),
    };
    const files: GeneratedFile[] = [
      { path: "auth.py", content: await this.renderTemplate("./auth", data) },
      { path: "request_logging.py", content: await this.renderTemplate("./request_logging", {}) },
    ];
    if (permissions)
      files.push({
        path: "permissions.py",
        content: await this.renderTemplate("./permissions", { permissions, clerk: data.clerk }),
      });
    // The MCP addresses; app/main.py mounts them (see ensurePythonMcpWiring).
    // The external one, /mcp, needs sign-in; /mcp/internal takes the API key.
    if (mcp)
      files.push({
        path: "mcp.py",
        content: await this.renderTemplate("./mcp", { external: Boolean(data.jwt), storage }),
      });
    if (storage)
      files.push({
        path: "storage.py",
        content: await this.renderTemplate("./storage", { buckets, tools: STORAGE_TOOL_NAMES }),
      });
    return files;
  }

  async generateQueryUtils(
    _entities: Entity[],
    _apiType: string
  ): Promise<GeneratedFile[]> {
    const queryContent = await this.renderTemplate("./utils/query", {});
    const initContent = await this.renderTemplate("./utils/init", {});

    return [
      { path: "utils/query.py", content: queryContent },
      { path: "utils/__init__.py", content: initContent },
    ];
  }
}
