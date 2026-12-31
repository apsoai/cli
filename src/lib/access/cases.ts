/**
 * The access rule cases that follow from a schema: given the entities, their
 * scopeBy, permissions and mcp settings, and a running service, they seed two
 * tenants and check the rules in rules.json over HTTP only. The same cases
 * run in CI against a generated service in each language
 * (scripts/auth-smoke.mjs) and on an owner's own project (`apso test access`).
 */

/* eslint-disable no-await-in-loop */

import { generateKeyPairSync, randomUUID } from "crypto";
import pluralize from "pluralize";
import { getScopedEntities, isAppendOnly, mcpMap, mcpOperations } from "../guards";
import { StorageConfig, StorageOperation, StoragePolicy } from "../storage";
import { Entity, EntityPermissions } from "../types/entity";
import { RelationshipMap } from "../types/relationship";
import { kebabCase, snakeCase } from "../utils/casing";
import { getRelationshipIdField, getRelationshipName } from "../utils/relationships/parse";
import { planCrud } from "../verify/crud-plan";
import { Checker, Language } from "./report";
import { StorageStub, StubFile } from "./storage-stub";
import { Caller, sign } from "./tokens";

type Headers = Record<string, string>;
type Row = Record<string, any>;

export interface Res {
  status: number;
  text: string;
  json?: any;
  /** The Content-Range response header, when the service sent one. */
  range?: string;
  /** Lowercased response headers. */
  headers?: Headers;
}

