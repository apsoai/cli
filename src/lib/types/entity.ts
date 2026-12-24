import { Unique, Check, ExtraForeignKey } from "./constraints";
import { Field } from "./field";
import { Index, SqlIndex } from "./indices";
import { Association } from "./relationship";

/**
 * Operations that can have scope enforcement applied
 */
export type ScopeOperation = "find" | "get" | "create" | "update" | "delete";

/**
 * Configuration options for scope enforcement behavior
 */
export interface ScopeOptions {
  /**
   * Roles allowed to bypass scope enforcement (e.g., 'system_admin').
   */
  bypassRoles?: string[];

  /**
   * Which ID a scopeBy "id", or a path that ends in ".id", means: the caller's
   * user ID or the caller's tenant ID. Required with sign-in, in every language.
   */
  idIs?: "user" | "tenant";
}

/** Operations a role list can guard (read covers list and get by id). */
export const PERMISSION_OPERATIONS = ["read", "create", "update", "delete"] as const;
export type PermissionOperation = typeof PERMISSION_OPERATIONS[number];
export type EntityPermissions = Partial<Record<PermissionOperation, string[]>>;

export type TimestampType = "timestamp" | "timestamptz";
export type TimestampColumn = "created_at" | "updated_at";

/**
 * The type of an entity's created_at or updated_at column.
 *
 * @param {object} entity - Anything carrying an entity's "timestampType".
 * @param {TimestampColumn} column - Which of the two columns.
 * @returns {TimestampType} "timestamptz" when the entity asks for it, else "timestamp".
 */
export const timestampTypeOf = (
  entity: { timestampType?: Entity["timestampType"] },
  column: TimestampColumn
): TimestampType => {
  const t = entity.timestampType;
  return (typeof t === "string" ? t : t?.[column]) === "timestamptz"
    ? "timestamptz"
    : "timestamp";
};

/**
 * Whether an entity's created_at or updated_at column accepts NULL.
 *
 * @param {object} entity - Anything carrying an entity's "timestampNullable".
 * @param {TimestampColumn} column - Which of the two columns.
 * @returns {boolean} True only when the entity asks for a nullable column.
 */
export const timestampNullableOf = (
  entity: { timestampNullable?: Entity["timestampNullable"] },
  column: TimestampColumn
): boolean => {
  const n = entity.timestampNullable;
  return (typeof n === "object" ? n?.[column] : n) === true;
};

/**
 * Whether an entity's created_at or updated_at column has DEFAULT now().
 *
 * @param {object} entity - Anything carrying an entity's "timestampDefault".
 * @param {TimestampColumn} column - Which of the two columns.
 * @returns {boolean} False only when the entity turns the default off.
 */
export const timestampDefaultOf = (
  entity: { timestampDefault?: Entity["timestampDefault"] },
  column: TimestampColumn
): boolean => {
  const d = entity.timestampDefault;
  return (typeof d === "object" ? d?.[column] : d) !== false;
};

export type RangePartition =
  | { name: string; from: string | null; to: string | null }
  | { name: string; default: true };

export interface RangePartitioning {
  strategy: "range";
  column: string;
  partitions: RangePartition[];
}

export interface Entity {
  name: string;
  /**
   * Explicit database table name. When set, it overrides the default table
   * name derived from `name` (snake_case). Use it to avoid SQL reserved words
   * (e.g. an entity `Order` deriving to the reserved word `order`).
   */
  table?: string;
  /**
   * The deployed name of this entity, when it was renamed. `apso migrate` then
   * suggests the rename, so the rows stay, also when its fields changed.
   * Code generation ignores it.
   */
  renamedFrom?: string;
  /** Existing date or timestamp range partitions for PostgreSQL migrations. */
  partitionBy?: RangePartitioning;
  /* eslint-disable-next-line  camelcase */
  created_at?: boolean;
  /* eslint-disable-next-line  camelcase */
  updated_at?: boolean;
  /**
   * Column type of created_at and updated_at. Defaults to "timestamp" (no time
   * zone). `apso import` sets "timestamptz" when the source columns have one,
   * or one type per column when the two differ.
   */
  timestampType?: TimestampType | Partial<Record<TimestampColumn, TimestampType>>;
  /**
   * Whether created_at and updated_at accept NULL: one value for both, or one
   * per column. Defaults to false (NOT NULL). `apso import` sets it when the
   * source columns are nullable.
   */
  timestampNullable?: boolean | Partial<Record<TimestampColumn, boolean>>;
  /**
   * Whether created_at and updated_at have DEFAULT now(): one boolean, or one
   * per column. Defaults to true. Migrations honor false; TypeORM's own schema
   * sync always writes the default. `apso import` sets it when a source
   * column has none.
   */
  timestampDefault?: boolean | Partial<Record<TimestampColumn, boolean>>;
  /**
   * Type of the generated id: "serial" (integer with a sequence, the default),
   * "bigserial" (bigint with a sequence), "uuid" or "text". `apso import`
   * writes "bigserial" for a bigint id so no id is narrowed to 32 bits.
   */
  primaryKeyType?: "serial" | "bigserial" | "uuid" | "text";
  /**
   * Name of the primary key constraint. Defaults to the name TypeORM derives.
   * `apso import` sets it so an existing database keeps its constraint names.
   */
  primaryKeyName?: string;
  /**
   * SQL expression that fills a uuid "id", for example "gen_random_uuid()".
   * Defaults to uuid_generate_v4() from the uuid-ossp extension.
   */
  primaryKeyDefault?: string | null;
  fields?: Field[];
  indexes?: Index[];
  /** Indexes on an expression or a descending column. */
  sqlIndexes?: SqlIndex[];
  uniques?: Unique[];
  /** CHECK constraints, for example "end_date >= start_date". */
  checks?: Check[];
  /** A second foreign key on a column that a relationship already keys. */
  foreignKeys?: ExtraForeignKey[];