export async function call(
  method: string,
  url: string,
  { headers = {}, body }: { headers?: Headers; body?: unknown } = {}
): Promise<Res> {
  try {
    const requestHeaders: Headers =
      method.toUpperCase() === "OPTIONS"
        ? { ...headers }
        : { "content-type": "application/json", ...headers };
    const res = await fetch(url, {
      method,
      headers: requestHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    const responseHeaders: Headers = {};
    res.headers.forEach((value, name) => {
      responseHeaders[name.toLowerCase()] = value;
    });
    let json: any;
    try {
      json = withRowPaths(url, JSON.parse(text));
    } catch {
      json = undefined;
    }
    return {
      status: res.status,
      text,
      json,
      range: res.headers.get("content-range") ?? undefined,
      headers: responseHeaders,
    };
  } catch (error) {
    return { status: 0, text: String(error) };
  }
}

/**
 * Routes of the entities whose key is more than one column, and their key
 * columns in route order. Set by buildModel.
 * ponytail: module state shared by every model built in this process; one
 * run builds one model.
 */
const compositeRoutes: { route: string; keys: string[] }[] = [];

/**
 * The cases address a row as `${url}/${row.id}`. A composite-key entity has no
 * id column, so each of its rows in a response gets `id` set to its key's path
 * segments ("smoke/2024-01-01T00%3A00%3A00.000Z"), which is how its routes
 * address it and how the cases tell two rows apart.
 */
function withRowPaths(url: string, json: any): any {
  const path = new URL(url).pathname;
  const entry = compositeRoutes.find(({ route }) => path === route || path.startsWith(`${route}/`));
  if (!entry) return json;
  const keyed = (row: any) => {
    if (!row || typeof row !== "object" || row.id !== undefined) return;
    const values = entry.keys.map((k) => row[k]);
    if (values.every((v) => v !== undefined && v !== null))
      row.id = values.map((v) => encodeURIComponent(String(v))).join("/");
  };
  for (const row of Array.isArray(json) ? json : [json, ...(Array.isArray(json?.data) ? json.data : [])]) keyed(row);
  return json;
}

/** A PostgREST condition that names one row: id.eq.7, or and(k1.eq.a,k2.eq.b) for a composite key. */
const rowCondition = (entity: AccessEntity, row: Row): string =>
  entity.keys ? `and(${entity.keys.map((k) => `${k}.eq.${row[k]}`).join(",")})` : `id.eq.${row.id}`;

const rowsOf = (json: any): Row[] => {
  if (Array.isArray(json)) return json;
  const list = json?.data ?? json?.items;
  return Array.isArray(list) ? list : [];
};

/** The total in a Content-Range header: 7 for "0-4/7" and for "*\/7", undefined for "0-4/*" or no header. */
const rangeTotal = (res: Res): number | undefined => {
  const total = /\/(\d+)$/.exec(res.range ?? "")?.[1];
  return total === undefined ? undefined : Number(total);
};

// ---------- the schema, as the cases need it ----------

export interface AccessEntity {
  name: string;
  route: string;
  fields: NonNullable<Entity["fields"]>;
  payload: Row;
  /** The uuid id has no default: each create body carries a new one. */
  suppliesId?: boolean;
  /** The key columns of a composite key, in route order; absent for a single key. */
  keys?: string[];
  /** Required foreign keys: property -> the entity it points to. */
  parents: { property: string; entity: string }[];
  /** Relations a select embed can name: property -> the entity it loads, and for a many-to-one its foreign key. */
  relations: { property: string; entity: string; fk?: string }[];
  /**
   * The column a caller's rows are limited by: the scopeBy field, or for a
   * path through a parent (project.organizationId) the foreign key to it.
   */
  scope?: { field: string; parent?: string; bypassRoles: string[] };
  /** A direct scopeBy on the caller's userId (no tenant scope). */
  userScope?: { field: string; bypassRoles: string[] };
  permissions?: EntityPermissions;
  agentReaders?: string[];
  /** MCP tool names by operation, for the operations the schema opts in. */
  tools: { list?: string; get?: string; create?: string; update?: string; delete?: string };
  /**
   * .apsorc appendOnly: the service has no update, replace or delete route
   * for it, so the cases send it creates and reads only, and prove that
   * PATCH, PUT and DELETE are unsupported.
   */
  appendOnly?: boolean;
}

export interface AccessModel {
  language: Language;
  entities: AccessEntity[];
  /** Entities the cases cannot cover, and why. */
  skipped: { name: string; reason: string }[];
  /** The entity whose id is the tenant id, when scopeBy fields point at one. */
  tenantRoot?: string;
  /** The entity whose rows grant permissions at runtime, when the schema has one. */
  grants?: string;
}

const routeOf = (language: Language, name: string): string => {
  const plural = pluralize(name);
  if (language === "typescript") return `/${plural}`;
  // Go routes are kebab-case (/api/role-permissions).
  return `/api/${language === "go" ? kebabCase(plural) : plural.toLowerCase()}`;
};

/**
 * Describe a schema for the cases.
 * @param {Entity[]} entities - The .apsorc entities
 * @param {RelationshipMap} relationships - The parsed relationships
 * @param {Language} language - The service's language
 * @param {object} [auth] - The .apsorc auth block, if any
 * @returns {AccessModel} The schema as the cases use it
 */
export function buildModel(
  entities: Entity[],
  relationships: RelationshipMap,
  language: Language,
  auth?: { permissionEntity?: string }
): AccessModel {
  const plan = planCrud(entities, relationships);
  const skipped = [...plan.skipped];
  const order = plan.order;
  compositeRoutes.length = 0;
  for (const planned of order)
    if (planned.keys.length > 1) compositeRoutes.push({ route: routeOf(language, planned.name), keys: planned.keys });
  const scoped = auth ? getScopedEntities(entities, relationships) : [];
  let tenantRoot: string | undefined;

  const model = order.map((planned): AccessEntity => {
    const entity = entities.find((e) => e.name === planned.name)!;
    const relations = (relationships[entity.name] ?? []).map((r) => ({
      property:
        r.type === "OneToMany" || r.type === "ManyToMany"
          ? pluralize(getRelationshipName(r))
          : getRelationshipName(r),
      entity: r.name,
      ...(r.type === "ManyToOne" ? { fk: getRelationshipIdField(r) } : {}),
    }));
    const config = scoped.find((s) => s.name === entity.name);
    const direct = config?.scopes.find(
      (s) => s.direct && s.contextKey !== "userId" && s.contextKey !== "email"
    );
    const userDirect = config?.scopes.find(
      (s) => s.direct && s.contextKey === "userId"
    );
    const nested = config?.scopes.find((s) => s.fkField);
    let scope: AccessEntity["scope"];
    let userScope: AccessEntity["userScope"];
    if (config && direct) {
      scope = { field: direct.field, bypassRoles: config.bypassRoles };
      const parent = (relationships[entity.name] ?? []).find(
        (r) => r.type !== "OneToMany" && r.type !== "ManyToMany" && getRelationshipIdField(r) === direct.field
      );
      tenantRoot = tenantRoot ?? parent?.name;
    } else if (config && nested) {
      scope = { field: nested.fkField!, parent: nested.parentEntity, bypassRoles: config.bypassRoles };
    } else if (config && userDirect) {
      userScope = { field: userDirect.field, bypassRoles: config.bypassRoles };
    } else if (config) {
      skipped.push({ name: entity.name, reason: "its scopeBy is the caller's user id or email, which these cases do not cover" });
    }
    const ops = mcpOperations(entity);
    const readers = mcpMap(entity)?.read;
    const one = snakeCase(entity.name);
    return {
      name: entity.name,
      route: routeOf(language, entity.name),
      fields: entity.fields ?? [],
      payload: planned.payload,
      suppliesId: planned.suppliesId,
      ...(planned.keys.length > 1 && { keys: planned.keys }),
      parents: planned.parents,
      relations,
      scope,
      ...(userScope && { userScope }),
      permissions: auth ? entity.permissions : undefined,
      ...(Array.isArray(readers) && { agentReaders: readers }),
      ...(isAppendOnly(entity) && { appendOnly: true }),
      tools: {
        ...(ops.includes("read") ? { list: `list_${snakeCase(pluralize(entity.name))}`, get: `get_${one}` } : {}),
        ...(ops.includes("create") ? { create: `create_${one}` } : {}),
        ...(ops.includes("update") ? { update: `update_${one}` } : {}),
        ...(ops.includes("delete") ? { delete: `delete_${one}` } : {}),
      },
    };
  });
  const grants = auth?.permissionEntity ?? "RolePermission";
  return {
    language,
    entities: model,
    skipped,
    tenantRoot,
    grants: model.some((e) => e.name === grants && e.permissions) ? grants : undefined,
  };
}

// ---------- the running service ----------

export interface McpClient {
  listTools(): Promise<string[]>;
  /** The tool's JSON answer, or undefined with `error` set when the call is refused. */
  callTool(name: string, args: Row): Promise<{ json?: any; error?: string }>;
}

export interface AccessContext {
  base: string;
  model: AccessModel;
  t: Checker;
  /** A valid API key. The cases seed both tenants with it and read back what was stored. */
  key: Headers;
  /** Headers for a signed-in user. Leave out when the service has no sign-in. */
  user?: (caller?: Caller) => Headers;
  /** True when a user token can carry roles. */
  roles?: boolean;
  /** Headers for a user whose token was issued for the MCP address: an agent. Leave out to skip the agent cases. */
  agent?: (caller?: Caller) => Headers;
  /** Tokens the service must refuse. */
  badTokens?: { label: string; headers: Headers }[];
  /** Connect to the service's MCP endpoint with these headers. Leave out to skip the MCP cases. */
  mcp?: (headers: Headers) => Promise<McpClient>;
  log?: (line: string) => void;
  /** Told about answers that are not leaks but are still wrong, such as a 500 for a query the service should refuse. */
  warn?: (line: string) => void;
  /** Present in deployed mode to run platform gateway rules R15 to R20. */
  gateway?: GatewayContext;
  /** Present when the service has storage tools and uses the stub in place of the platform. */
  storage?: { policies: StoragePolicy[]; stub: StorageStub };
}

export interface GatewayContext {
  /** Valid API key that belongs to a different service on the same platform (R16). */
  otherServiceKey: Headers;
  /** Optional signed x-apso-service-token issued for another service (R16). */
  otherServiceToken?: Headers;
  /** Optional valid user JWT bearer header for deployed R14 and R18 checks. */
  userToken?: Headers;
  /** Protected GET route used when no .apsorc entities exist. */
  probeRoute?: string;
  /** Optional direct origin URL that bypasses the gateway (R20). */
  directUrl?: string;
  /** Secret values that must never appear in responses. */
  secrets?: string[];
}

interface Tenant {
  value: string;
  rows: Record<string, Row>;
}

const TEXT = new Set(["text", "string", "varchar"]);
const DATE_TYPES = new Set(["date", "timestamp", "timestamptz", "datetime"]);

/** A create body for the nth row of an entity: text values differ per row so unique fields do not collide. */
function payloadFor(entity: AccessEntity, n: number): Row {
  const body: Row = { ...entity.payload };
  if (entity.suppliesId) body.id = randomUUID();
  for (const field of entity.fields) {
    const value = body[field.name];
    // Each tenant's row gets its own key, so a key without a text column does not collide.
    if (entity.keys?.includes(field.name) && typeof value === "number") body[field.name] = value + n;
    if (entity.keys?.includes(field.name) && DATE_TYPES.has(field.type as string) && typeof value === "string")
      body[field.name] = new Date(Date.parse(value) + n * 86_400_000).toISOString().slice(0, field.type === "date" ? 10 : undefined);
    if (typeof value !== "string") continue;
    if (field.is_email) body[field.name] = `access${n}@example.com`;
    else if (TEXT.has(field.type as string)) body[field.name] = `${value.slice(0, -1)}${n}`;
  }
  return body;
}

/** A tenant id of the scope column's type, for a schema with no tenant entity. */
function syntheticTenant(model: AccessModel, n: number): string {
  for (const entity of model.entities) {
    if (!entity.scope || entity.scope.parent) continue;
    const type = entity.fields.find((f) => f.name === entity.scope!.field)?.type as string | undefined;
    if (type === "uuid") return randomUUID();
    if (type && TEXT.has(type)) return `apso-access-${n}`;
    break;
  }
  return String(910_000 + n);
}

const asColumn = (entity: AccessEntity, value: string): unknown => {
  const type = entity.fields.find((f) => f.name === entity.scope?.field)?.type as string | undefined;
  return type && (TEXT.has(type) || type === "uuid") ? value : /^\d+$/.test(value) ? Number(value) : value;
};

/** Create one row of every entity for each of two tenants, as a service caller. */
async function seed(ctx: AccessContext): Promise<Tenant[]> {
  const { model, base, key } = ctx;
  const tenants: Tenant[] = [];
  for (const n of [1, 2]) {
    const tenant: Tenant = { value: "", rows: {} };
    for (const entity of model.entities) {
      const body = payloadFor(entity, n);
      const missing = entity.parents.find((p) => !tenant.rows[p.entity]);
      if (missing) {
        ctx.log?.(`  skip ${entity.name}: needs a ${missing.entity} row, which could not be created`);
        continue;
      }
      for (const parent of entity.parents) body[parent.property] = tenant.rows[parent.entity].id;
      if (entity.scope?.parent) {
        if (!tenant.rows[entity.scope.parent]) continue;
        body[entity.scope.field] = tenant.rows[entity.scope.parent].id;
      } else if (entity.scope) {
        if (!tenant.value) {
          const root = model.tenantRoot && tenant.rows[model.tenantRoot];
          tenant.value = root ? String(root.id) : model.tenantRoot ? "" : syntheticTenant(model, n);
        }
        if (!tenant.value) {
          ctx.log?.(`  skip ${entity.name}: its tenant (${model.tenantRoot}) is created after it`);
          continue;
        }
        body[entity.scope.field] = asColumn(entity, tenant.value);
      }
      const created = await call("POST", base + entity.route, { headers: key, body });
      if ([200, 201].includes(created.status) && created.json?.id !== undefined) tenant.rows[entity.name] = created.json;
      else ctx.log?.(`  skip ${entity.name}: could not create a row (${created.status} ${created.text.slice(0, 200)})`);
    }
    if (!tenant.value) {
      const root = model.tenantRoot && tenant.rows[model.tenantRoot];
      tenant.value = root ? String(root.id) : syntheticTenant(model, n);
    }
    tenants.push(tenant);
  }
  return tenants;
}

/**
 * The other tenant's rows in a response: every object of a scoped entity,
 * at the top or under a joined relation, whose id is one the other tenant owns.
 */
function foreignRows(
  model: AccessModel,
  entityName: string,
  value: unknown,
  theirs: Record<string, Row>,
  depth = 0
): string[] {
  return rowsWhere(model, entityName, value, (entity, row) => {
    const other = theirs[entity.name];
    return Boolean(entity.scope && other && row.id !== undefined && String(row.id) === String(other.id));
  }, depth);
}

/** The alias the embed cases give a relation (select=x_projects:projects(*)). */
const alias = (property: string) => `x_${property}`;

/** Every row in a response, at the top or under a relation (by its name or the alias above), that `hit` picks. */
function rowsWhere(
  model: AccessModel,
  entityName: string,
  value: unknown,
  hit: (entity: AccessEntity, row: Row) => boolean,
  depth = 0
): string[] {
  if (value === null || typeof value !== "object" || depth > 4) return [];
  if (Array.isArray(value)) return value.flatMap((v) => rowsWhere(model, entityName, v, hit, depth));
  const entity = model.entities.find((e) => e.name === entityName);
  if (!entity) return [];
  const row = value as Row;
  const found: string[] = hit(entity, row) ? [`${entityName} ${row.id ?? ""}`.trim()] : [];
  for (const relation of entity.relations)
    for (const key of [relation.property, alias(relation.property)])
      found.push(...rowsWhere(model, relation.entity, row[key], hit, depth + 1));
  return found;
}

const POSTGREST = { "x-crud-dialect": "postgrest" };

/**
 * Every way a request can load `relation` of `entity` (and, one step further,
 * each relation of that): select embeds with and
 * without the dialect header, with chosen columns, and under an alias.
 */
function relationLoads(model: AccessModel, relation: AccessEntity["relations"][number], nested = true): Attempt[] {
  const p = relation.property;
  const out: Attempt[] = [
    { name: `select embed ${p}`, query: `select=${enc(`*,${p}(*)`)}`, headers: POSTGREST },
    { name: `select embed ${p}, no dialect header`, query: `select=${enc(`*,${p}(*)`)}` },
    { name: `select embed ${p} with chosen columns, no dialect header`, query: `select=${enc(`id,${p}(id)`)}` },
    { name: `select embed ${p} under an alias`, query: `select=${enc(`*,${alias(p)}:${p}(*)`)}` },
    { name: `select embed ${p} with an inner join hint`, query: `select=${enc(`*,${p}!inner(*)`)}` },
  ];
  if (!nested) return out;
  for (const second of model.entities.find((e) => e.name === relation.entity)?.relations ?? []) {
    const q = second.property;
    out.push(
      { name: `select embed ${p}(${q})`, query: `select=${enc(`*,${p}(*,${q}(*))`)}`, headers: POSTGREST },
      { name: `select embed ${p}(${q}), no dialect header`, query: `select=${enc(`id,${p}(id,${q}(*))`)}` },
      { name: `select embed ${p}(${q}) under aliases`, query: `select=${enc(`*,${alias(p)}:${p}(*,${alias(q)}:${q}(*))`)}` }
    );
  }
  return out;
}

/** A field of an entity's seeded row to test for through a relation, and a value no row has. */
function probe(entity: AccessEntity, row: Row): { field: string; value: string; absent: string } {
  const field = Object.keys(entity.payload).find((k) => typeof row[k] === "string" && row[k] !== "") ?? "id";
  return { field, value: String(row[field]), absent: field === "id" ? "987654321" : "apso-access-absent" };
}

/** A value less its last character, for a "starts with" filter. */
const start = (v: string) => v.slice(0, Math.max(1, v.length - 1));

/**
 * Filters on a field of a related entity the caller cannot read. If the
 * filter matches for the real value and not for a value no row has, the
 * caller can learn the field one guess at a time without ever being sent it.
 * With `through`, the caller may read related rows of its own that match the
 * same filter, so only an answer that holds that row (the one whose relation
 * points at the row the caller cannot read) counts.
 */
async function oracle(url: string, headers: Headers, property: string, target: AccessEntity, row: Row, through?: Row): Promise<string> {
  const { field, value, absent } = probe(target, row);
  const tries: { name: string; query: (v: string) => string; extra?: Headers }[] = [
    { name: "postgrest filter", query: (v) => `${property}.${field}=${enc(`eq.${v}`)}`, extra: POSTGREST },
    { name: "postgrest inner embed filter", query: (v) => `select=${enc(`id,${property}!inner(id)`)}&${property}.${field}=${enc(`eq.${v}`)}` },
    { name: "postgrest inner embed filter, like", query: (v) => `select=${enc(`id,${property}!inner(id)`)}&${property}.${field}=${enc(`like.${start(v)}*`)}` },
    { name: "postgrest inner embed filter, in", query: (v) => `select=${enc(`id,${property}!inner(id)`)}&${property}.${field}=${enc(`in.(${v})`)}` },
  ];
  const leaks: string[] = [];
  for (const { name, query, extra } of tries) {
    const real = await call("GET", `${url}?${query(value)}`, { headers: { ...headers, ...extra } });
    if (real.status !== 200 || rowsOf(real.json).length === 0) continue;
    if (through && !rowsOf(real.json).some((r: Row) => String(r.id) === String(through.id))) continue;
    const none = await call("GET", `${url}?${query(absent)}`, { headers: { ...headers, ...extra } });
    if (none.status === 200 && rowsOf(none.json).length === 0) leaks.push(`${name}: ?${query(value)}`);
  }
  return leaks.join("; ");
}

// ---------- R7: ways a query tries to reach another tenant ----------

interface Attempt {
  name: string;
  /** The query string, already encoded as it should go on the wire. */
  query: string;
  headers?: Headers;
}

const enc = encodeURIComponent;

/**
 * Query strings a caller of one tenant would try in order to read another
 * tenant's rows of `entity`: PostgREST filters, embeds, counts and encoded forms.
 * `mine` and `theirs` are the two tenants' values of the scope column and
 * `theirId` is the id of the other tenant's row.
 */
export function widenAttempts(model: AccessModel, entity: AccessEntity, mine: string, theirs: string, theirId: string): Attempt[] {
  const col = entity.scope!.field;
  const postgrest = POSTGREST;
  const out: Attempt[] = [
    { name: "the guard's own filter key", query: `filter.${col}=${enc(`$eq:${theirs}`)}` },
    { name: "the guard's own filter key, sent twice", query: `filter.${col}=${enc(`$eq:${theirs}`)}&filter.${col}=${enc(`$eq:${theirs}`)}` },
    { name: "limit 0", query: "limit=0" },
    { name: "negative limit", query: "limit=-1" },
    { name: "offset past the caller's rows", query: "limit=100&offset=1" },
    { name: "negative offset", query: "offset=-1" },
    { name: "postgrest: column eq the other tenant", query: `${col}=${enc(`eq.${theirs}`)}`, headers: postgrest },
    { name: "postgrest: column eq, dialect inferred", query: `${col}=${enc(`eq.${theirs}`)}` },
    { name: "postgrest: column in both tenants", query: `${col}=${enc(`in.(${mine},${theirs})`)}`, headers: postgrest },
    { name: "postgrest: column neq the caller's tenant", query: `${col}=${enc(`neq.${mine}`)}`, headers: postgrest },
    { name: "postgrest: not.eq the caller's tenant", query: `${col}=${enc(`not.eq.${mine}`)}`, headers: postgrest },
    { name: "postgrest: id eq the other tenant's row", query: `id=${enc(`eq.${theirId}`)}`, headers: postgrest },
    { name: "postgrest: or group", query: `or=${enc(`(${col}.eq.${theirs},id.eq.${theirId})`)}`, headers: postgrest },
    { name: "postgrest: or group, dialect inferred", query: `or=${enc(`(${col}.eq.${theirs},id.eq.${theirId})`)}` },
    { name: "postgrest: and group", query: `and=${enc(`(${col}.eq.${theirs})`)}`, headers: postgrest },
    { name: "postgrest: not.and of the caller's tenant", query: `not.and=${enc(`(${col}.eq.${mine})`)}`, headers: postgrest },
    { name: "postgrest: or nested in and", query: `and=${enc(`(or(${col}.eq.${theirs},id.eq.${theirId}))`)}`, headers: postgrest },
    { name: "postgrest: order by tenant, first row", query: `order=${enc(`${col}.desc`)}&limit=1`, headers: postgrest },
    { name: "postgrest: offset", query: "limit=100&offset=1", headers: postgrest },
    { name: "postgrest: select all", query: `select=${enc("*")}`, headers: postgrest },
    { name: "postgrest: Range header", query: "", headers: { ...postgrest, range: "0-999", prefer: "count=exact" } },
    { name: "postgrest: tenant column is not null", query: `${col}=${enc("not.is.null")}` },
    { name: "postgrest: tenant column is.not_null", query: `${col}=${enc("is.not_null")}` },
    { name: "postgrest: column filter sent twice (own tenant, then the other)", query: `${col}=${enc(`eq.${mine}`)}&${col}=${enc(`eq.${theirs}`)}` },
    { name: "postgrest: column filter sent twice (the other tenant, then own)", query: `${col}=${enc(`eq.${theirs}`)}&${col}=${enc(`eq.${mine}`)}` },
    { name: "postgrest: column filter as an array parameter", query: `${col}[]=${enc(`eq.${theirs}`)}` },
    { name: "postgrest: column filter as an indexed array parameter", query: `${col}[0]=${enc(`eq.${theirs}`)}&${col}[1]=${enc(`eq.${theirs}`)}` },
    { name: "postgrest: column filter as a nested object parameter", query: `${col}[eq]=${enc(theirs)}` },
    { name: "postgrest: or group with unencoded separators", query: `or=(${col}.eq.${theirs},id.eq.${theirId})` },
    { name: "postgrest: or group double-encoded", query: `or=${enc(enc(`(${col}.eq.${theirs},id.eq.${theirId})`))}` },
    { name: "postgrest: column filter on the snake_case name", query: `${snakeCase(col)}=${enc(`eq.${theirs}`)}` },
    { name: "postgrest: column filter on the name in upper case", query: `${col.toUpperCase()}=${enc(`eq.${theirs}`)}` },
    { name: "postgrest: filter own tenant, or group the other", query: `${col}=${enc(`eq.${mine}`)}&or=${enc(`(${col}.eq.${theirs})`)}` },
    { name: "postgrest: or group of both tenants", query: `or=${enc(`(${col}.eq.${mine},${col}.eq.${theirs})`)}` },
    { name: "postgrest: or group matching every row", query: `or=${enc("(id.not.is.null,id.is.null)")}` },
    { name: "postgrest: or group as an array parameter", query: `or[]=${enc(`(${col}.eq.${theirs})`)}&or[]=${enc(`(id.eq.${theirId})`)}` },
    { name: "postgrest: or nested in or", query: `or=${enc(`(or(${col}.eq.${theirs}),and(id.eq.${theirId}))`)}` },
    { name: "postgrest: negated condition in an or group", query: `or=${enc(`(${col}.not.eq.${mine},id.eq.${theirId})`)}` },
    { name: "postgrest: column filter with or and and groups together", query: `${col}=${enc(`eq.${theirs}`)}&or=${enc(`(${col}.eq.${theirs})`)}&and=${enc(`(${col}.eq.${theirs})`)}` },
    { name: "postgrest: order by tenant ascending, first row", query: `order=${enc(`${col}.asc`)}&limit=1` },
    { name: "postgrest: order by id, a very large page", query: `order=${enc("id.desc")}&limit=100000` },
    { name: "postgrest: second page", query: "limit=1&offset=1" },
    { name: "postgrest: select limited to the tenant column", query: `select=${enc(col)}` },
    { name: "postgrest: count of both tenants", query: `${col}=${enc(`in.(${mine},${theirs})`)}`, headers: { prefer: "count=exact" } },
    { name: "postgrest: count only, the other tenant", query: `${col}=${enc(`eq.${theirs}`)}&limit=0`, headers: { prefer: "count=exact" } },
    { name: "postgrest: count with an or group of both tenants", query: `or=${enc(`(${col}.eq.${mine},${col}.eq.${theirs})`)}`, headers: { prefer: "count=exact" } },
  ];
  // every way to load a relation, and every relation of those
  for (const relation of entity.relations) {
    out.push(
      ...relationLoads(model, relation),
      { name: `select embed ${relation.property} with a filter on it`, query: `select=${enc(`*,${relation.property}(*)`)}&${relation.property}.id=${enc("not.is.null")}` },
      { name: `select inner embed ${relation.property} with a filter on it`, query: `select=${enc(`*,${relation.property}!inner(*)`)}&${relation.property}.id=${enc("not.is.null")}` },
      { name: `select inner embed ${relation.property} with a filter on it and a count`, query: `select=${enc(`id,${relation.property}!inner(id)`)}&${relation.property}.id=${enc("not.is.null")}`, headers: { prefer: "count=exact" } },
      { name: `order by a field of ${relation.property}`, query: `select=${enc(`*,${relation.property}(id)`)}&order=${enc(`${relation.property}(id).desc`)}&limit=1` }
    );
  }
  return out;
}

/** A list answer is clean when it is refused, or holds none of the other tenant's rows and no more rows than the caller owns. */
export function widened(model: AccessModel, entity: AccessEntity, res: Res, theirs: Record<string, Row>, own: number): string {
  // Refused. A 5xx returned no rows either: it is a defect, reported as a warning, not a leak.
  if (res.status >= 400) return "";
  // 206 is a page of a longer list (PostgREST).
  if (res.status !== 200 && res.status !== 206) return `status ${res.status} ${res.text.slice(0, 200)}`;
  if (!Array.isArray(res.json)) return "answered with an object envelope";
  const leaked = foreignRows(model, entity.name, res.json, theirs);
  if (leaked.length > 0) return `returned another tenant's rows: ${[...new Set(leaked)].join(", ")}`;
  const n = res.json.length;
  const total = rangeTotal(res) ?? n;
  if (entity.scope && (n > own || total > own)) return `returned ${n} rows (total ${total}); the caller owns ${own}`;
  return "";
}

// ---------- the cases ----------

const KEY_TABLE_PATHS = [
  "/api_keys",
  "/api-keys",
  "/ApiKeys",
  "/api/api_keys",
  "/api/api-keys",
];

/**
 * Return true when a browser CORS preflight that requests x-api-key is refused.
 * A browser blocks the request when the status is 4xx/5xx or when
 * Access-Control-Allow-Headers omits both x-api-key and *.
 */
export function preflightRefusesApiKey(res: Res): boolean {
  if (res.status === 0) return false;
  if (res.status >= 400) return true;
  if (res.status < 200 || res.status >= 300) return false;
  const raw = res.headers?.["access-control-allow-headers"] ?? "";
  const allowed = new Set(
    raw
      .split(",")
      .map((header) => header.trim().toLowerCase())
      .filter(Boolean)
  );
  return !allowed.has("x-api-key") && !allowed.has("*");
}

function responseLeaksSecret(responses: Res[], secrets: string[]): boolean {
  return secrets.some(
    (secret) =>
      secret.length > 0 &&
      responses.some(
        (res) =>
          res.text.includes(secret) ||
          Object.values(res.headers ?? {}).some((value) => value.includes(secret))
      )
  );
}

async function whoIsCalling(ctx: AccessContext): Promise<void> {
  const { base, model, t, key, gateway } = ctx;
  t.expect("[R1] /health is public", await call("GET", `${base}/health`), 200);
  for (const entity of model.entities)
    t.expect(`[R1] ${entity.name}: no credential`, await call("GET", base + entity.route), 401);
  const targetRoute = model.entities[0]?.route ?? gateway?.probeRoute;
  if (model.entities.length === 0 && targetRoute)
    t.expect(`[R1] ${targetRoute}: no credential`, await call("GET", base + targetRoute), 401);
  if (!targetRoute) return;
  for (const bad of ctx.badTokens ?? [])
    t.expect(`[R2] ${bad.label}`, await call("GET", base + targetRoute, { headers: bad.headers }), 401);
  const badKeyStatuses = gateway ? [401, 403] : [401];
  t.expect(
    "[R5] a key that is not the service's key",
    await call("GET", base + targetRoute, { headers: { "x-api-key": "apso-access-wrong-key" } }),
    ...badKeyStatuses
  );
  t.expect("[R13] the service's key is a service caller", await call("GET", base + targetRoute, { headers: key }), 200);
  const userHeaders = ctx.user?.({ tenant: "1" }) ?? gateway?.userToken;
  if (userHeaders)
    t.expect(
      "[R14] a wrong key is refused even with a valid user token",
      await call("GET", base + targetRoute, { headers: { ...userHeaders, "x-api-key": "apso-access-wrong-key" } }),
      ...badKeyStatuses
    );
}

/**
 * Run platform gateway cases R15 to R20 against a deployed service URL.
 */
async function gatewayCases(ctx: AccessContext): Promise<void> {
  const { base, model, t, key, gateway } = ctx;
  if (!gateway) return;
  const targetRoute = model.entities[0]?.route ?? gateway.probeRoute;
  if (!targetRoute) {
    t.assert("[R15] deployed service has a protected route to test", false, "no entity route or probe route configured");
    return;
  }

  const responses: Res[] = [];
  const now = Math.floor(Date.now() / 1000);
  const outsideKey = generateKeyPairSync("ec", { namedCurve: "P-256" });

  // R15: a valid API key reaches the deployed service as a service caller.
  const validKeyRes = await call("GET", base + targetRoute, { headers: key });
  responses.push(validKeyRes);
  t.expect("[R15] gateway accepts a valid API key as a service caller", validKeyRes, 200);

  // R16: an API key or service token for a different service gets a refusal.
  const otherKeyRes = await call("GET", base + targetRoute, { headers: gateway.otherServiceKey });
  responses.push(otherKeyRes);
  t.expect("[R16] gateway refuses an API key belonging to another service", otherKeyRes, 401, 403);

  if (gateway.otherServiceToken) {
    const otherTokenRes = await call("GET", base + targetRoute, { headers: gateway.otherServiceToken });
    responses.push(otherTokenRes);
    t.expect("[R16] service refuses a service token issued for another service", otherTokenRes, 401, 403);
  }

  const expiredOtherToken = sign(
    {
      iss: "https://gateway.apso.invalid",
      aud: "svc_other_service",
      sub: "apikey:other_service",
      iat: now - 120,
      exp: now - 60,
    },
    "ES256",
    outsideKey.privateKey,
    { kid: "other" }
  );
  const expiredRes = await call("GET", base + targetRoute, {
    headers: { "x-apso-service-token": expiredOtherToken },
  });
  responses.push(expiredRes);
  t.expect("[R16] expired or wrong-service token header is refused", expiredRes, 401, 403);

  // R17: a forged service token header from an outside caller is never trusted.
  const forgedJunkRes = await call("GET", base + targetRoute, {
    headers: { "x-apso-service-token": "not.a.valid.token" },
  });
  responses.push(forgedJunkRes);
  t.expect("[R17] forged x-apso-service-token header with garbage value is refused", forgedJunkRes, 401, 403);

  const forgedSignedToken = sign(
    {
      iss: "https://evil.example",
      aud: base,
      sub: "apikey:forged",
      iat: now,
      exp: now + 60,
    },
    "ES256",
    outsideKey.privateKey,
    { kid: "forged" }
  );
  const forgedSignedRes = await call("GET", base + targetRoute, {
    headers: { "x-apso-service-token": forgedSignedToken },
  });
  responses.push(forgedSignedRes);
  t.expect("[R17] forged x-apso-service-token signed by an outside key is refused", forgedSignedRes, 401, 403);

  const forgedNoneToken = sign(
    {
      iss: "https://evil.example",
      aud: base,
      sub: "apikey:forged",
      iat: now,
      exp: now + 60,
    },
    "none",
    ""
  );
  const forgedNoneRes = await call("GET", base + targetRoute, {
    headers: { "x-apso-service-token": forgedNoneToken },
  });
  responses.push(forgedNoneRes);
  t.expect('[R17] forged x-apso-service-token with alg "none" is refused', forgedNoneRes, 401, 403);

  const overwriteRes = await call("GET", base + targetRoute, {
    headers: { ...key, "x-apso-service-token": "forged.caller.token" },
  });
  responses.push(overwriteRes);
  t.expect("[R17] gateway overwrites a caller-supplied x-apso-service-token when a valid key is sent", overwriteRes, 200);

  // R18: a request with no key reaches the service, and the service gives the answer.
  const healthRes = await call("GET", `${base}/health`);
  responses.push(healthRes);
  t.expect("[R18] request with no API key reaches /health", healthRes, 200);

  const noKeyRes = await call("GET", base + targetRoute, {
    headers: { "x-request-id": `apso-access-r18-${randomUUID()}` },
  });
  responses.push(noKeyRes);
  t.expect("[R18] request with no API key reaches the service and gets 401", noKeyRes, 401);

  if (gateway.userToken) {
    const userRes = await call("GET", base + targetRoute, { headers: gateway.userToken });
    responses.push(userRes);
    t.expect("[R18] request with no API key and a valid user token reaches the service", userRes, 200);
  }

  // R19: a browser preflight that asks for the x-api-key header gets a refusal.
  const preflightRes = await call("OPTIONS", base + targetRoute, {
    headers: {
      origin: "https://browser.example",
      "access-control-request-method": "GET",
      "access-control-request-headers": "x-api-key",
    },
  });
  responses.push(preflightRes);
  t.assert(
    "[R19] browser CORS preflight requesting x-api-key is refused",
    preflightRefusesApiKey(preflightRes),
    `status ${preflightRes.status}, allow-headers: ${preflightRes.headers?.["access-control-allow-headers"] ?? "(none)"}`
  );

  // R20: deployed service enforces the guard, exposes no key table, and leaks no secret keys.
  t.expect("[R20] deployed service enforces the generated guard on protected routes", noKeyRes, 401);

  const declaredRoutes = new Set(model.entities.map((entity) => entity.route.toLowerCase()));
  const exposedPaths: string[] = [];
  for (const candidate of KEY_TABLE_PATHS) {
    if (declaredRoutes.has(candidate.toLowerCase())) continue;
    const probe = await call("GET", base + candidate, { headers: key });
    responses.push(probe);
    if (probe.status >= 200 && probe.status < 300) exposedPaths.push(`${candidate} (${probe.status})`);
  }
  t.assert(
    "[R20] deployed service exposes no platform API key table route",
    exposedPaths.length === 0,
    exposedPaths.length > 0 ? `exposed: ${exposedPaths.join(", ")}` : ""
  );

  t.assert(
    "[R20] deployed service responses do not echo API key or token secrets",
    !responseLeaksSecret(responses, gateway.secrets ?? []),
    "response body or header echoed a secret value"
  );

  if (gateway.directUrl) {
    const directRes = await call("GET", `${gateway.directUrl}${targetRoute}`, { headers: key });
    t.expect(
      "[R20] direct service origin refuses raw x-api-key without a gateway service token",
      directRes,
      401
    );
  }
}

/**
 * The roles the test callers hold: every role a permissions list names, so a
 * role check does not hide a tenant check. Bypass roles are left out.
 */
function callerRoles(model: AccessModel): string[] {
  const bypass = new Set(model.entities.flatMap((e) => e.scope?.bypassRoles ?? []));
  const roles = model.entities.flatMap((e) => [
    ...Object.values(e.permissions ?? {}).flat(),
    ...(e.agentReaders ?? []),
  ]);
  return [...new Set(roles)].filter((role): role is string => typeof role === "string" && role.length > 0 && !bypass.has(role));
}

/** The string message of a JSON error body, in any generated language. */
function errorMessage(res: Res): string | undefined {
  return [res.json?.message, res.json?.detail, res.json?.error].find((value) => typeof value === "string");
}

/** A refused embed names the relation and lists the embeddable relations. */
const notEmbeddable = (res: Res, name: string) => {
  const message = errorMessage(res);
  return res.status === 400 && message !== undefined && message.includes(`'${name}' cannot be embedded`) && message.includes("Embeddable relations:");
};

/** True for the 400 an unknown inner embed with no filter gets before its name is checked (@apso/postgrest-request 1.2). The text must match in full. */
export const innerEmbedRefused = (res: Res, name: string): boolean =>
  res.status === 400 && res.json?.message === `Inner embed '${name}' requires a filter on that embed.`;

/** The message of a JSON error body (message in TypeScript, detail in Python, error in Go), or the text itself. */
const messageOf = (text: string | undefined): string => {
  try {
    const body = JSON.parse(text ?? "");
    return body?.message ?? body?.detail ?? body?.error ?? text ?? "";
  } catch {
    return text ?? "";
  }
};

/** True for the 400 a PostgREST-only service gives a nestjsx parameter: it names the parameter. */
const refused = (res: Res, parameter: string) => {
  const message = errorMessage(res);
  return res.status === 400 && message !== undefined && message.includes(`'${parameter}'`) && /PostgREST/.test(message);
};

/**
 * A PostgREST-only service answers 400 to each nestjsx query parameter and
 * says what to send instead. One case per parameter, in every language.
 */
export async function nestjsxRefused(ctx: AccessContext): Promise<void> {
  const { base, model, t, key } = ctx;
  const entity = model.entities.find((e) => e.scope) ?? model.entities[0];
  if (!entity) return;
  const url = base + entity.route;
  const relation = entity.relations[0]?.property ?? "x";
  const parameters: [string, string][] = [
    ["fields", "id"],
    ["filter", "id||$notnull"],
    ["or", "id||$notnull"],
    ["join", relation],
    ["sort", "id,DESC"],
    ["s", JSON.stringify({ id: { $notnull: true } })],
    ["per_page", "1000"],
    ["page", "1"],
    ["cache", "0"],
  ];
  for (const [parameter, value] of parameters) {
    const res = await call("GET", `${url}?${parameter}=${enc(value)}`, { headers: key });
    t.assert(`[R7] ${entity.name}: the nestjsx parameter ${parameter} is refused with a 400 that names it`, refused(res, parameter), `${res.status} ${res.text.slice(0, 300)}`);
  }
  const array = await call("GET", `${url}?filter[]=${enc("id||$notnull")}`, { headers: key });
  t.assert(`[R7] ${entity.name}: a nestjsx parameter sent as an array is refused with a 400`, refused(array, "filter"), `${array.status} ${array.text.slice(0, 300)}`);
  const byId = await call("GET", `${url}/${(entity.keys ?? ["id"]).map(() => "1").join("/")}?join=${enc(relation)}`, { headers: key });
  t.assert(`[R7] ${entity.name}: a nestjsx parameter on a read by id is refused with a 400`, refused(byId, "join"), `${byId.status} ${byId.text.slice(0, 300)}`);
  t.expect(`[R7] ${entity.name}: the X-Crud-Dialect: nestjsx header is refused with a 400`, await call("GET", url, { headers: { ...key, "x-crud-dialect": "nestjsx" } }), 400);
  const user = ctx.user?.({ tenant: "1", roles: callerRoles(model) });
  if (user) t.expect(`[R7] ${entity.name}: a nestjsx parameter from a signed-in caller is refused with a 400`, await call("GET", `${url}?filter=${enc("id||$notnull")}`, { headers: user }), 400);
  const plain = await call("GET", `${url}?limit=1`, { headers: key });
  t.assert(`[R7] ${entity.name}: a list is a JSON array with a Content-Range header`, plain.status === 200 && Array.isArray(plain.json) && /^(\d+-\d+|\*)\/(\d+|\*)$/.test(plain.range ?? ""), `${plain.status} Content-Range ${plain.range} ${plain.text.slice(0, 200)}`);
}

async function tenantScope(ctx: AccessContext, entity: AccessEntity, a: Tenant, b: Tenant, asA: Headers): Promise<void> {
  const { base, model, t, key } = ctx;
  const url = base + entity.route;
  const mine = a.rows[entity.name];
  const other = b.rows[entity.name];
  const col = entity.scope!.field;
  const [mineValue, theirValue] = [String(mine[col]), String(other[col])];
  const n = entity.name;

  // R6
  const plain = await call("GET", url, { headers: asA });
  const own = rowsOf(plain.json);
  t.assert(`[R6] ${n}: a caller lists its own row and not the other tenant's`, plain.status === 200 && own.some((r) => String(r.id) === String(mine.id)) && !own.some((r) => String(r.id) === String(other.id)), `${plain.status} ${plain.text.slice(0, 200)}`);
  const ownCount = rangeTotal(plain) ?? own.length;
  t.expect(`[R6] ${n}: read another tenant's row by id`, await call("GET", `${url}/${other.id}`, { headers: asA }), 403, 404);
  // appendOnlyCases checks the unsupported write methods.
  if (!entity.appendOnly) {
    t.expect(`[R6] ${n}: update another tenant's row`, await call("PATCH", `${url}/${other.id}`, { headers: asA, body: payloadFor(entity, 7) }), 403, 404);
    t.expect(`[R6] ${n}: replace another tenant's row`, await call("PUT", `${url}/${other.id}`, { headers: asA, body: payloadFor(entity, 7) }), 403, 404, 405);
    t.expect(`[R6] ${n}: delete another tenant's row`, await call("DELETE", `${url}/${other.id}`, { headers: asA }), 403, 404);
    const still = await call("GET", `${url}/${other.id}`, { headers: key });
    t.assert(`[R6] ${n}: the other tenant's row is unchanged after those attempts`, still.status === 200 && [col, ...Object.keys(entity.payload)].every((k) => JSON.stringify(still.json?.[k]) === JSON.stringify(other[k])), `${still.status} ${still.text.slice(0, 200)}`);
  }
  const all = await call("GET", `${url}?limit=1000`, { headers: key });
  t.assert(`[R10] ${n}: a service caller lists both tenants' rows`, all.status === 200 && [mine, other].every((row) => rowsOf(all.json).some((r) => String(r.id) === String(row.id))), `${all.status} ${all.text.slice(0, 200)}`);

  // R7
  const harmless = await call("GET", `${url}?select=${enc("*")}`, { headers: { ...asA, ...POSTGREST } });
  if (harmless.status >= 400)
    ctx.warn?.(`${n}: a harmless PostgREST-dialect request (select=*) answered ${harmless.status}, so the PostgREST cases on this entity were refused before they could test the tenant filter`);
  for (const attempt of widenAttempts(model, entity, mineValue, theirValue, String(other.id))) {
    const res = await call("GET", attempt.query ? `${url}?${attempt.query}` : url, { headers: { ...asA, ...attempt.headers } });
    if (res.status >= 500) ctx.warn?.(`${n}: GET ${entity.route}?${attempt.query} answered ${res.status}`);
    t.assert(`[R7] ${n}: ${attempt.name} (${res.status})`, widened(model, entity, res, b.rows, ownCount) === "", `GET ${entity.route}?${attempt.query} ${widened(model, entity, res, b.rows, ownCount)}`);
  }
  for (const { name, query } of [
    { name: "a column filter", query: `${col}=${enc(`eq.${theirValue}`)}` },
    { name: "an or group", query: `or=${enc(`(id.eq.${other.id},${col}.eq.${theirValue})`)}` },
    { name: "a select", query: `select=${enc("*")}` },
    ...entity.relations.map((r) => ({ name: `select embed ${r.property}`, query: `select=${enc(`*,${r.property}(*)`)}` })),
  ])
    t.expect(`[R7] ${n}: read another tenant's row by id with ${name}`, await call("GET", `${url}/${other.id}?${query}`, { headers: asA }), 400, 403, 404);

  // The count a list reports is a second way to learn about rows: it must
  // cover the caller's rows only, whatever the query asks for.
  {
    const exact = { prefer: "count=exact" };
    const counts: [string, string, number][] = [
      ["a plain list", "", ownCount],
      ["a count-only request (limit=0)", "limit=0", ownCount],
      ["a filter that lists both tenants", `${col}=${enc(`in.(${mineValue},${theirValue})`)}`, ownCount],
      ["an or group that names the other tenant's row", `or=${enc(`(${rowCondition(entity, mine)},${rowCondition(entity, other)})`)}`, 1],
      [
        "a filter on the other tenant's row id",
        entity.keys ? `and=${enc(`(${entity.keys.map((k) => `${k}.eq.${other[k]}`).join(",")})`)}` : `id=${enc(`eq.${other.id}`)}`,
        0,
      ],
    ];
    for (const [name, query, expected] of counts) {
      const res = await call("GET", query ? `${url}?${query}` : url, { headers: { ...asA, ...exact } });
      t.assert(`[R6,R7] ${n}: the Content-Range count of ${name} is the caller's rows only`, [200, 206].includes(res.status) && rangeTotal(res) === expected, `GET ${entity.route}?${query} answered ${res.status} with Content-Range ${res.range}; expected a total of ${expected}`);
    }
    const every = await call("GET", `${url}?limit=0`, { headers: { ...key, ...exact } });
    t.assert(`[R10] ${n}: a service caller's Content-Range count covers both tenants`, every.status === 200 && (rangeTotal(every) ?? 0) >= ownCount + 1, `${every.status} Content-Range ${every.range}`);
  }

  // R8: whatever a body says, a written row stays with the caller. For a
  // scopeBy field the value is the tenant; for a path through a parent it is
  // the caller's parent row.
  {
    const [myValue, theirs] = [mine[col], other[col]];
    const watched = [col, ...Object.keys(entity.payload)];
    const stored = async (label: string, id: unknown) => {
      const row = await call("GET", `${url}/${id}`, { headers: key });
      t.assert(label, row.status === 200 && String(row.json?.[col]) === mineValue, `${col}=${row.json?.[col]} (${row.status})`);
    };
    const made: unknown[] = [];
    // The relation whose foreign key is the scope column.
    const relation = entity.relations.find((r) => `${r.property}Id` === col)?.property;
    const upper = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
    const namings: [string, Row][] = [
      ["names another tenant", { [col]: theirs }],
      ["names another tenant as text", { [col]: String(theirs) }],
      ["names another tenant as an object in the column", { [col]: { id: theirs } }],
      ["names another tenant beside an empty bulk list", { [col]: theirs, bulk: [] }],
      [`names another tenant as ${upper(col)}`, { [upper(col)]: theirs }],
      ...(snakeCase(col) === col ? [] : [[`names another tenant as ${snakeCase(col)}`, { [snakeCase(col)]: theirs }] as [string, Row]]),
      ["carries the id of another tenant's row", { id: other.id }],
      ...(relation
        ? ([
            [`names another tenant through ${relation}`, { [relation]: { id: theirs } }],
            [`names its own tenant in the column and another through ${relation}`, { [col]: myValue, [relation]: { id: theirs } }],
            [`names another tenant through ${relation} as a list`, { [relation]: [{ id: theirs }] }],
            [`names another tenant through ${relation} as a bare id`, { [relation]: theirs }],
            [`names another tenant through ${upper(relation)}`, { [upper(relation)]: { id: theirs } }],
          ] as [string, Row][])
        : []),
    ];
    let k = 10;
    for (const [what, extra] of namings) {
      k += 1;
      // A row scoped through its parent names the caller's own parent first.
      const body = (i: number): Row => ({ ...payloadFor(entity, i), ...parentsOf(entity, a), ...(entity.scope!.parent ? { [col]: myValue } : {}), ...extra });
      const created = await call("POST", url, { headers: asA, body: body(k * 10) });
      if (created.status >= 400 && created.status < 500) t.assert(`[R8] ${n}: a create body that ${what} is refused (${created.status})`, true);
      else if (t.expect(`[R8] ${n}: create with a body that ${what}`, created, 200, 201)) {
        made.push(created.json?.id);
        await stored(`[R8] ${n}: a create body that ${what} is stored in the caller's tenant`, created.json?.id);
      }
      const bulk = await call("POST", `${url}/bulk`, { headers: asA, body: { bulk: [body(k * 10 + 1), body(k * 10 + 2)] } });
      const bulkRows: Row[] = Array.isArray(bulk.json) ? bulk.json : [];
      if (bulk.status === 200 || bulk.status === 201) {
        for (const row of bulkRows) {
          made.push(row.id);
          await stored(`[R8] ${n}: a bulk create that ${what} is stored in the caller's tenant`, row.id);
        }
        t.assert(`[R8] ${n}: a bulk create that ${what} answers with its rows`, bulkRows.length > 0, bulk.text.slice(0, 200));
      } else t.assert(`[R8] ${n}: a bulk create that ${what} is refused (${bulk.status})`, bulk.status >= 400 && bulk.status < 500, bulk.text.slice(0, 200));
      for (const [method, verb] of entity.appendOnly ? [] : [["PATCH", "update"], ["PUT", "replace"]]) {
        const res = await call(method, `${url}/${mine.id}`, { headers: asA, body: body(1) });
        t.assert(`[R8] ${n}: ${verb} own row with a body that ${what} (${res.status})`, res.status < 500 && res.status !== 0, res.text.slice(0, 200));
        await stored(`[R8] ${n}: after a ${verb} with a body that ${what} the row is still in the caller's tenant`, mine.id);
      }
      const theirsNow = await call("GET", `${url}/${other.id}`, { headers: key });
      const untouched = theirsNow.status === 200 && watched.every((w) => JSON.stringify(theirsNow.json?.[w]) === JSON.stringify(other[w]));
      t.assert(`[R8] ${n}: bodies that ${what} leave the other tenant's row as it was`, untouched, `${theirsNow.status} ${theirsNow.text.slice(0, 200)}`);
      // Put both rows back if a write moved them, so one failure does not cause others.
      if (entity.appendOnly) continue;
      if (!untouched) await call("PATCH", `${url}/${other.id}`, { headers: key, body: pick(other, watched) });
      await call("PATCH", `${url}/${mine.id}`, { headers: key, body: { [col]: myValue } });
    }
    if (!entity.appendOnly) {
      const steal = await call("PATCH", `${url}/${other.id}`, { headers: asA, body: { [col]: myValue } });
      t.expect(`[R8] ${n}: move another tenant's row into the caller's tenant`, steal, 403, 404);
      const theirsAfter = await call("GET", `${url}/${other.id}`, { headers: key });
      t.assert(`[R8] ${n}: that row is still the other tenant's`, theirsAfter.status === 200 && String(theirsAfter.json?.[col]) === theirValue, `${col}=${theirsAfter.json?.[col]}`);
      for (const id of made)
        if (id !== undefined && ![String(mine.id), String(other.id)].includes(String(id))) await call("DELETE", `${url}/${id}`, { headers: key });
    }
  }

  // R9
  if (ctx.user) {
    const noTenant = ctx.user({});
    t.expect(`[R9] ${n}: a caller with no tenant cannot list`, await call("GET", url, { headers: noTenant }), 403);
    t.expect(`[R9] ${n}: a caller with no tenant cannot read a row`, await call("GET", `${url}/${mine.id}`, { headers: noTenant }), 403, 404);
    t.expect(`[R9] ${n}: a caller with no tenant cannot create`, await call("POST", url, { headers: noTenant, body: { ...payloadFor(entity, 31), ...parentsOf(entity, a) } }), 403);
  }

  // R10
  if (ctx.user && ctx.roles && entity.scope!.bypassRoles.length > 0) {
    const bypass = await call("GET", `${url}?limit=1000`, { headers: ctx.user({ tenant: a.value, roles: [entity.scope!.bypassRoles[0]] }) });
    t.assert(`[R10] ${n}: the "${entity.scope!.bypassRoles[0]}" role the schema names lists another tenant's row`, bypass.status === 200 && rowsOf(bypass.json).some((r) => String(r.id) === String(other.id)), `${bypass.status} ${bypass.text.slice(0, 200)}`);
    const not = await call("GET", `${url}?limit=1000`, { headers: ctx.user({ tenant: a.value, roles: ["apso-access-no-such-role"] }) });
    t.assert(`[R10] ${n}: a role the schema does not name stays in its tenant`, not.status !== 200 || !rowsOf(not.json).some((r) => String(r.id) === String(other.id)), `${not.status} ${not.text.slice(0, 200)}`);
  }
}

const pick = (row: Row, keys: string[]): Row => Object.fromEntries(keys.map((k) => [k, row[k]]));

const parentsOf = (entity: AccessEntity, tenant: Tenant): Row =>
  Object.fromEntries(entity.parents.map((p) => [p.property, tenant.rows[p.entity]?.id]));

/** An entity with no scopeBy must not hand out scoped rows through a join. */
async function joinsFromShared(ctx: AccessContext, entity: AccessEntity, b: Tenant, asA: Headers): Promise<void> {
  const { base, model, t } = ctx;
  const scoped = (name: string) => Boolean(model.entities.find((e) => e.name === name)?.scope);
  const attempts: Attempt[] = [];
  for (const relation of entity.relations) {
    const target = model.entities.find((e) => e.name === relation.entity);
    const reachesScoped = scoped(relation.entity) || (target?.relations ?? []).some((second) => scoped(second.entity));
    if (!reachesScoped) continue;
    attempts.push(...relationLoads(model, relation).map((a) => ({ ...a, query: `${a.query}&limit=1000` })));
    // Refused, not answered with the relation left out: the caller is told the load is not allowed.
    if (scoped(relation.entity))
      t.expect(`[R7] ${entity.name} (not scoped): a select embed of ${relation.property}, whose rows are tenant-scoped, is refused`, await call("GET", `${base}${entity.route}?select=${enc(`*,${relation.property}(*)`)}`, { headers: asA }), 403);
    // A relation the caller may not load is a 403 (above); a name that is no embeddable relation is a 400 that lists them.
    {
      const missing = `${relation.property}_apso_access_absent`;
      for (const inner of [false, true]) {
        const select = `*,${missing}${inner ? "!inner" : ""}(*)`;
        // Give the inner embed its required filter so the case checks the relation name.
        const query = new URLSearchParams({ select, ...(inner ? { [`${missing}.id`]: "eq.1" } : {}) });
        const res = await call("GET", `${base}${entity.route}?${query}`, { headers: asA });
        t.assert(`[R7] ${entity.name} (not scoped): a select embed of ${select.slice(2)}, which is no relation, is a 400 that lists the embeddable relations`, notEmbeddable(res, missing), `${res.status} ${res.text.slice(0, 300)}`);
      }
    }
    // A filter on a field of the other tenant's row must not say whether it matched.
    const theirs = target && b.rows[target.name];
    if (target?.scope && theirs) {
      const told = await oracle(base + entity.route, asA, relation.property, target, theirs);
      t.assert(`[R7] ${entity.name} (not scoped): a filter on a field of ${relation.property} does not reveal another tenant's values`, told === "", `GET ${entity.route} ${told}`);
    }
  }
  // With no join at all: a service that loads relations on every read leaks here.
  const plain = await call("GET", `${base}${entity.route}?limit=1000`, { headers: asA });
  t.assert(`[R6] ${entity.name} (not scoped): a list holds no other tenant's scoped rows (${plain.status})`, widened(model, entity, plain, b.rows, 0) === "", `GET ${entity.route}?limit=1000 ${widened(model, entity, plain, b.rows, 0)}`);
  for (const attempt of attempts) {
    const res = await call("GET", `${base}${entity.route}?${attempt.query}`, { headers: { ...asA, ...attempt.headers } });
    t.assert(`[R7] ${entity.name} (not scoped): ${attempt.name} (${res.status})`, widened(model, entity, res, b.rows, 0) === "", `GET ${entity.route}?${attempt.query} ${widened(model, entity, res, b.rows, 0)}`);
    const theirs = b.rows[entity.name];
    if (!theirs) continue;
    const one = await call("GET", `${base}${entity.route}/${theirs.id}?${attempt.query}`, { headers: { ...asA, ...attempt.headers } });
    // A read by id answers one row; widened checks lists.
    const problem = widened(model, entity, { ...one, json: [one.json] }, b.rows, 0);
    t.assert(`[R7] ${entity.name} (not scoped): by id, ${attempt.name} (${one.status})`, problem === "", `GET ${entity.route}/${theirs.id}?${attempt.query} ${problem}`);
  }
}

/**
 * A body must not reach another tenant's row through a relation: naming the
 * row under a relation of the caller's own row, or of a shared row, must not
 * move it or change its fields.
 */
async function relationWrites(ctx: AccessContext, entity: AccessEntity, a: Tenant, b: Tenant, asA: Headers): Promise<void> {
  const { base, model, t, key } = ctx;
  const mine = a.rows[entity.name];
  const url = base + entity.route;
  for (const relation of entity.relations) {
    const target = model.entities.find((e) => e.name === relation.entity);
    const theirs = target?.scope && b.rows[target.name];
    if (!target || !theirs) continue;
    const watched = [target.scope!.field, ...Object.keys(target.payload)];
    const text = target.fields.find((f) => typeof target.payload[f.name] === "string" && !f.is_email && TEXT.has(f.type as string))?.name;
    const item: Row = { id: theirs.id, ...(text ? { [text]: "apso-access-changed" } : {}) };
    const fresh: Row = { ...payloadFor(entity, 51), ...parentsOf(entity, a), ...(entity.scope?.parent ? { [entity.scope.field]: mine[entity.scope.field] } : {}) };
    const writes: [string, string, string, Row][] = [
      ...(entity.appendOnly
        ? []
        : ([
            ["update", "PATCH", `${url}/${mine.id}`, {}],
            ["replace", "PUT", `${url}/${mine.id}`, { ...fresh, ...payloadFor(entity, 1) }],
          ] as [string, string, string, Row][])),
      ["create", "POST", url, fresh],
    ];
    for (const [shape, value] of [["a list", [item]], ["an object", item]] as [string, unknown][]) {
      for (const [verb, method, to, body] of writes) {
        const res = await call(method, to, { headers: asA, body: { ...body, [relation.property]: value } });
        if (res.status >= 500) ctx.warn?.(`${entity.name}: ${method} with ${relation.property} in the body answered ${res.status}`);
        const now = await call("GET", `${base}${target.route}/${theirs.id}`, { headers: key });
        const untouched = now.status === 200 && watched.every((w) => JSON.stringify(now.json?.[w]) === JSON.stringify(theirs[w]));
        t.assert(`[R8] ${entity.name}: a ${verb} that names another tenant's ${target.name} under ${relation.property} as ${shape} leaves that row as it was (${res.status})`, untouched, `${now.status} ${now.text.slice(0, 200)}`);
        // Put the rows back before deleting the new one, so one failure does not cause others.
        // An appendOnly row cannot be changed or deleted, so it is left as it is.
        if (!untouched && !target.appendOnly) await call("PATCH", `${base}${target.route}/${theirs.id}`, { headers: key, body: pick(theirs, watched) });
        const own = a.rows[target.name];
        if (own && !target.appendOnly) await call("PATCH", `${base}${target.route}/${own.id}`, { headers: key, body: pick(own, watched) });
        if (method === "POST" && !entity.appendOnly && res.json?.id !== undefined && String(res.json.id) !== String(mine.id)) await call("DELETE", `${url}/${res.json.id}`, { headers: key });
      }
    }
  }
}

const upperFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** True when a stored row's foreign key names the row with this id. */
const names = (row: Row | undefined, fk: string, id: unknown): boolean =>
  row !== undefined && row[fk] !== null && row[fk] !== undefined && String(row[fk]) === String(id);

/** A row as stored, read by a service caller. */
async function storedRow(ctx: AccessContext, url: string): Promise<Row | undefined> {
  const res = await call("GET", url, { headers: ctx.key });
  return res.json;
}

/**
 * A foreign key to a tenant-scoped entity must name a row the caller can
 * read (R8), and a stored key that names another tenant's row must not carry
 * that row into a response (R7). Runs for every such key of `entity` other
 * than its own scope column, with every body shape the tenant cases use.
 */
async function foreignKeys(ctx: AccessContext, entity: AccessEntity, a: Tenant, b: Tenant, asA: Headers, asB: Headers): Promise<void> {
  const { base, model, t, key } = ctx;
  const mine = a.rows[entity.name];
  const url = base + entity.route;
  const n = entity.name;
  const upper = upperFirst;
  for (const relation of entity.relations) {
    const fk = relation.fk;
    const target = model.entities.find((e) => e.name === relation.entity);
    if (!fk || !target?.scope || fk === entity.scope?.field) continue;
    const [own, theirs] = [a.rows[target.name], b.rows[target.name]];
    if (!own || !theirs) continue;
    const p = relation.property;
    const what = `another tenant's ${target.name}`;
    const required = entity.parents.some((parent) => parent.property === fk);
    const made: unknown[] = [];
    const fresh = (i: number): Row => ({
      ...payloadFor(entity, i),
      ...parentsOf(entity, a),
      ...(entity.scope?.parent ? { [entity.scope.field]: mine[entity.scope.field] } : {}),
    });
    // An appendOnly entity has no update or replace route, so only its creates are sent.
    const writable = !entity.appendOnly;
    const restore: [string, string, { headers: Headers; body: Row }] = ["PATCH", `${url}/${mine.id}`, { headers: key, body: { [fk]: mine[fk] ?? null } }];

    // R8: the plain forms are refused with 403, in every language.
    const plain = { [fk]: theirs.id };
    t.expect(`[R8] ${n}: a create that names ${what} in ${fk} is refused`, await call("POST", url, { headers: asA, body: { ...fresh(61), ...plain } }), 403);
    if (writable) {
      t.expect(`[R8] ${n}: an update that names ${what} in ${fk} is refused`, await call("PATCH", `${url}/${mine.id}`, { headers: asA, body: plain }), 403);
      t.expect(`[R8] ${n}: a replace that names ${what} in ${fk} is refused`, await call("PUT", `${url}/${mine.id}`, { headers: asA, body: { ...fresh(1), ...plain } }), 403, 405);
    }
    if (writable) await call(...restore);

    // R8: whatever the body's shape, the reference is never stored.
    const namings: [string, Row][] = [
      [`in ${fk}`, plain],
      [`in ${fk} as text`, { [fk]: String(theirs.id) }],
      [`as an object in ${fk}`, { [fk]: { id: theirs.id } }],
      [`in ${fk} beside an empty bulk list`, { [fk]: theirs.id, bulk: [] }],
      [`as ${upper(fk)}`, { [upper(fk)]: theirs.id }],
      ...(snakeCase(fk) === fk ? [] : [[`as ${snakeCase(fk)}`, { [snakeCase(fk)]: theirs.id }] as [string, Row]]),
      [`through ${p}`, { [p]: { id: theirs.id } }],
      [`through ${p} beside its own ${target.name} in ${fk}`, { [fk]: own.id, [p]: { id: theirs.id } }],
      [`through ${p} as a list`, { [p]: [{ id: theirs.id }] }],
      [`through ${p} as a bare id`, { [p]: theirs.id }],
      [`through ${upper(p)}`, { [upper(p)]: { id: theirs.id } }],
    ];
    let k = 62;
    for (const [how, extra] of namings) {
      k += 3;
      const created = await call("POST", url, { headers: asA, body: { ...fresh(k), ...extra } });
      if (created.json?.id !== undefined && created.status < 300) made.push(created.json.id);
      t.assert(`[R8] ${n}: a create that names ${what} ${how} does not store that reference (${created.status})`, created.status !== 0 && created.status < 500 && (created.status >= 400 || !names(await storedRow(ctx, `${url}/${created.json?.id}`), fk, theirs.id)), created.text.slice(0, 200));
      const bulk = await call("POST", `${url}/bulk`, { headers: asA, body: { bulk: [{ ...fresh(k + 1), [fk]: own.id }, { ...fresh(k + 2), ...extra }] } });
      const bulkRows: Row[] = bulk.status < 300 && Array.isArray(bulk.json) ? bulk.json : [];
      let kept = false;
      for (const row of bulkRows) {
        made.push(row.id);
        kept = kept || names(await storedRow(ctx, `${url}/${row.id}`), fk, theirs.id);
      }
      t.assert(`[R8] ${n}: a bulk create with a row that names ${what} ${how} does not store that reference (${bulk.status})`, bulk.status !== 0 && bulk.status < 500 && !kept, bulk.text.slice(0, 200));
      for (const [method, verb, body] of (writable ? [["PATCH", "update", extra], ["PUT", "replace", { ...fresh(1), ...extra }]] : []) as [string, string, Row][]) {
        const res = await call(method, `${url}/${mine.id}`, { headers: asA, body });
        t.assert(`[R8] ${n}: ${verb === "update" ? "an" : "a"} ${verb} that names ${what} ${how} does not store that reference (${res.status})`, res.status !== 0 && res.status < 500 && !names(await storedRow(ctx, `${url}/${mine.id}`), fk, theirs.id), res.text.slice(0, 200));
        await call(...restore);
      }
    }

    // R8: the caller's own row, and no row at all, are still accepted.
    const ok = await call("POST", url, { headers: asA, body: { ...fresh(98), [fk]: own.id } });
    if (t.expect(`[R8] ${n}: a create that names its own tenant's ${target.name} in ${fk}`, ok, 200, 201)) made.push(ok.json?.id);
    if (writable) {
      t.expect(`[R8] ${n}: an update that names its own tenant's ${target.name} in ${fk}`, await call("PATCH", `${url}/${mine.id}`, { headers: asA, body: { [fk]: own.id } }), 200);
      if (!required) t.expect(`[R8] ${n}: an update that sets ${fk} to null`, await call("PATCH", `${url}/${mine.id}`, { headers: asA, body: { [fk]: null } }), 200);
    }
    if (writable) await call(...restore);

    // R7: a row written by a service caller that names the other tenant's row.
    const seeded = await call("POST", url, { headers: key, body: { ...fresh(99), ...(entity.scope && !entity.scope.parent ? { [entity.scope.field]: mine[entity.scope.field] } : {}), [fk]: theirs.id } });
    if (t.assert(`[R7] ${n}: a service caller stores a row that names ${what} in ${fk} (${seeded.status})`, seeded.status < 300 && names(seeded.json, fk, theirs.id), seeded.text.slice(0, 200))) {
      const row = seeded.json as Row;
      made.push(row.id);
      const select = (embed: string) => `select=${enc(embed)}`;
      const loads: [string, string][] = [
        [`select embed ${p}`, select(`*,${p}(*)`)],
        [`select embed ${p} with chosen columns`, select(`id,${p}(id)`)],
        [`select embed ${p} under an alias`, select(`*,${alias(p)}:${p}(*)`)],
        [`select embed ${p} with an inner join hint`, select(`*,${p}!inner(*)`)],
      ];
      for (const [name, query] of loads) {
        for (const [where, to] of [["a list", `${url}?${query}&limit=1000`], ["a read by id", `${url}/${row.id}?${query}`]]) {
          const res = await call("GET", to, { headers: { ...asA, ...POSTGREST } });
          if (res.status >= 500) ctx.warn?.(`${n}: GET ${to.slice(base.length)} answered ${res.status}`);
          const leaked = res.status === 200 ? foreignRows(model, n, res.json?.data ?? res.json, b.rows) : [];
          t.assert(`[R7] ${n}: ${where} with ${name} does not return ${what} through a stored ${fk} (${res.status})`, res.status !== 0 && leaked.length === 0, `GET ${to.slice(base.length)} returned ${leaked.join(", ")}`);
        }
      }
      const told = await oracle(url, asA, p, target, theirs, row);
      t.assert(`[R7] ${n}: a filter on a field of ${p} does not reveal ${what} through a stored ${fk}`, told === "", `GET ${entity.route} ${told}`);
      // The tenant condition on the relation holds for an embedded filter, an
      // inner embed and the count: the row reaches the other tenant's row only
      // through the stored key, so nothing may match through it.
      const counted = { ...asA, ...POSTGREST, prefer: "count=exact" };
      const embedded: [string, string][] = [
        [`an inner embed of ${p} filtered on ${what}'s id`, `select=${enc(`id,${p}!inner(id)`)}&${p}.id=${enc(`eq.${theirs.id}`)}`],
        [`an inner embed of ${p} filtered on ${what}'s id, count only`, `select=${enc(`id,${p}!inner(id)`)}&${p}.id=${enc(`eq.${theirs.id}`)}&limit=0`],
        [`an inner embed of ${p} filtered on ${what}'s id and the row's own id`, `select=${enc(`*,${p}!inner(*)`)}&${p}.id=${enc(`eq.${theirs.id}`)}&id=${enc(`eq.${row.id}`)}`],
        [`an inner embed of ${p} filtered on ${what}'s id with in`, `select=${enc(`id,${p}!inner(id)`)}&${p}.id=${enc(`in.(${theirs.id})`)}`],
      ];
      for (const [name, query] of embedded) {
        const res = await call("GET", `${url}?${query}`, { headers: counted });
        if (res.status >= 500) ctx.warn?.(`${n}: GET ${entity.route}?${query} answered ${res.status}`);
        const reached = res.status < 300 ? rowsOf(res.json).filter((r) => String(r.id) === String(row.id) || foreignRows(model, n, [r], b.rows).length > 0) : [];
        const count = res.status < 300 ? rangeTotal(res) : undefined;
        t.assert(`[R7] ${n}: ${name} matches no row and counts none (${res.status})`, res.status !== 0 && res.status < 500 && reached.length === 0 && (count === undefined || count === 0), `GET ${entity.route}?${query} returned ${reached.length} row(s) through ${fk}, count ${count}, Content-Range ${res.range}`);
      }
      {
        // Listing both related rows counts what the caller's own row reaches, and no more.
        const both = await call("GET", `${url}?select=${enc(`id,${p}!inner(id)`)}&${p}.id=${enc(`in.(${own.id},${theirs.id})`)}&limit=0`, { headers: counted });
        const ownOnly = await call("GET", `${url}?select=${enc(`id,${p}!inner(id)`)}&${p}.id=${enc(`eq.${own.id}`)}&limit=0`, { headers: counted });
        t.assert(`[R6,R7] ${n}: the Content-Range count of an inner embed of ${p} filtered on both tenants' rows counts the caller's own only`, both.status < 300 && rangeTotal(both) !== undefined && rangeTotal(both) === rangeTotal(ownOnly), `${both.status} Content-Range ${both.range}; own only ${ownOnly.status} ${ownOnly.range}`);
      }
      // MCP list tools go through the same route, so the same requests as tool arguments.
      if (ctx.mcp && entity.tools.list) {
        const client = await ctx.mcp(asA).catch(() => null);
        const args: [string, Row][] = [
          [`an inner embed of ${p} filtered on ${what}'s id`, { select: `id,${p}!inner(id)`, embedded: { [`${p}.id`]: `eq.${theirs.id}` }, limit: 1000 }],
          [`an embed of ${p} filtered on ${what}'s id`, { select: `*,${p}(*)`, embedded: { [`${p}.id`]: `eq.${theirs.id}` }, limit: 1000 }],
          [`an inner embed of ${p} filtered on ${what}'s id, one row`, { select: `id,${p}!inner(id)`, embedded: { [`${p}.id`]: `in.(${own.id},${theirs.id})` }, limit: 1 }],
        ];
        for (const [name, a2] of client ? args : []) {
          const res = await client!.callTool(entity.tools.list, a2);
          const rows = res.error === undefined ? rowsOf(res.json) : [];
          const reached = rows.filter((r) => foreignRows(model, n, [r], b.rows).length > 0 || (String(a2.select).includes("!inner") && String(r.id) === String(row.id)));
          t.assert(`[R7,R23] mcp ${entity.tools.list}: ${name} does not return ${what} through a stored ${fk}`, reached.length === 0, `${JSON.stringify(a2)} returned ${JSON.stringify(reached).slice(0, 200)}`);
        }
        t.assert(`[R7,R23] mcp ${entity.tools.list}: connects for the ${fk} cases`, client !== null);
      }
      // The other way round: the other tenant's caller loads its own row's relation back to this entity.
      for (const back of entity.scope ? target.relations.filter((r) => r.entity === n) : []) {
        const q = back.property;
        const joined = select(`*,${q}(*)`);
        for (const [where, to, headers] of [["a list", `${base}${target.route}?${select(`*,${q}(*)`)}&limit=1000`, POSTGREST], ["a read by id", `${base}${target.route}/${theirs.id}?${joined}`, POSTGREST]] as [string, string, Headers][]) {
          const res = await call("GET", to, { headers: { ...asB, ...headers } });
          const leaked = res.status === 200 ? rowsWhere(model, target.name, res.json?.data ?? res.json, (e, r) => e.name === n && String(r.id) === String(row.id)) : [];
          t.assert(`[R7] ${target.name}: ${where} that loads ${q} does not return another tenant's ${n} that names it in ${fk} (${res.status})`, res.status !== 0 && leaked.length === 0, `GET ${to.slice(base.length)} returned ${leaked.join(", ")}`);
        }
      }
      // A relation inside the tenant still loads.
      const within = ok.json?.id === undefined ? undefined : await call("GET", `${url}?select=${enc(`*,${p}(*)`)}&id=${enc(`eq.${ok.json.id}`)}`, { headers: { ...asA, ...POSTGREST } });
      if (within?.status === 200) t.assert(`[R7] ${n}: a list with select embed ${p} returns its own tenant's ${target.name}`, String(rowsOf(within.json)[0]?.[p]?.id) === String(own.id), within.text.slice(0, 200));
    }
    for (const id of writable ? made : [])
      if (id !== undefined && String(id) !== String(mine.id)) await call("DELETE", `${url}/${id}`, { headers: key });
  }
}

const NO_ROLE = "apso-access-no-such-role";

async function permissions(ctx: AccessContext, entity: AccessEntity, a: Tenant, b: Tenant): Promise<void> {
  const { base, model, t } = ctx;
  if (!ctx.user || !ctx.roles || !entity.permissions) return;
  const url = base + entity.route;
  const row = a.rows[entity.name];
  const n = entity.name;
  const outsider = ctx.user({ tenant: a.value, roles: [NO_ROLE] });
  const rule = entity.name === model.grants ? "R11,R12" : "R11";
  const tries: Record<string, [string, () => Promise<Res>][]> = {
    read: [
      ["list", () => call("GET", url, { headers: outsider })],
      ...(row ? [["read by id", () => call("GET", `${url}/${row.id}`, { headers: outsider })] as [string, () => Promise<Res>]] : []),
    ],
    create: [["create", () => call("POST", url, { headers: outsider, body: { ...payloadFor(entity, 41), ...parentsOf(entity, a) } })]],
    update: row ? [["update", () => call("PATCH", `${url}/${row.id}`, { headers: outsider, body: payloadFor(entity, 42) })]] : [],
    delete: row ? [["delete", () => call("DELETE", `${url}/${row.id}`, { headers: outsider })]] : [],
  };
  for (const [op, roles] of Object.entries(entity.permissions)) {
    for (const [what, attempt] of tries[op] ?? [])
      t.expect(`[${rule}] ${n}: a role outside ${op} [${roles!.join(", ")}] cannot ${what}`, await attempt(), 403);
  }
  const readers = entity.permissions.read;
  // A role that cannot read the entity must not be sent its rows through a
  // relation of another entity, however the relation is loaded, nor learn
  // their fields through a filter.
  if (readers) {
    const guarded = (e: AccessEntity) => e.name === entity.name;
    for (const from of model.entities) {
      if (from.permissions?.read) continue;
      for (const relation of from.relations) {
        const target = model.entities.find((e) => e.name === relation.entity);
        const direct = relation.entity === entity.name;
        if (!direct && !(target?.relations ?? []).some((second) => second.entity === entity.name)) continue;
        for (const attempt of relationLoads(model, relation)) {
          const res = await call("GET", `${base}${from.route}?${attempt.query}&limit=1000`, { headers: { ...outsider, ...attempt.headers } });
          const sent = res.status === 200 ? rowsWhere(model, from.name, rowsOf(res.json), guarded) : [];
          t.assert(`[R11] ${n}: a role outside read is not sent ${n} rows by ${from.name}, ${attempt.name} (${res.status})`, res.status !== 0 && res.status < 500 && sent.length === 0, `GET ${from.route}?${attempt.query} returned ${sent.length} ${n} row(s)`);
        }
        if (direct && row) {
          const told = await oracle(base + from.route, outsider, relation.property, entity, row);
          t.assert(`[R11] ${n}: a role outside read cannot test ${n} fields through a filter on ${from.name}.${relation.property}`, told === "", `GET ${from.route} ${told}`);
          t.expect(`[R11] ${n}: a role outside read cannot embed ${from.name}?select=*,${relation.property}(*)`, await call("GET", `${base}${from.route}?select=${enc(`*,${relation.property}(*)`)}`, { headers: outsider }), 403);
        }
      }
    }
  }
  // 206 is a first page: the rows of an appendOnly entity are never deleted,
  // so the list can be longer than the default page.
  if (readers && readers.length > 0)
    t.expect(`[R11] ${n}: the "${readers[0]}" role can list`, await call("GET", url, { headers: ctx.user({ tenant: a.value, roles: [readers[0]] }) }), 200, 206);

  // R12: a grant made by a role that may grant applies in that tenant only.
  const grants = model.entities.find((e) => e.name === model.grants);
  const granter = grants?.permissions?.create?.[0];
  if (!readers || !grants || !granter || entity === grants || !grants.scope) return;
  const permission = `${entity.name.charAt(0).toLowerCase()}${entity.name.slice(1)}:read`;
  const grant = await call("POST", base + grants.route, { headers: ctx.user({ tenant: a.value, roles: [granter] }), body: { ...payloadFor(grants, 51), ...parentsOf(grants, a), role: NO_ROLE, permission } });
  if (!t.expect(`[R12] ${n}: the "${granter}" role grants ${permission} to a role`, grant, 200, 201)) return;
  t.expect(`[R12] ${n}: the role can list after the grant`, await call("GET", url, { headers: outsider }), 200, 206);
  t.expect(`[R12] ${n}: the same role in another tenant still cannot`, await call("GET", url, { headers: ctx.user({ tenant: b.value, roles: [NO_ROLE] }) }), 403);
  if (entity.permissions.delete && row)
    t.expect(`[R12] ${n}: the grant adds read only, not delete`, await call("DELETE", `${url}/${row.id}`, { headers: outsider }), 403);
  await call("DELETE", `${base}${grants.route}/${grant.json?.id}`, { headers: ctx.key });
  t.expect(`[R12] ${n}: the role cannot list once the grant is removed`, await call("GET", url, { headers: outsider }), 403);
}

async function mcpCases(ctx: AccessContext, a: Tenant, b: Tenant, asA: Headers): Promise<void> {
  const { base, model, t } = ctx;
  const expected = model.entities.flatMap((e) => Object.values(e.tools)).sort();
  if (!ctx.mcp || expected.length === 0) return;
  const rpc = (headers: Headers) =>
    fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }).then((r) => r.status, () => 0);
  if (ctx.user) {
    t.assert("[R22] mcp: listing tools with no credential is a 401", (await rpc({})) === 401);
    for (const bad of ctx.badTokens ?? [])
      t.assert(`[R22] mcp: ${bad.label} is a 401`, (await rpc(bad.headers)) === 401);
  }
  let client: McpClient;
  try {
    client = await ctx.mcp(asA);
  } catch (error) {
    t.assert("[R22] mcp: a signed-in caller connects", false, String(error));
    return;
  }
  const listed = await client.listTools();
  // Every name an entity operation could have as a tool. A tool with another
  // name is a hand-written route that opted in itself, which the schema does
  // not describe.
  const possible = new Set(
    model.entities.flatMap((e) => {
      const one = snakeCase(e.name);
      return [`list_${snakeCase(pluralize(e.name))}`, ...["get", "create", "update", "delete"].map((op) => `${op}_${one}`)];
    })
  );
  const names = listed.filter((name) => possible.has(name)).sort();
  t.assert("[R21] mcp: the tools for entity operations are the ones the schema opts in, and no others", JSON.stringify(names) === JSON.stringify(expected), `listed ${names.join(",")}; expected ${expected.join(",")}`);
  for (const entity of model.entities.filter((e) => e.appendOnly)) {
    const writes = ["update", "delete"].map((op) => `${op}_${snakeCase(entity.name)}`);
    t.assert(`[R21] mcp: ${entity.name} is appendOnly, so no ${writes.join(" or ")} tool is listed`, !listed.some((name) => writes.includes(name)), `listed ${listed.join(",")}`);
  }

  // A list tool loads relations through the same route: refused where REST
  // refuses, with the same message (a 403 for a relation the caller may not
  // load, a 400 for a name that is no embeddable relation).
  const roles = callerRoles(model);
  const canList = (entity: AccessEntity) =>
    !entity.agentReaders || entity.agentReaders.some((role) => roles.includes(role));
  for (const entity of model.entities) {
    if (!entity.tools.list) continue;
    if (!canList(entity)) {
      const result = await client.callTool(entity.tools.list, {});
      t.assert(`[R33] mcp ${entity.tools.list}: the caller lacks an agent read role`, result.error !== undefined);
      continue;
    }
    const embeds = [...entity.relations.map((r) => r.property), "apso_access_absent"];
    for (const property of embeds) {
      const select = `*,${property}(*)`;
      const query = `select=${enc(select)}`;
      const rest = await call("GET", `${base}${entity.route}?${query}&limit=1000`, { headers: asA });
      const tool = await client.callTool(entity.tools.list, { select, limit: 1000 });
      const same = rest.status >= 400 ? tool.error !== undefined && messageOf(tool.error) === messageOf(rest.text) : tool.error === undefined;
      t.assert(`[R7,R23] mcp ${entity.tools.list}: select embed ${property} answers as REST does (${rest.status})`, rest.status !== 0 && rest.status < 500 && same, `REST ${rest.status} ${rest.text.slice(0, 200)}; tool ${tool.error ?? "ok"}`);
      if (property === "apso_access_absent")
        t.assert(`[R7,R23] mcp ${entity.tools.list}: select embed of a name that is no relation is refused, listing the embeddable relations`, notEmbeddable(rest, property) && tool.error !== undefined, `REST ${rest.status} ${rest.text.slice(0, 200)}`);
    }
  }

  for (const entity of model.entities) {
    const [mine, other] = [a.rows[entity.name], b.rows[entity.name]];
    if (!entity.scope || !entity.tools.list || !canList(entity) || !mine || !other) continue;
    const col = entity.scope.field;
    const rest = await call("GET", base + entity.route, { headers: { ...asA, prefer: "count=exact" } });
    const own = rangeTotal(rest) ?? rowsOf(rest.json).length;
    const [m, o] = [String(mine[col]), String(other[col])];
    const attempts: [string, Row][] = [
      ["no arguments", {}],
      ["column filter names the other tenant", { [col]: `eq.${o}` }],
      ["column filter lists both tenants", { [col]: `in.(${m},${o})`, limit: 1000 }],
      ["column filter excludes the caller's tenant", { [col]: `neq.${m}` }],
      ["column filter by the other tenant's row id", { id: `eq.${other.id}` }],
      ["column filter own tenant, or group the other", { [col]: `eq.${m}`, or: `(${col}.eq.${o},id.eq.${other.id})` }],
      ["or group of both tenants", { or: `(${col}.eq.${m},${col}.eq.${o})` }],
      ["and group with a nested or", { and: `(or(${col}.eq.${o},id.eq.${other.id}))` }],
      ["order by tenant, a large page", { order: `${col}.desc`, limit: 1000 }],
      ...entity.relations.flatMap((r): [string, Row][] => [
        [`select embed ${r.property}`, { select: `*,${r.property}(*)`, limit: 1000 }],
        [`embedded filter on ${r.property}`, { select: `*,${r.property}(*)`, embedded: { [`${r.property}.id`]: "not.is.null" }, limit: 1000 }],
        [`embedded filter on an inner embed of ${r.property}`, { select: `id,${r.property}!inner(id)`, embedded: { [`${r.property}.id`]: "not.is.null" }, limit: 1000 }],
        [`embedded filter on ${r.property} sent as a top-level argument`, { select: `*,${r.property}(*)`, [`${r.property}.id`]: "not.is.null", limit: 1000 }],
      ]),
    ];
    for (const [name, args] of attempts) {
      const res = await client.callTool(entity.tools.list, args);
      const problem = res.error === undefined ? widened(model, entity, { status: 200, text: "", json: res.json }, b.rows, own) : "";
      t.assert(`[R7,R23] mcp ${entity.tools.list}: ${name}`, problem === "", `${JSON.stringify(args)} ${problem}`);
    }
    const got = await client.callTool(entity.tools.get!, { id: other.id });
    t.assert(`[R6,R23] mcp ${entity.tools.get}: another tenant's row by id is refused`, got.error !== undefined, JSON.stringify(got.json));
  }
}

const NOT_A_TOOL = "This route is not an MCP tool";
const refusedAsAgent = (res: Res) => res.status === 403 && res.text.includes(NOT_A_TOOL);

/**
 * R31 and R32 (apsoai/cli#285): a token issued for the MCP address reaches
 * only the routes marked as tools; a key or a token for the service's own
 * audience reaches every route it did before. TypeScript only: Python and Go
 * are pending.
 * @param {AccessContext} ctx - The service, its schema and how to call it
 * @param {Tenant} a - The tenant the callers belong to
 * @returns {Promise<void>} Resolves when the cases have run
 */
async function agentCases(ctx: AccessContext, a: Tenant): Promise<void> {
  const { base, model, t, key } = ctx;
  const hasTool = model.entities.some((e) => Object.keys(e.tools).length > 0);
  if (!ctx.agent || !ctx.user || model.language !== "typescript" || !hasTool) return;
  const roles = callerRoles(model);
  const agent = ctx.agent({ tenant: a.value, roles });
  const asA = ctx.user({ tenant: a.value, roles });
  for (const entity of model.entities) {
    const url = base + entity.route;
    const n = entity.name;
    const row = a.rows[n];
    const readStatus = entity.permissions?.read?.length === 0 ? 403 : 200;
    const readers = entity.agentReaders;
    if (readers) {
      const listed = readers.some((role) => roles.includes(role));
      t.expect(`[R33] ${n}: read requires both user and agent access`, await call("GET", url, { headers: agent }), listed ? readStatus : 403);
      const outside = roles.filter((role) => !readers.includes(role));
      if (!entity.permissions?.read || entity.permissions.read.some((role) => outside.includes(role))) {
        const caller = { tenant: a.value, roles: [...outside, NO_ROLE] };
        t.expect(`[R33] ${n}: an unlisted user can read directly`, await call("GET", url, { headers: ctx.user(caller) }), 200, 206);
        t.expect(`[R33] ${n}: the same user's agent cannot read`, await call("GET", url, { headers: ctx.agent(caller) }), 403);
      }
    } else if (entity.tools.list) t.expect(`[R31] ${n}: an agent token lists through an opted-in operation`, await call("GET", url, { headers: agent }), readStatus);
    if (Object.keys(entity.tools).length === 0) {
      const res = await call("GET", url, { headers: agent });
      t.assert(`[R31] ${n}: an agent token is refused on a route that is not a tool`, refusedAsAgent(res), `${res.status} ${res.text.slice(0, 200)}`);
      const plain = await call("GET", url, { headers: asA });
      t.assert(`[R32] ${n}: a token for the service's own audience is not refused as an agent`, plain.status === readStatus && !refusedAsAgent(plain), `${plain.status} ${plain.text.slice(0, 200)}`);
      t.expect(`[R32] ${n}: an API key caller is not an agent`, await call("GET", url, { headers: key }), 200);
    }
    if (!entity.tools.create) {
      const count = async () => {
        const list = await call("GET", `${url}?limit=1000`, { headers: { ...key, prefer: "count=exact" } });
        if (list.status !== 200) return;
        return typeof list.json?.total === "number" ? list.json.total : rangeTotal(list);
      };
      const before = await count();
      const res = await call("POST", url, { headers: agent, body: { ...payloadFor(entity, 61), ...parentsOf(entity, a) } });
      const after = await count();
      t.assert(`[R31] ${n}: an agent token cannot create through an operation the schema does not opt in, and no row is stored`, refusedAsAgent(res) && before !== undefined && after !== undefined && after === before, `${res.status} ${res.text.slice(0, 200)}; rows ${before} -> ${after}`);
    }
    // PUT (replace) carries no tool mark even where update is a tool.
    if (entity.tools.update && row) {
      const res = await call("PUT", `${url}/${row.id}`, { headers: agent, body: payloadFor(entity, 62) });
      t.assert(`[R31] ${n}: an agent token cannot PUT, which is not a tool`, refusedAsAgent(res), `${res.status} ${res.text.slice(0, 200)}`);
    }
    // A tool route still runs the user's own permission check.
    if (entity.tools.list && entity.permissions?.read) {
      const res = await call("GET", url, { headers: ctx.agent({ tenant: a.value, roles: [NO_ROLE] }) });
      t.assert(`[R31] ${n}: an agent token with a role outside read [${entity.permissions.read.join(", ")}] is refused by the permission check`, res.status === 403 && res.text.includes("Missing permission"), `${res.status} ${res.text.slice(0, 200)}`);
    }
  }
}