  /**
   * Fields or paths that define the authorization scope for this entity.
   * Can be a single field name (e.g., 'workspaceId') or an array of fields/paths
   * (e.g., ['workspaceId', 'serviceId'] or ['task.workspaceId']).
   *
   * - Direct fields: 'workspaceId' - enforces WHERE workspaceId = ctx.workspaceId
   * - Nested paths: 'task.workspaceId' - joins to related entity and enforces scope
   */
  scopeBy?: string | string[];

  /**
   * Optional configuration for how scope enforcement should behave.
   */
  scopeOptions?: ScopeOptions;

  /**
   * Roles allowed to perform each operation. A missing key lets any
   * authenticated caller do it; an empty list lets nobody. Requires `auth`.
   * Example: { "delete": ["admin"] }
   */
  permissions?: EntityPermissions;

  /**
   * Expose this entity's CRUD routes as MCP tools. `true` exposes read,
   * create, update and delete; a list exposes only those operations. Off by
   * default. The tools are served to service callers (API key) at
   * /mcp/internal, and to signed-in users at /mcp when `auth` is set.
   * An operation map exposes each named operation to all agents (true) or listed roles.
   */
  mcp?: boolean | PermissionOperation[] | Partial<Record<PermissionOperation, true | string[]>>;

  /**
   * Rows of this entity can be added and read but never changed or removed:
   * the generated API serves list, get and create only. It has no update,
   * replace or delete route, no update DTO and no update or delete MCP tool,
   * and a duplicate key on insert returns 409. A foreign key from it cannot
   * use CASCADE, SET NULL or SET DEFAULT for ON DELETE or ON UPDATE.
   * Only the boolean true turns it on. A non-boolean value is an error.
   */
  appendOnly?: boolean;

  /**
   * When true, state changes to this entity (insert/update/remove) emit a
   * durable DomainEvent row written in the SAME database transaction as the
   * change (transactional-outbox pattern, surfaced as generic "domain events").
   *
   * Resolution: the effective value is `entity.emitEvents ?? <global emitEvents> ?? false`.
   * This means a top-level `emitEvents: true` enables it for every entity, while
   * an individual entity can opt out with `emitEvents: false`.
   */
  emitEvents?: boolean;

  /**
   * Whether to generate the HTTP controller for this entity. Defaults to true.
   * When false, the generator still emits the entity, service, DTOs, and a module
   * (with `TypeOrmModule.forFeature` + the service), but omits the controller —
   * leaving the HTTP surface to a hand-written controller without a route
   * collision with the generated CRUD.
   *
   * Per-framework behavior (the flag is generic, but only matters where a
   * generated route can't be cleanly overridden):
   * - **NestJS** and **Gin (Go)**: actually suppresses the controller/route —
   *   these frameworks can't override a generated route (Nest controllers aren't
   *   DI-swappable; Gin panics on duplicate paths). Implemented for NestJS;
   *   Go is tracked separately.
   * - **FastAPI**: effectively a **no-op** — FastAPI matches routes in
   *   registration order, so an app overrides by registering its router ahead of
   *   the generated `autogen_router` (no suppression needed).
   *
   * Resolution: the effective value is `entity.http ?? <global http> ?? true`, so
   * controllers are on by default and opted out per entity (or globally).
   */
  http?: boolean;

  // only used for v1
  associations?: Association[];
}