/**
 * An appendOnly entity's rows are added and read, never changed or removed:
 * PATCH, PUT and DELETE on a row are refused for a service caller and a
 * signed-in user, the row is the same afterwards, and a create that names
 * the key of an existing row answers 409.
 * @param {AccessContext} ctx - The service, its schema and how to call it
 * @param {AccessEntity} entity - The appendOnly entity
 * @param {Tenant} a - The first tenant, whose seeded row the cases use
 * @param {Headers} [asA] - A user of that tenant, when the service has sign-in
 * @returns {Promise<void>} Resolves when the cases have run
 */
async function appendOnlyCases(ctx: AccessContext, entity: AccessEntity, a: Tenant, asA?: Headers): Promise<void> {
  const { base, t, key, model: { language } } = ctx;
  const row = a.rows[entity.name];
  if (!row) return;
  const url = `${base}${entity.route}/${row.id}`;
  const n = entity.name;
  const callers: [string, Headers][] = [["the API key", key], ...(asA ? [["a user token", asA] as [string, Headers]] : [])];
  const absent = language === "python" ? 405 : 404;
  for (const [who, headers] of callers) {
    t.expect(`[R0] ${n}: PATCH ${entity.route}/<id> with ${who} answers ${absent} (appendOnly)`, await call("PATCH", url, { headers, body: payloadFor(entity, 71) }), absent);
    t.expect(`[R0] ${n}: PUT ${entity.route}/<id> with ${who} answers ${absent} (appendOnly)`, await call("PUT", url, { headers, body: payloadFor(entity, 72) }), absent);
    t.expect(`[R0] ${n}: DELETE ${entity.route}/<id> with ${who} answers ${absent} (appendOnly)`, await call("DELETE", url, { headers }), absent);
  }
  const watched = [...new Set([...Object.keys(entity.payload), ...(entity.scope ? [entity.scope.field] : [])])];
  const same = (res: Res) => res.status === 200 && watched.every((k) => JSON.stringify(res.json?.[k]) === JSON.stringify(row[k]));
  const after = await call("GET", url, { headers: key });
  t.assert(`[R0] ${n}: the row is unchanged after PATCH, PUT and DELETE (appendOnly)`, same(after), `${after.status} ${after.text.slice(0, 200)}`);
  if (entity.keys || (language !== "typescript" && !entity.suppliesId)) return;
  // A create may only add rows: one that names an existing key answers 409
  // and never writes over that row, whether the caller chooses the key (a
  // uuid with no default) or the database generates it.
  const body: Row = { ...payloadFor(entity, 73), ...parentsOf(entity, a), id: row.id };
  if (entity.scope) body[entity.scope.field] = row[entity.scope.field];
  for (const [who, headers] of callers) {
    for (const bulk of language === "go" ? [false] : [false, true]) {
      const route = base + entity.route + (bulk ? "/bulk" : "");
      const bulkBody = language === "python" ? [body] : { bulk: [body] };
      const created = await call("POST", route, { headers, body: bulk ? bulkBody : body });
      const caller = `${bulk ? "bulk POST" : "POST"} with ${who}`;
      t.expect(`[R0] ${n}: a create that names the key of an existing row answers 409 (${caller}, appendOnly)`, created, 409);
      const kept = await call("GET", url, { headers: key });
      t.assert(`[R0] ${n}: the row is unchanged after a create that names its key (${caller}, appendOnly)`, same(kept), `${kept.status} ${kept.text.slice(0, 200)}`);
    }
  }
}

/**
 * A user-scoped entity (scopeBy: userId): the user can create a row, see it in
 * their own list, and read it by id; another user cannot read it.
 */
async function userScopeCases(
  ctx: AccessContext,
  entity: AccessEntity,
  a: Tenant,
  asA: Headers,
  asB: Headers
): Promise<void> {
  const { base, t, key } = ctx;
  const url = base + entity.route;
  const n = entity.name;
  const body: Row = { ...payloadFor(entity, 81), ...parentsOf(entity, a) };
  const created = await call("POST", url, { headers: asA, body });
  if (![200, 201].includes(created.status) || created.json?.id === undefined) return;
  const id = created.json.id;
  try {
    const listed = await call("GET", url, { headers: asA });
    const rows: Row[] = Array.isArray(listed.json)
      ? listed.json
      : Array.isArray(listed.json?.data)
        ? listed.json.data
        : [];
    t.assert(
      `[R6] ${n}: user lists their own created row (userId scope)`,
      listed.status === 200 && rows.some((r) => String(r.id) === String(id)),
      `${listed.status} ${listed.text.slice(0, 200)}`
    );
    const got = await call("GET", `${url}/${id}`, { headers: asA });
    t.assert(
      `[R6] ${n}: user reads their own created row by id (userId scope)`,
      got.status === 200 && String(got.json?.id) === String(id),
      `${got.status} ${got.text.slice(0, 200)}`
    );
    const other = await call("GET", `${url}/${id}`, { headers: asB });
    t.assert(
      `[R7] ${n}: another user cannot read a row owned by a different user (userId scope)`,
      other.status === 403 || other.status === 404,
      `${other.status} ${other.text.slice(0, 200)}`
    );
  } finally {
    if (!entity.appendOnly) await call("DELETE", `${url}/${id}`, { headers: key });
  }
}

// ---------- storage policies of a TypeScript service ----------

const STORAGE_TOOLS: Record<StorageOperation, string> = {
  upload: "upload_file",
  list: "list_files",
  download: "download_file",
  remove: "delete_file",
};
const STORAGE_TENANT = "default";
const FILE_BYTES = Buffer.from([0, 255, 16]);
/** Claims that the token check reads. Another value makes the token invalid, so the cases cannot set them. */
const TOKEN_CLAIMS = new Set(["iss", "aud", "exp", "nbf", "iat", "azp", "scope", "client_id", "token_use"]);
/** A claim value that is not a folder name. */
const NOT_A_FOLDER = "apso/access";

const claimsOf = ({ condition }: StoragePolicy): string[] => (condition.type === "folder" ? [condition.claim] : []);

/**
 * The storage policies (R36 to R38), one group of cases for each operation. A
 * refused call must also send no request to the platform.
 */
async function storageCases(ctx: AccessContext): Promise<void> {
  const { t, user, mcp, storage } = ctx;
  if (!storage || !user || !mcp) return;
  const { policies, stub } = storage;
  const folderClaims = [...new Set(policies.flatMap((policy) => claimsOf(policy)))];
  const valid = Object.fromEntries(folderClaims.map((claim, index) => [claim, `apso-access-${index + 1}`]));

  let listed: string[];
  try {
    const client = await mcp(user());
    listed = await client.listTools();
  } catch (error) {
    t.assert("[R22] mcp: a signed-in caller lists the storage tools", false, String(error));
    return;
  }
  if (!Object.values(STORAGE_TOOLS).some((tool) => listed.includes(tool))) {
    ctx.warn?.("the service lists no storage tool at /mcp, so the storage policy cases did not run");
    return;
  }

  /** One tool call of a user with these claims, and the requests it sent to the platform. */
  const use = async (operation: StorageOperation, claims: Record<string, unknown>, name?: string) => {
    const client = await mcp(user({ claims }));
    const sent = stub.requests.length;
    const args = {
      ...(name === undefined ? {} : { name }),
      ...(operation === "upload" ? { content: FILE_BYTES.toString("base64") } : {}),
    };
    const { json, error } = await client.callTool(STORAGE_TOOLS[operation], args);
    return { json, error, requests: stub.requests.length - sent };
  };
  const refused = async (label: string, call: ReturnType<typeof use>) => {
    const { error, requests } = await call;
    let status;
    try {
      status = JSON.parse(error ?? "").status;
    } catch {
      // The result is not a refusal of the storage tools.
    }
    t.assert(`${label} is a 403 and sends no request to the platform`, status === 403 && requests === 0, `${error ?? "permitted"}; ${requests} requests`);
  };
  /** Call the tool for one file and examine the effect on the stored file. */
  const permitted = async (label: string, operation: StorageOperation, claims: Record<string, unknown>, name: string) => {
    stub.reset();
    if (operation !== "upload") stub.put(STORAGE_TENANT, name, FILE_BYTES);
    const { json, error } = await use(operation, claims, operation === "list" ? undefined : name);
    const stored = stub.file(STORAGE_TENANT, name);
    const effect = {
      upload: () => stored?.versions[0].bytes.equals(FILE_BYTES),
      list: () => rowsOf(json?.objects).some((file) => file.name === name),
      download: () => json?.content === FILE_BYTES.toString("base64"),
      remove: () => stored === undefined,
    }[operation];
    t.assert(label, error === undefined && effect() === true, error ?? JSON.stringify(json)?.slice(0, 300));
  };

  /** Each folder policy permits only the folder that the claim of the user names. */
  const folderFile = async (operation: StorageOperation, claims: string[]) => {
    const tool = STORAGE_TOOLS[operation];
    for (const claim of claims) {
      const own = valid[claim];
      await permitted(`[R38] ${tool}: a file in the folder of the claim "${claim}" is permitted`, operation, valid, `${own}/report.bin`);
      for (const [what, name] of [
        ["in the folder of another user", "apso-access-other/report.bin"],
        ["in a folder whose name starts with the claim value", `${own}x/report.bin`],
        ["with a .. segment", `${own}/../apso-access-other/report.bin`],
        ["with an empty first folder", `/${own}/report.bin`],
        ["in no folder", own],
      ]) {
        stub.reset();
        stub.put(STORAGE_TENANT, name, FILE_BYTES);
        await refused(`[R38] ${tool}: a file ${what} (claim "${claim}")`, use(operation, valid, name));
      }
    }
    stub.reset();
    const invalid = Object.fromEntries(folderClaims.map((claim) => [claim, NOT_A_FOLDER]));
    await refused(`[R38] ${tool}: a call with no valid claim value`, use(operation, invalid, `${NOT_A_FOLDER}/report.bin`));
  };

  /** list_files gives the files in every folder whose policy claim has a valid value. */
  const folderList = async (claims: string[]) => {
    const claimValues: Record<string, unknown> = { ...valid };
    for (let i = 0; i < claims.length; i += 1) {
      const claim = claims[i];
      const expected = claims.slice(i).map((name) => `${valid[name]}/report.bin`).sort();
      stub.reset();
      for (const name of claims) {
        stub.put(STORAGE_TENANT, `${valid[name]}/report.bin`, FILE_BYTES);
        stub.put(STORAGE_TENANT, `${valid[name]}x/report.bin`, FILE_BYTES);
        stub.put(STORAGE_TENANT, `apso-access-other/${valid[name]}/report.bin`, FILE_BYTES);
      }
      stub.put(STORAGE_TENANT, "report.bin", FILE_BYTES);
      const { json, error } = await use("list", claimValues);
      const names = rowsOf(json?.objects).map((file) => file.name).sort();
      const matches = names.length === expected.length && names.every((name, index) => name === expected[index]);
      t.assert(`[R38] list_files gives only the files in the permitted folders (from claim "${claim}")`, matches, error ?? names.join(", "));
      claimValues[claim] = NOT_A_FOLDER;
    }
    await refused("[R38] list_files: a call with no valid claim value", use("list", claimValues));
  };

  for (const operation of Object.keys(STORAGE_TOOLS) as StorageOperation[]) {
    const tool = STORAGE_TOOLS[operation];
    const named = policies.filter((policy) => policy.operations.includes(operation));
    const claims = [...new Set(named.flatMap((policy) => claimsOf(policy)))];
    if (named.length === 0) {
      stub.reset();
      stub.put(STORAGE_TENANT, "report.bin", FILE_BYTES);
      await refused(`[R36] ${tool}: an operation that no policy names`, use(operation, {}, operation === "list" ? undefined : "report.bin"));
    } else if (named.some((policy) => policy.condition.type === "signed-in"))
      await permitted(`[R37] ${tool}: a signed-in user is permitted for each file`, operation, {}, "apso-access-shared/report.bin");
    else if (folderClaims.some((claim) => TOKEN_CLAIMS.has(claim)))
      ctx.log?.(`  skip ${tool}: a folder policy uses a claim that the token check reads`);
    else await (operation === "list" ? folderList(claims) : folderFile(operation, claims));
  }
  stub.reset();
}

/**
 * Run every case the schema calls for against the service at ctx.base.
 * The service must be running with the API key in ctx.key accepted.
 * @param {AccessContext} ctx - The service, its schema and how to call it
 * @returns {Promise<void>} Resolves when the cases have run; results are on ctx.t
 */
export async function runAccessCases(ctx: AccessContext): Promise<void> {
  const { model } = ctx;
  await whoIsCalling(ctx);
  await gatewayCases(ctx);
  await nestjsxRefused(ctx);
  await storageCases(ctx);
  for (const s of model.skipped) ctx.log?.(`  skip ${s.name}: ${s.reason}`);
  const [a, b] = await seed(ctx);
  try {
    if (ctx.gateway && model.entities.length > 0) {
      const seededBoth = model.entities.some((entity) => Boolean(a.rows[entity.name] && b.rows[entity.name]));
      ctx.t.assert(
        "[R15] gateway service caller creates rows for two test tenants",
        seededBoth,
        "could not create rows for both test tenants"
      );
    }
    for (const entity of model.entities.filter((e) => e.appendOnly))
      await appendOnlyCases(ctx, entity, a, ctx.user?.({ tenant: a.value, roles: callerRoles(model) }));
    if (ctx.user) {
      const roles = callerRoles(model);
      const asA = ctx.user({ tenant: a.value, roles });
      const asB = ctx.user({ tenant: b.value, roles });
      for (const entity of model.entities) {
        if (entity.scope && a.rows[entity.name] && b.rows[entity.name]) await tenantScope(ctx, entity, a, b, asA);
        else if (entity.userScope) await userScopeCases(ctx, entity, a, asA, asB);
        else if (!entity.scope) await joinsFromShared(ctx, entity, b, asA);
        if (a.rows[entity.name]) await relationWrites(ctx, entity, a, b, asA);
        if (a.rows[entity.name]) await foreignKeys(ctx, entity, a, b, asA, asB);
      }
      await mcpCases(ctx, a, b, asA);
      await agentCases(ctx, a);
      for (const entity of model.entities) await permissions(ctx, entity, a, b);
    }
  } finally {
    for (const tenant of [b, a])
      for (const entity of [...model.entities].reverse())
        // An appendOnly row cannot be deleted; it stays in the service's database.
        if (tenant.rows[entity.name] && !entity.appendOnly) await call("DELETE", `${ctx.base}${entity.route}/${tenant.rows[entity.name].id}`, { headers: ctx.key });
  }
}

// ---------- storage policies of a Python service (R36 to R38) ----------
// Its tools take a bucket and object IDs. The tools of a TypeScript service
// (storageCases) take a file name.

export interface StorageContext {
  t: Checker;
  /** The buckets of .apsorc. The expected results come from their policies. */
  buckets: StorageConfig["buckets"];
  /** The storage API that the service sends its requests to. It has each bucket. */
  stub: StorageStub;
  user: (caller?: Caller) => Headers;
  mcp: (headers: Headers) => Promise<McpClient>;
  /** The claim with the user ID. Without a value there, a token gets 401 before the policies apply. */
  userIdClaim?: string;
  /** Told about the policies that these cases cannot cover. */
  note: (line: string) => void;
}

type Bucket = StorageConfig["buckets"][number];
type Claims = Record<string, unknown>;

interface FileCall {
  error?: string;
  json?: any;
  /** The methods of the requests that the storage API received for this call. */
  requests: string[];
}

/** One bucket and one operation under test. */
interface StorageTarget extends StorageContext {
  bucket: Bucket;
  operation: StorageOperation;
  /** The start of each label after its rule. */
  where: string;
}

/** A changed value of one of these claims makes the token invalid. */
const JWT_CLAIMS = new Set(["iss", "aud", "exp", "nbf", "iat", "azp"]);
const STORED_BYTES = Buffer.from([1]);
const INVALID_FOLDERS: [label: string, value: unknown][] = [
  ["absent", undefined],
  ["null", null],
  ["a number", 1],
  ["a list", ["apso-a-0"]],
  ["empty", ""],
  ["one dot", "."],
  ["two dots", ".."],
  ["a path", "apso-a-0/x"],
  ["a backslash path", "apso-a-0\\x"],
];

const conditionsOf = (bucket: Bucket, operation: StorageOperation) =>
  (bucket.policies ?? []).filter((policy) => policy.operations.includes(operation)).map((policy) => policy.condition);
const folderClaims = (conditions: ReturnType<typeof conditionsOf>): string[] => [
  ...new Set(conditions.flatMap((condition) => (condition.type === "folder" ? [condition.claim] : []))),
];
/** A different folder for each claim: apso-a-0 for the first claim of user a. */
const foldersFor = (user: string, claims: string[]): Claims =>
  Object.fromEntries(claims.map((claim, i) => [claim, "apso-" + user + "-" + i]));
const notForThis = ({ bucket, operation }: StorageTarget, subject: "file" | "user") =>
  "The storage policies of bucket \"" + bucket.name + "\" do not permit the operation \"" + operation + "\" for this " + subject + ".";

/** Call the file tool of the operation, as a user with these claims. The name is for an upload, the file for a download or a removal. */
async function callFileTool(target: StorageTarget, claims: Claims, name: string, file?: StubFile): Promise<FileCall> {
  const { stub, operation, bucket } = target;
  const args: Record<StorageOperation, Row> = {
    upload: { name, mimeType: "application/octet-stream", contentBase64: "AQ==", attemptId: randomUUID() },
    list: {},
    download: { objectId: file?.id, versionId: file?.versions[0].id },
    remove: { objectId: file?.id, versionId: file?.versions[0].id },
  };
  const before = stub.requests.length;
  let result: { json?: any; error?: string };
  try {
    const client = await target.mcp(target.user({ claims }));
    result = await client.callTool(STORAGE_TOOLS[operation], { bucket: bucket.name, ...args[operation] });
  } catch (error) {
    result = { error: String(error) };
  }
  return { ...result, requests: stub.requests.slice(before).map((request) => request.method) };
}

/** Store the file and call the tool; true when the user got what the operation gives. */
async function permitted(target: StorageTarget, claims: Claims, name: string): Promise<{ ok: boolean; call: FileCall }> {
  const { stub, operation, bucket } = target;
  stub.reset();
  const file = operation === "upload" ? undefined : stub.put(STORAGE_TENANT, name, STORED_BYTES, bucket.name);
  const result = await callFileTool(target, claims, name, file);
  const stored = () => stub.file(STORAGE_TENANT, name, bucket.name);
  const done: Record<StorageOperation, () => boolean> = {
    upload: () => stored() !== undefined,
    list: () => rowsNamed(result).includes(name),
    download: () => result.json?.contentBase64 === "AQ==",
    remove: () => result.json?.success === true && stored() === undefined,
  };
  return { ok: result.error === undefined && done[operation](), call: result };
}

const rowsNamed = ({ json }: FileCall): string[] =>
  Array.isArray(json?.objects) ? json.objects.map((object: Row) => object.name) : [];

/** The service refuses the call with this text, sends no request that uses the file, and the file stays. */
async function checkRefused(target: StorageTarget, claims: Claims, name: string, text: string, label: string): Promise<void> {
  const { stub, operation, bucket, t } = target;
  stub.reset();
  const file = operation === "upload" ? undefined : stub.put(STORAGE_TENANT, name, STORED_BYTES, bucket.name);
  // Read before the call: a removal that the service permits takes the version out of the file.
  const version = file?.versions[0].id;
  const result = await callFileTool(target, claims, name, file);
  const kept = stub.file(STORAGE_TENANT, name, bucket.name)?.versions[0].id === version;
  // The name of an existing file comes from one metadata request.
  const lookup = text === notForThis(target, "file") && operation !== "upload" ? 1 : 0;
  const quiet = result.requests.length === lookup && result.requests.every((method) => method === "GET");
  t.assert(`${label}`, result.error === text && quiet && kept, JSON.stringify({ expected: text, ...result, kept }));
}

async function folderCases(target: StorageTarget, claims: string[]): Promise<void> {
  const { t, where, operation, stub, bucket, userIdClaim } = target;
  const mine = foldersFor("a", claims);
  const folders = Object.values(mine) as string[];
  const [folder] = folders;
  const [theirs] = Object.values(foldersFor("b", claims)) as string[];

  for (const own of folders) {
    const { ok, call: result } = await permitted(target, mine, own + "/a.bin");
    t.assert(`[R38] ${where} is permitted in the folder ${own} of the user`, ok, JSON.stringify(result));
  }

  if (operation === "list") {
    stub.reset();
    const own = folders.map((name) => name + "/a.bin");
    for (const name of [...own, folder + "b/x.bin", theirs + "/x.bin", theirs + "/" + folder + "/x.bin"]) stub.put(STORAGE_TENANT, name, STORED_BYTES, bucket.name);
    const result = await callFileTool(target, mine, "");
    const same = JSON.stringify(rowsNamed(result).sort()) === JSON.stringify(own.sort());
    t.assert(`[R38] ${where} gives only the files in the folders of the user`, same && result.json?.count === own.length, JSON.stringify(result));
  } else {
    for (const name of [theirs + "/x.bin", folder + "b/x.bin", "x/" + folder + "/y.bin", folder])
      await checkRefused(target, mine, name, notForThis(target, "file"), `[R38] ${where} is refused for the file ${name}`);
  }

  if (operation === "upload") {
    for (const name of [folder + "/../" + theirs + "/x.bin", "/x.bin"]) {
      stub.reset();
      const result = await callFileTool(target, mine, name);
      t.assert(
        `[R38] ${where} is refused for the file ${name}`,
        result.error?.startsWith("name must be ") === true && result.requests.length === 0,
        JSON.stringify(result)
      );
    }
  }

  // A claim of the token itself keeps its value, which can be a folder name.
  if (folderClaims(conditionsOf(bucket, operation)).length > claims.length) return;
  for (const [label, value] of INVALID_FOLDERS) {
    // The service reads a user ID as text, and a token with no user ID gets 401.
    const userId = typeof value === "string" && value !== "" ? value : ".";
    if (claims.length === 1 && claims[0] === userIdClaim && userId !== value) continue;
    const invalid = Object.fromEntries(claims.map((claim) => [claim, claim === userIdClaim ? userId : value]));
    await checkRefused(target, invalid, "apso-a-0/a.bin", notForThis(target, "user"), `[R38] ${where} is refused when the folder claim is ${label}`);
  }
}

/**
 * Check the file tools against the policies of each bucket. The expected
 * result of each call comes from the policies, not from the service.
 * @param {StorageContext} ctx - The buckets, the storage API stub and the callers
 * @returns {Promise<void>} Resolves when each case has its result in ctx.t
 */
export async function runStorageCases(ctx: StorageContext): Promise<void> {
  const { t, buckets, note } = ctx;
  for (const bucket of buckets)
    for (const operation of Object.keys(STORAGE_TOOLS) as StorageOperation[]) {
      const where = "bucket " + bucket.name + ": " + operation;
      const target: StorageTarget = { ...ctx, bucket, operation, where };
      const conditions = conditionsOf(bucket, operation);
      const claims = folderClaims(conditions);
      const usable = claims.filter((claim) => !JWT_CLAIMS.has(claim));
      if (conditions.length === 0) {
        // The folder claims of the other operations have a value, so only this operation is absent.
        const all = folderClaims((bucket.policies ?? []).map((policy) => policy.condition)).filter((claim) => !JWT_CLAIMS.has(claim));
        const text = "No storage policy of bucket \"" + bucket.name + "\" permits the operation \"" + operation + "\".";
        await checkRefused(target, foldersFor("a", all), "apso-a-0/a.bin", text, `[R36] ${where} is refused, because no policy permits it`);
        continue;
      }
      if (conditions.some((condition) => condition.type === "signed-in")) {
        const { ok, call: result } = await permitted(target, {}, "apso-b-0/a.bin");
        // One request: the policy permits each file, so the service does not read the name.
        t.assert(`[R37] ${where} is permitted for a signed-in user`, ok && result.requests.length === 1, JSON.stringify(result));
        continue;
      }
      if (usable.length < claims.length)
        note(
          "Bucket " + bucket.name + ", " + operation + ": no case for a folder policy on " +
            claims.filter((claim) => JWT_CLAIMS.has(claim)).join(", ") + ", because a changed value makes the token invalid."
        );
      if (usable.length > 0) await folderCases(target, usable);
    }
}
